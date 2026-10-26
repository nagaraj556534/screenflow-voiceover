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
const model = process.env.GEMINI_MODEL || "gemini-3.8-flash";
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
  if (!process.env.GEMINI_API_KEY) return send(res, 503, { error: "Add GEMINI_API_KEY to your environment, then restart the app." });
  let input;
  try { input = await readJson(req); }
  catch (error) { return send(res, error.status || 400, { error: error.message || "Invalid JSON request." }); }

  const duration = Number(input.duration_seconds);
  const frames = input.frames;
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(frames) || frames.length < 2) {
    return send(res, 400, { error: "Send a video duration and at least two sampled frames." });
  }
  if (frames.length > 14 || frames.some((frame) => typeof frame.data !== "string" || !Number.isFinite(Number(frame.timestamp_seconds)))) {
    return send(res, 400, { error: "Frame data is invalid or contains too many samples." });
  }

  const language = String(input.language || "English").slice(0, 40);
  const parts = [{ text: `You write concise, accurate voiceover scripts for screen-recording tutorials. Inspect the frames in chronological order. The timestamp label immediately before each image is its time in the source video. Infer only actions that are visible or strongly supported by the sequence. Do not invent clicks, typing, results, or UI labels. Combine consecutive frames into clear steps. Write natural spoken narration in ${language}. Return only JSON with this exact shape: {"segments":[{"start_seconds":0,"end_seconds":4,"action":"Short visible action","narration":"Words to speak","evidence_frame_seconds":0}]}. Use seconds from the source video, keep segments chronological and non-overlapping, and keep narration short enough to fit its source range. Video duration: ${duration.toFixed(2)} seconds.` }];
  for (const frame of frames) {
    parts.push({ text: `Source frame at ${Number(frame.timestamp_seconds).toFixed(2)} seconds.` });
    parts.push({ inline_data: { mime_type: "image/jpeg", data: frame.data } });
  }

  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", temperature: 0.2 } }),
    });
    const result = await response.json();
    if (!response.ok) return send(res, 502, { error: result.error?.message || `Gemini request failed (${response.status}).` });
    const text = result.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("");
    if (!text) return send(res, 502, { error: "Gemini returned an empty script." });
    const parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    return send(res, 200, { segments: normalizedSegments(parsed.segments, duration), model });
  } catch (error) {
    return send(res, 502, { error: error.message || "Could not analyze these frames." });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/analyze") return analyze(req, res);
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

