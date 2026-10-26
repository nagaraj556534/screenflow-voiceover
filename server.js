import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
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

function normalizedSegments(value, duration) {
  if (!Array.isArray(value) || value.length === 0) throw new Error("The model returned no narration steps.");
  return value.slice(0, 30).map((item, index) => {
    const start = Math.max(0, Math.min(duration, Number(item.start_seconds)));
    const end = Math.max(start, Math.min(duration, Number(item.end_seconds)));
    const narration = String(item.narration || "").trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || !narration) throw new Error(`Narration step ${index + 1} is incomplete.`);
    return {
      id: crypto.randomUUID(),
      start_seconds: Number(start.toFixed(2)),
      end_seconds: Number(Math.max(start + 0.5, end).toFixed(2)),
      action: String(item.action || "Screen action").trim(),
      narration,
      evidence_frame_seconds: Number(item.evidence_frame_seconds ?? start),
    };
  }).sort((a, b) => a.start_seconds - b.start_seconds);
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
  const prompt = `You write concise, accurate voiceover scripts for screen-recording tutorials. Inspect the frames in chronological order. Their timestamps in seconds are: ${frames.map((f) => Number(f.timestamp_seconds).toFixed(2)).join(", ")}. Match the images to timestamps in that order. Infer only actions visible or strongly supported by the sequence. Do not invent clicks, typing, results, or UI labels. When a distinct user action is visible, give it its own narration step instead of merging it into nearby navigation or loading. Name the visible button or control when legible. A cursor hover alone is not proof of a click. Combine only frames that show the same continuous action. Write natural spoken narration in ${language}. Return only JSON with this exact shape: {"segments":[{"start_seconds":0,"end_seconds":4,"action":"Short visible action","narration":"Words to speak","evidence_frame_seconds":0}]}. Use source-video seconds, keep segments chronological and non-overlapping, and keep narration short enough to fit its source range. Video duration: ${duration.toFixed(2)} seconds.`;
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
      parts.push({ text: `Frame at ${Number(frame.timestamp_seconds).toFixed(2)} seconds.` });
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
      content.push({ type: "text", text: `Frame at ${Number(frame.timestamp_seconds).toFixed(2)} seconds.` });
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
    return send(res, 200, { segments: normalizedSegments(parsed.segments, duration), provider, model: usedModel });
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

