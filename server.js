import http from "node:http";
import { readFile, mkdir, rm, stat } from "node:fs/promises";
import { createWriteStream, createReadStream } from "node:fs";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
try {
  const envFile = await readFile(join(root, ".env"), "utf8");
  for (const line of envFile.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^(?:"(.*)"|'(.*)')$/, (_, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted);
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const port = Number(process.env.PORT || 4173);
const renderRoot = join(tmpdir(), "screenflow-voiceover-renders");
const renderJobs = new Map();
const maxVideoBytes = 1024 * 1024 * 1024;
const maxAudioBytes = 300 * 1024 * 1024;
const geminiModel = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const ollamaModel = process.env.OLLAMA_MODEL || "gemma4:31b";
const huggingFaceModel = process.env.HF_MODEL || "Qwen/Qwen2.5-VL-3B-Instruct";
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
}

function validRenderId(value) { return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || "")); }

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-12000); });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim().split(/\r?\n/).slice(-5).join(" ") || `${command} exited with code ${code}.`)));
  });
}

async function uploadRenderFile(req, res, kind) {
  const id = req.headers["x-render-id"];
  if (!validRenderId(id)) return send(res, 400, { error: "Invalid render session." });
  const limit = kind === "video" ? maxVideoBytes : maxAudioBytes;
  const jobDir = join(renderRoot, id);
  const extension = String(req.headers["x-file-ext"] || "").match(/^(mp4|webm|mov|m4v)$/i)?.[0] || "mp4";
  const name = kind === "video" ? `source.${extension.toLowerCase()}` : "voiceover.wav";
  await mkdir(jobDir, { recursive: true });
  let bytes = 0;
  const limiter = new Transform({ transform(chunk, encoding, callback) { bytes += chunk.length; callback(bytes > limit ? new Error(`${kind} exceeds the ${kind === "video" ? "1 GB" : "300 MB"} upload limit.`) : null, chunk); } });
  try {
    await pipeline(req, limiter, createWriteStream(join(jobDir, name), { flags: "w" }));
    if (!bytes) throw new Error(`${kind} upload is empty.`);
    renderJobs.set(id, { ...(renderJobs.get(id) || {}), [kind]: join(jobDir, name) });
    return send(res, 200, { uploaded: kind, bytes });
  } catch (error) {
    await rm(join(jobDir, name), { force: true }).catch(() => {});
    return send(res, error.message.includes("limit") ? 413 : 400, { error: error.message || `${kind} upload failed.` });
  }
}

async function renderVideo(req, res) {
  let input;
  try { input = await readJson(req); } catch (error) { return send(res, error.status || 400, { error: error.message || "Invalid render request." }); }
  const { id } = input;
  if (!validRenderId(id)) return send(res, 400, { error: "Invalid render session." });
  const job = renderJobs.get(id);
  if (!job?.video || !job?.audio) return send(res, 400, { error: "Upload the source video and synced voice track first." });
  const duration = Number(input.video_duration_seconds);
  const outputDuration = Number(input.output_duration_seconds);
  const compatibility = input.export_compatibility === "windows" ? "windows" : "standard";
  const holds = input.holds;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 86400 || !Number.isFinite(outputDuration) || outputDuration < duration || outputDuration > duration + 3600 || !Array.isArray(holds) || holds.length > 500) return send(res, 400, { error: "Invalid video timing data." });
  let cursor = 0;
  const holdMap = new Map();
  for (const hold of holds) {
    const at = Number(hold.time_seconds), seconds = Number(hold.duration_seconds);
    if (!Number.isFinite(at) || !Number.isFinite(seconds) || at < cursor || at > duration || seconds <= 0 || seconds > 3600) return send(res, 400, { error: "Frame hold data is invalid or out of order." });
    holdMap.set(at, (holdMap.get(at) || 0) + seconds);
    cursor = at;
  }
  const total = duration + [...holdMap.values()].reduce((sum, seconds) => sum + seconds, 0);
  if (Math.abs(total - outputDuration) > 0.15) return send(res, 400, { error: "Frame hold timing does not match the output duration." });
  const jobDir = join(renderRoot, id);
  const output = join(jobDir, "screenflow-voiceover.mp4");
  try {
    const streams = JSON.parse((await new Promise((resolve, reject) => {
      const ffprobe = process.env.FFPROBE_PATH || (process.platform === "win32" ? "C:\\ffmpeg\\bin\\ffprobe.exe" : "ffprobe");
      const child = spawn(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", job.video], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      child.stdout.on("data", (chunk) => { out += chunk.toString(); }); child.stderr.on("data", (chunk) => { err += chunk.toString(); });
      child.once("error", reject); child.once("close", (code) => code === 0 ? resolve(out) : reject(new Error(err || "Could not inspect the uploaded video.")));
    }))).streams || [];
    const hasAudio = streams.some((stream) => stream.codec_type === "audio");
    const ffmpeg = process.env.FFMPEG_PATH || (process.platform === "win32" ? "C:\\ffmpeg\\bin\\ffmpeg.exe" : "ffmpeg");
    const boundaries = [...new Set([0, duration, ...holdMap.keys()])].sort((a, b) => a - b);
    const pieces = [];
    for (let index = 1; index < boundaries.length; index++) {
      const start = boundaries[index - 1], end = boundaries[index];
      if (end - start > 0.005) pieces.push({ start, end, hold: holdMap.get(end) || 0 });
    }
    if (!pieces.length) pieces.push({ start: 0, end: duration, hold: holdMap.get(duration) || 0 });
    if (holdMap.has(0)) pieces[0].holdAtStart = holdMap.get(0);
    const filters = [];
    filters.push(`[0:v]split=${pieces.length}${pieces.map((_, index) => `[src${index}]`).join("")}`);
    pieces.forEach((part, index) => {
      const startPad = part.holdAtStart ? `tpad=start_mode=clone:start_duration=${part.holdAtStart.toFixed(4)},` : "";
      const endPad = part.hold ? `tpad=stop_mode=clone:stop_duration=${part.hold.toFixed(4)},` : "";
      filters.push(`[src${index}]trim=start=${part.start.toFixed(4)}:end=${part.end.toFixed(4)},setpts=PTS-STARTPTS,${startPad}${endPad}fps=30,format=yuv420p[v${index}]`);
    });
    filters.push(`${pieces.map((_, index) => `[v${index}]`).join("")}concat=n=${pieces.length}:v=1:a=0[outv]`);
    if (hasAudio) filters.push("[0:a:0]volume=0.25[original];[original][1:a:0]amix=inputs=2:duration=longest:normalize=0[aout]");
    const codecArgs = compatibility === "windows"
      ? ["-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-tag:v", "avc1", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-profile:a", "aac_low", "-ar", "48000", "-ac", "2", "-b:a", "192k"]
      : ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-tag:v", "avc1", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "160k"];
    const args = ["-y", "-i", job.video, "-i", job.audio, "-filter_complex", filters.join(";"), "-map", "[outv]", "-map", hasAudio ? "[aout]" : "1:a:0", ...codecArgs, "-movflags", "+faststart", "-f", "mp4", "-t", outputDuration.toFixed(3), output];
    await runProcess(ffmpeg, args);
    const outputStat = await stat(output);
    if (!outputStat.size) throw new Error("FFmpeg produced an empty video.");
    const probePath = process.env.FFPROBE_PATH || (process.platform === "win32" ? "C:\\ffmpeg\\bin\\ffprobe.exe" : "ffprobe");
    const details = await new Promise((resolve, reject) => {
      const child = spawn(probePath, ["-v", "error", "-show_entries", "stream=codec_name,profile,pix_fmt,codec_type", "-of", "json", output], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr || "Could not verify the rendered MP4 codecs.")));
    });
    const videoStream = details.streams?.find((stream) => stream.codec_type === "video");
    const audioStream = details.streams?.find((stream) => stream.codec_type === "audio");
    if (videoStream?.codec_name !== "h264" || audioStream?.codec_name !== "aac") throw new Error("The exported file did not contain H.264 video and AAC audio.");
    renderJobs.set(id, { ...job, output });
    setTimeout(() => { rm(jobDir, { recursive: true, force: true }).catch(() => {}); renderJobs.delete(id); }, 10 * 60 * 1000).unref?.();
    return send(res, 200, { download_url: `/api/render/download/${id}`, video_codec: `${videoStream.codec_name} ${videoStream.profile || ""}`.trim(), audio_codec: `${audioStream.codec_name} ${audioStream.profile || ""}`.trim(), pixel_format: videoStream.pix_fmt, compatibility });
  } catch (error) {
    return send(res, 500, { error: `${error.message || "MP4 render failed."} Check FFmpeg/FFprobe installation and PATH.` });
  }
}

async function downloadRender(req, res, id) {
  const job = validRenderId(id) ? renderJobs.get(id) : null;
  if (!job?.output) return send(res, 404, { error: "Rendered video expired or not found. Export again." });
  res.writeHead(200, { "content-type": "video/mp4", "content-length": String((await stat(job.output)).size), "content-disposition": 'attachment; filename="screenflow-voiceover.mp4"', "cache-control": "no-store" });
  createReadStream(job.output).pipe(res);
}

async function convertExistingMp4(req, res) {
  const id = req.headers["x-render-id"];
  if (!validRenderId(id)) return send(res, 400, { error: "Invalid conversion session." });
  const extension = String(req.headers["x-file-ext"] || "").match(/^(mp4|m4v)$/i)?.[0];
  if (!extension) return send(res, 400, { error: "Choose an MP4 video." });
  const jobDir = join(renderRoot, id);
  const input = join(jobDir, "input." + extension.toLowerCase());
  const output = join(jobDir, "screenflow-voiceover-wmp.mp4");
  await mkdir(jobDir, { recursive: true });
  let bytes = 0;
  const limiter = new Transform({ transform(chunk, encoding, callback) { bytes += chunk.length; callback(bytes > maxVideoBytes ? new Error("Video exceeds the 1 GB conversion limit.") : null, chunk); } });
  try {
    await pipeline(req, limiter, createWriteStream(input, { flags: "w" }));
    if (!bytes) throw new Error("The selected MP4 is empty.");
    const ffmpeg = process.env.FFMPEG_PATH || (process.platform === "win32" ? "C:\\ffmpeg\\bin\\ffmpeg.exe" : "ffmpeg");
    const ffprobe = process.env.FFPROBE_PATH || (process.platform === "win32" ? "C:\\ffmpeg\\bin\\ffprobe.exe" : "ffprobe");
    await runProcess(ffmpeg, ["-y", "-i", input, "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-tag:v", "avc1", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-profile:a", "aac_low", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart", "-f", "mp4", output]);
    const outputStat = await stat(output);
    if (!outputStat.size) throw new Error("FFmpeg produced an empty video.");
    const probe = await new Promise((resolve, reject) => {
      const child = spawn(ffprobe, ["-v", "error", "-show_entries", "stream=codec_name,profile,pix_fmt,codec_type", "-of", "json", output], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr || "Could not verify the converted video.")));
    });
    const video = probe.streams?.find((stream) => stream.codec_type === "video");
    const audio = probe.streams?.find((stream) => stream.codec_type === "audio");
    if (video?.codec_name !== "h264" || video?.pix_fmt !== "yuv420p" || (audio && audio.codec_name !== "aac")) throw new Error("Converted file did not pass Windows-compatible codec verification.");
    renderJobs.set(id, { output });
    setTimeout(() => { rm(jobDir, { recursive: true, force: true }).catch(() => {}); renderJobs.delete(id); }, 10 * 60 * 1000).unref?.();
    return send(res, 200, { download_url: "/api/render/download/" + id, video_codec: (video.codec_name + " " + (video.profile || "")).trim(), audio_codec: audio ? (audio.codec_name + " " + (audio.profile || "")).trim() : "no audio track", pixel_format: video.pix_fmt });
  } catch (error) {
    await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    return send(res, 500, { error: (error.message || "Could not convert this MP4.") + " Confirm FFmpeg and FFprobe are installed." });
  }
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 18 * 1024 * 1024) throw Object.assign(new Error("Frame data exceeds the 18 MB request limit."), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function normalizedSegments(value, duration, frames = []) {
  if (!Array.isArray(value) || value.length === 0) throw new Error("The model returned no narration steps.");
  const segments = value.slice(0, 30).map((item, index) => {
    let start = Math.max(0, Math.min(duration, Number(item.start_seconds)));
    const rawEvidence = Number(item.evidence_frame_seconds);
    const evidenceIsValid = Number.isFinite(rawEvidence) && rawEvidence >= 0 && rawEvidence <= duration && frames.length > 0;
    const evidenceFrame = evidenceIsValid
      ? frames.reduce((nearest, frame) => Math.abs(Number(frame.timestamp_seconds) - rawEvidence) < Math.abs(Number(nearest.timestamp_seconds) - rawEvidence) ? frame : nearest, frames[0])
      : null;
    const action = String(item.action || "Screen action").trim();
    const narration = String(item.narration || "").trim();
    const isInteraction = /\b(click|clicked|clicking|tap|tapped|select|selected|typing|typed|enter|entered|press|pressed|choose|chosen|drag|dropped)\b/i.test(`${action} ${narration}`);
    const isStateTransition = /\b(load|loads|loading|loaded|ready|appear|appears|open|opens|opened|entering)\b/i.test(action);
    if ((isInteraction || isStateTransition) && evidenceFrame) start = Number(evidenceFrame.timestamp_seconds);
    const rawEnd = Number(item.end_seconds);
    const end = Math.max(start, Math.min(duration, rawEnd));
    if (!Number.isFinite(start) || !Number.isFinite(end) || !narration) throw new Error(`Narration step ${index + 1} is incomplete.`);
    return {
      id: crypto.randomUUID(),
      start_seconds: Number(start.toFixed(2)),
      end_seconds: Number(Math.min(duration, Math.max(start, end)).toFixed(2)),
      action,
      narration,
      evidence_frame_seconds: Number((evidenceFrame ? evidenceFrame.timestamp_seconds : start).toFixed(2)),
    };
  }).sort((a, b) => a.start_seconds - b.start_seconds);

  const isInteraction = (segment) => /\b(click|clicked|clicking|tap|tapped|select|selected|typing|typed|enter|entered|press|pressed|choose|chosen|drag|dropped)\b/i.test(`${segment.action} ${segment.narration}`);
  for (let index = 0; index < segments.length - 1;) {
    const current = segments[index];
    const next = segments[index + 1];
    const genericPageLoad = /\b(page|screen|workspace)\b.*\b(load|loads|loading|ready|open|opens|appear|appears)\b|\b(once|when)\b.*\b(page|screen|workspace)\b.*\b(load|loads|loading)\b/i.test(`${current.action} ${current.narration}`);
    if (genericPageLoad && isInteraction(next) && next.start_seconds - current.start_seconds < 1.25) {
      segments.splice(index, 1);
      continue;
    }
    if (current.end_seconds > next.start_seconds) current.end_seconds = next.start_seconds;
    index++;
  }
  return segments;
}

async function analyze(req, res) {
  let input;
  try { input = await readJson(req); }
  catch (error) { return send(res, error.status || 400, { error: error.message || "Invalid JSON request." }); }

  const duration = Number(input.duration_seconds);
  const frames = input.frames;
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(frames) || frames.length < 2) {
    return send(res, 400, { error: "Send a video duration and at least two sampled frames." });
  }
  if (frames.length > 32) return send(res, 400, { error: "This app accepts up to 32 sampled frames per video." });
  if (frames.some((frame) => typeof frame.data !== "string" || !frame.data || !Number.isFinite(Number(frame.timestamp_seconds)))) {
    return send(res, 400, { error: "One or more sampled frames are invalid. Re-select the video and try again." });
  }

  const language = String(input.language || "English").slice(0, 40);
  const frameTimeline = frames.map((frame) => `${Number(frame.timestamp_seconds).toFixed(2)}s (visual-change ${Number(frame.visual_change_score || 0).toFixed(3)})`).join(", ");
  const prompt = `You write concise, accurate voiceover scripts for screen-recording tutorials. Inspect the frames in chronological order, beginning with the opening frames at 0 seconds. Do not skip or delay the first visible user action. Frame timestamps and local visual-change scores are: ${frameTimeline}. The score is pixel change between nearby locally sampled frames; it can indicate cursor movement or a UI transition, but is not proof of a click by itself. Match each image to its exact timestamp. For every step, start_seconds is the source-video moment its described action or screen state begins; it is not the time the narration should finish. Infer only actions visible or strongly supported by the sequence. Do not invent clicks, typing, results, or UI labels. Give every distinct user action its own narration step and name the visible control when legible. For click/select/type actions, set start_seconds to the earliest selected frame that supports the interaction, and set evidence_frame_seconds to that same frame. If a click leads to a delayed page transition, do not timestamp the click at the later destination/workspace frame: use the earlier interaction cue, supported by the later transition. A navigation or creation click must occur before the screen it opens; never place that click after its resulting page/workspace is already visible. For page-load or workspace-ready steps, set start_seconds and evidence_frame_seconds to the first selected frame where that state is actually visible, not a later frame in the same unchanged interval. A cursor merely resting over a control is not proof unless the subsequent screen sequence supports that action. Do not use the midpoint of a long loading interval as the click time. Keep page-load commentary brief; do not add generic filler such as “Once the page loads...” when the user performs another action as soon as the page appears. Do not let a page-load narration delay or overlap the next action; omit unimportant waiting narration if it cannot fit before that action. Use separate steps for the click and a later workspace-ready state only when both are useful. Write natural spoken narration in ${language}, concise enough to fit before the next distinct action. Return only JSON with this exact shape: {"segments":[{"start_seconds":0,"end_seconds":4,"action":"Short visible action","narration":"Words to speak","evidence_frame_seconds":0}]}. Keep source-video timestamps chronological and segment ranges non-overlapping. Video duration: ${duration.toFixed(2)} seconds.`;
  const provider = String(input.provider || process.env.AI_PROVIDER || (process.env.OLLAMA_API_KEY ? "ollama" : process.env.GEMINI_API_KEY ? "gemini" : "huggingface"));
  let url;
  let headers = { "content-type": "application/json" };
  let body;
  if (provider === "gemini") {
    if (!process.env.GEMINI_API_KEY) return send(res, 503, { error: "Gemini is selected. Set GEMINI_API_KEY in .env and restart the app." });
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`;
    headers["x-goog-api-key"] = process.env.GEMINI_API_KEY;
    const parts = [{ text: prompt }];
    for (const frame of frames) {
      parts.push({ text: `Frame at ${Number(frame.timestamp_seconds).toFixed(2)} seconds; visual-change score ${Number(frame.visual_change_score || 0).toFixed(3)}.` });
      parts.push({ inline_data: { mime_type: "image/jpeg", data: frame.data } });
    }
    body = { contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", temperature: 0.2 } };
  } else if (provider === "ollama") {
    if (!process.env.OLLAMA_API_KEY) return send(res, 503, { error: "Ollama Cloud is selected. Set OLLAMA_API_KEY in .env and restart the app." });
    if (!/gemma4/i.test(ollamaModel)) return send(res, 400, { error: "This step sends video frames, so the selected Ollama model must accept images. Use OLLAMA_MODEL=gemma4:31b. The other listed Ollama models are text-only for this workflow." });
    url = "https://ollama.com/api/chat";
    headers.authorization = `Bearer ${process.env.OLLAMA_API_KEY}`;
    body = { model: ollamaModel, messages: [{ role: "user", content: prompt, images: frames.map((frame) => frame.data) }], format: "json", stream: false, options: { temperature: 0.2 } };
  } else if (provider === "huggingface") {
    if (!process.env.HF_TOKEN) return send(res, 503, { error: "Hugging Face is selected. Set HF_TOKEN in .env and restart the app." });
    url = "https://router.huggingface.co/v1/chat/completions";
    headers.authorization = `Bearer ${process.env.HF_TOKEN}`;
    const content = [{ type: "text", text: prompt }];
    for (const frame of frames) {
      content.push({ type: "text", text: `Frame at ${Number(frame.timestamp_seconds).toFixed(2)} seconds; visual-change score ${Number(frame.visual_change_score || 0).toFixed(3)}.` });
      content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${frame.data}` } });
    }
    body = { model: huggingFaceModel, messages: [{ role: "user", content }], temperature: 0.2 };
  } else {
    return send(res, 400, { error: "Choose Ollama Cloud, Gemini, or Hugging Face." });
  }
  try {
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) return send(res, 502, { error: result.error?.message || result.message || `${provider} request failed (${response.status}).` });
    const text = provider === "gemini"
      ? result.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("")
      : provider === "ollama"
        ? result.message?.content
        : result.choices?.[0]?.message?.content;
    if (!text) return send(res, 502, { error: `${provider} returned an empty script.` });
    const parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    const usedModel = provider === "gemini" ? geminiModel : provider === "ollama" ? ollamaModel : huggingFaceModel;
    return send(res, 200, { segments: normalizedSegments(parsed.segments, duration, frames), provider, model: usedModel });
  } catch (error) {
    return send(res, 502, { error: error.message || "Could not analyze these frames." });
  }
}

async function generateVoiceover(req, res) {
  if (!process.env.ELEVENLABS_API_KEY) {
    return send(res, 503, { error: "ElevenLabs voiceover is selected. Set ELEVENLABS_API_KEY in .env and restart the app." });
  }
  let input;
  try { input = await readJson(req); }
  catch (error) { return send(res, error.status || 400, { error: error.message || "Invalid voiceover request." }); }

  const text = String(input.text || "").trim();
  if (!text) return send(res, 400, { error: "Add narration text before generating voiceover." });
  if (text.length > 5000) return send(res, 400, { error: "Each narration step must be 5,000 characters or fewer." });

  // Free-plan API access cannot use Voice Library voices. Rachel is the
  // prebuilt voice already verified with this account's short TTS request.
  const voices = { rachel: "21m00Tcm4TlvDq8ikWAM" };
  const voice = voices[String(input.voice || "rachel").toLowerCase()];
  if (!voice) return send(res, 400, { error: "Choose a supported built-in ElevenLabs voice." });

  try {
    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_22050_32`, {
      method: "POST",
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify({
        text,
        model_id: process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5",
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      const detail = result.detail?.message || result.detail?.status || result.message;
      const message = response.status === 402
        ? "ElevenLabs requires an available API credit balance and Text to Speech permission for this key. Check your ElevenLabs plan and API key settings."
        : detail || `ElevenLabs request failed (${response.status}).`;
      return send(res, response.status === 401 || response.status === 402 || response.status === 429 ? response.status : 502, { error: message });
    }
    const audio = Buffer.from(await response.arrayBuffer());
    if (!audio.length || audio.length > 15 * 1024 * 1024) return send(res, 502, { error: "ElevenLabs returned empty or oversized audio." });
    return send(res, 200, audio, "audio/mpeg");
  } catch (error) {
    return send(res, 502, { error: error.message || "Could not generate voiceover." });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/analyze") return analyze(req, res);
  if (req.method === "POST" && req.url === "/api/voiceover") return generateVoiceover(req, res);
  if (req.method === "POST" && req.url === "/api/render/upload/video") return uploadRenderFile(req, res, "video");
  if (req.method === "POST" && req.url === "/api/render/upload/audio") return uploadRenderFile(req, res, "audio");
  if (req.method === "POST" && req.url === "/api/render") return renderVideo(req, res);
  if (req.method === "POST" && req.url === "/api/convert/windows-compatible") return convertExistingMp4(req, res);
  const downloadMatch = req.method === "GET" && req.url.match(/^\/api\/render\/download\/([0-9a-f-]+)$/i);
  if (downloadMatch) return downloadRender(req, res, downloadMatch[1]);
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
  const requested = req.url === "/" ? "/index.html" : decodeURIComponent(req.url.split("?")[0]);
  const path = normalize(join(root, requested));
  if (!path.startsWith(root)) return send(res, 403, { error: "Forbidden." });
  try {
    const body = await readFile(path);
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    send(res, 404, { error: "Not found." });
  }
});

server.listen(port, () => console.log(`ScreenFlow Voiceover listening on http://localhost:${port}`));
