const $ = (selector) => document.querySelector(selector);
const video = $("#video");
const fileInput = $("#videoFile");
const canvas = $("#frameCanvas");
const context = canvas.getContext("2d", { willReadFrequently: false });
const motionCanvas = document.createElement("canvas");
const motionContext = motionCanvas.getContext("2d", { willReadFrequently: true });
let videoUrl = null;
let originalVideoFile = null;
let frames = [];
let segments = [];
let videoDuration = 0;
let generatingVoiceover = false;
let renderingVideo = false;
let syncedTimeline = null;
let existingMp4File = null;
let convertingMp4 = false;

function clearVoiceoverAudio() {
  for (const segment of segments) if (segment.audioUrl) URL.revokeObjectURL(segment.audioUrl);
}

function setVoiceoverStatus(message, state = "") {
  const status = $("#voiceoverStatus");
  status.textContent = message;
  status.dataset.state = state;
}

function updateVoiceoverPanel() {
  $("#voiceoverPanel").hidden = segments.length === 0;
  const pending = segments.filter((segment) => !segment.audioUrl);
  const characterCount = pending.reduce((sum, segment) => sum + String(segment.narration || "").length, 0);
  $("#voiceoverEstimate").textContent = pending.length
    ? `About ${characterCount.toLocaleString()} narration characters will be sent to ElevenLabs. Credits are used only when generated.`
    : `All ${segments.length} narration steps have audio. Download the synced WAV when ready.`;
  const generate = $("#generateVoiceover");
  generate.disabled = generatingVoiceover || pending.length === 0;
  generate.textContent = pending.length && segments.some((segment) => segment.audioUrl)
    ? `Generate remaining voiceover (${pending.length})`
    : "Generate voiceover";
  $("#downloadSyncedWav").disabled = generatingVoiceover || !segments.length || pending.length > 0;
  $("#exportVideo").disabled = generatingVoiceover || renderingVideo || !originalVideoFile || !segments.length || pending.length > 0;
}

function setError(message = "") {
  const box = $("#errorBox");
  box.textContent = message;
  box.hidden = !message;
}

function formatTime(value) {
  const seconds = Math.max(0, Number(value) || 0);
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function setBusy(busy, label = "Analyzing frames…") {
  const button = $("#analyzeButton");
  button.disabled = busy || !video.src;
  $("#analyzeLabel").textContent = busy ? label : "Analyze video & draft script";
  if (!busy) $("#samplingText").textContent = "Nearby moments are compared locally; only selected frames are sent for script analysis.";
}

function onFile(file) {
  if (!file) return;
  fileInput.value = "";
  if (!file.type.startsWith("video/")) return setError("Choose a video file to continue.");
  if (file.size > 1024 * 1024 * 1024) return setError("This first version supports videos up to 1 GB.");
  setError();
  originalVideoFile = file;
  syncedTimeline = null;
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(file);
  video.src = videoUrl;
  video.load();
  $("#dropzone").hidden = true;
  $("#videoWrap").hidden = false;
  $("#videoName").textContent = file.name;
  $("#emptyScript").hidden = false;
  $("#segmentList").hidden = true;
  $("#scriptActions").hidden = true;
  $("#frameSection").hidden = true;
  $("#draftTag").textContent = "READY TO ANALYZE";
  $("#stepTimeline").classList.add("active");
  clearVoiceoverAudio();
  segments = [];
  updateVoiceoverPanel();
  setVoiceoverStatus("Audio is generated only when you click the button.");
  setBusy(false);
}

function seekTo(time) {
  return new Promise((resolve, reject) => {
    const onSeeked = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error("Could not read a frame from this video.")); };
    const cleanup = () => {
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    video.currentTime = Math.min(Math.max(0.05, time), Math.max(0.05, videoDuration - 0.05));
  });
}

async function sampleFrames() {
  // Compare four moments in each coarse window. Include the opening frame and
  // reserve two extra samples for the first few seconds so the first action
  // cannot disappear when later page transitions dominate the change scores.
  const count = Math.min(24, Math.max(8, Math.ceil(videoDuration / 1.2)));
  const samplesPerWindow = 4;
  const samplePositions = [0.03, 0.28, 0.56, 0.84];
  const windowDuration = videoDuration / count;
  const windows = [];
  const originalTime = video.currentTime;
  let previousPixels = null;
  video.pause();
  for (let windowIndex = 0; windowIndex < count; windowIndex++) {
    const candidates = [];
    for (let sampleIndex = 0; sampleIndex < samplesPerWindow; sampleIndex++) {
      const timestamp = Math.min(Math.max(0.02, videoDuration - 0.02), windowDuration * (windowIndex + samplePositions[sampleIndex]));
      $("#samplingText").textContent = `Finding action moments locally… ${windowIndex + 1}/${count}, sample ${sampleIndex + 1}/${samplesPerWindow}`;
      await seekTo(timestamp);
      const scale = Math.min(1, 800 / video.videoWidth);
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.72);

      const probeWidth = 160;
      const probeHeight = Math.max(1, Math.round(video.videoHeight * probeWidth / video.videoWidth));
      motionCanvas.width = probeWidth;
      motionCanvas.height = probeHeight;
      motionContext.drawImage(video, 0, 0, probeWidth, probeHeight);
      const pixels = motionContext.getImageData(0, 0, probeWidth, probeHeight).data;
      let changedPixels = 0;
      if (previousPixels) {
        for (let pixel = 0; pixel < pixels.length; pixel += 4) {
          const difference = Math.abs(pixels[pixel] - previousPixels[pixel])
            + Math.abs(pixels[pixel + 1] - previousPixels[pixel + 1])
            + Math.abs(pixels[pixel + 2] - previousPixels[pixel + 2]);
          if (difference > 90) changedPixels++;
        }
      }
      const visualChangeScore = previousPixels ? changedPixels / (pixels.length / 4) : 0;
      previousPixels = pixels;
      const candidate = {
        timestamp_seconds: Number(timestamp.toFixed(2)),
        data: dataUrl.split(",")[1],
        preview: dataUrl,
        visual_change_score: Number(visualChangeScore.toFixed(4)),
        sampleIndex,
      };
      candidates.push(candidate);
    }
    candidates.sort((a, b) => b.visual_change_score - a.visual_change_score);
    windows.push({ candidates, best: candidates[0], selected: new Set([candidates[0]]) });
  }
  video.currentTime = originalTime;

  const selected = windows.flatMap((window) => [...window.selected]);
  for (let windowIndex = 0; windowIndex < Math.min(2, windows.length); windowIndex++) {
    const window = windows[windowIndex];
    const extra = window.candidates
      .filter((candidate) => !window.selected.has(candidate))
      .sort((a, b) => b.visual_change_score - a.visual_change_score || a.sampleIndex - b.sampleIndex)[0];
    if (extra) {
      window.selected.add(extra);
      selected.push(extra);
    }
  }
  let remaining = 32 - selected.length;
  const activeWindows = [...windows].sort((a, b) => b.best.visual_change_score - a.best.visual_change_score);
  for (let round = 0; remaining > 0; round++) {
    let added = false;
    for (const window of activeWindows) {
      if (remaining <= 0) break;
      const bestIndex = window.best.sampleIndex;
      const next = window.candidates
        .filter((candidate) => !window.selected.has(candidate))
        .sort((a, b) => {
          const distanceA = Math.abs(a.sampleIndex - bestIndex);
          const distanceB = Math.abs(b.sampleIndex - bestIndex);
          return distanceA - distanceB || a.sampleIndex - b.sampleIndex;
        })[0];
      if (!next) continue;
      window.selected.add(next);
      selected.push(next);
      remaining--;
      added = true;
    }
    if (!added || round > samplesPerWindow) break;
  }
  return selected
    .sort((a, b) => a.timestamp_seconds - b.timestamp_seconds)
    .map(({ sampleIndex, ...frame }) => frame);
}

function renderFrames() {
  const grid = $("#frameGrid");
  grid.replaceChildren();
  for (const frame of frames) {
    const card = document.createElement("div");
    card.className = "frame-card";
    const image = document.createElement("img");
    image.src = frame.preview;
    image.alt = `Sample frame at ${formatTime(frame.timestamp_seconds)}`;
    const time = document.createElement("span");
    time.textContent = formatTime(frame.timestamp_seconds);
    card.append(image, time);
    grid.append(card);
  }
  $("#frameCount").textContent = `${frames.length} frames`;
  $("#frameSection").hidden = false;
}

function renderSegments() {
  const list = $("#segmentList");
  list.replaceChildren();
  segments.forEach((segment, index) => {
    const card = document.createElement("article");
    card.className = "segment";
    const head = document.createElement("div");
    head.className = "segment-head";
    const number = document.createElement("span");
    number.className = "segment-number";
    number.textContent = `STEP ${String(index + 1).padStart(2, "0")}`;
    const times = document.createElement("div");
    times.className = "time-inputs";
    const start = document.createElement("input");
    start.type = "number"; start.min = "0"; start.max = String(videoDuration); start.step = "0.1"; start.value = segment.start_seconds; start.setAttribute("aria-label", `Step ${index + 1} start time in seconds`);
    const dash = document.createElement("span"); dash.textContent = "—";
    const end = document.createElement("input");
    end.type = "number"; end.min = "0"; end.max = String(videoDuration); end.step = "0.1"; end.value = segment.end_seconds; end.setAttribute("aria-label", `Step ${index + 1} end time in seconds`);
    start.addEventListener("change", () => { segment.start_seconds = Math.max(0, Math.min(videoDuration, Number(start.value))); start.value = segment.start_seconds; syncedTimeline = null; });
    end.addEventListener("change", () => { segment.end_seconds = Math.max(Number(start.value), Math.min(videoDuration, Number(end.value))); end.value = segment.end_seconds; syncedTimeline = null; });
    times.append(start, dash, end);
    head.append(number, times);
    const action = document.createElement("div");
    action.className = "action-label";
    action.textContent = segment.action || "Screen action";
    const narration = document.createElement("textarea");
    narration.value = segment.narration;
    narration.setAttribute("aria-label", `Narration for step ${index + 1}`);
    narration.addEventListener("input", () => {
      segment.narration = narration.value;
      syncedTimeline = null;
      if (segment.audioUrl) {
        URL.revokeObjectURL(segment.audioUrl);
        segment.audioUrl = null;
        card.querySelector("audio.generated-audio")?.remove();
        setVoiceoverStatus("Narration changed. Regenerate its audio to keep the voiceover up to date.");
      }
      updateVoiceoverPanel();
    });
    const actions = document.createElement("div");
    actions.className = "segment-actions";
    const remove = document.createElement("button");
    remove.type = "button"; remove.textContent = "Remove step";
    remove.addEventListener("click", () => {
      if (segment.audioUrl) URL.revokeObjectURL(segment.audioUrl);
      segments.splice(index, 1);
      syncedTimeline = null;
      renderSegments();
    });
    actions.append(remove);
    card.append(head, action, narration, actions);
    if (segment.audioUrl) {
      const audio = document.createElement("audio");
      audio.className = "generated-audio";
      audio.controls = true;
      audio.preload = "none";
      audio.src = segment.audioUrl;
      audio.setAttribute("aria-label", `Generated voiceover for step ${index + 1}`);
      card.append(audio);
    }
    list.append(card);
  });
  list.hidden = false;
  $("#emptyScript").hidden = segments.length > 0;
  $("#scriptActions").hidden = segments.length === 0;
  $("#draftTag").textContent = `${segments.length} STEPS · EDITABLE`;
  $("#scriptTitle").textContent = segments.length ? "Review every line." : "The story, step by step.";
  updateVoiceoverPanel();
}

async function analyze() {
  if (!video.src || !Number.isFinite(videoDuration)) return;
  setError();
    setBusy(true, "Finding action moments locally…");
  try {
    frames = await sampleFrames();
    renderFrames();
    setBusy(true, "Drafting timestamped steps…");
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: $("#provider").value, duration_seconds: videoDuration, language: $("#language").value, frames: frames.map(({ timestamp_seconds, data, visual_change_score }) => ({ timestamp_seconds, data, visual_change_score })) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Analysis failed.");
    clearVoiceoverAudio();
    segments = result.segments;
    renderSegments();
    $("#stepTimeline").classList.add("active");
  } catch (error) {
    setError(error.message || "Something went wrong while drafting the script.");
  } finally {
    setBusy(false);
  }
}

function downloadScript() {
  const cleanSegments = segments.map(({ audioUrl, ...segment }) => segment);
  const data = { title: $("#videoName").textContent, language: $("#language").value, video_duration_seconds: videoDuration, segments: cleanSegments };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "screenflow-script.json";
  link.click();
  URL.revokeObjectURL(link.href);
}

async function generateVoiceover() {
  if (generatingVoiceover || !segments.length) return;
  generatingVoiceover = true;
  updateVoiceoverPanel();
  setError();
  try {
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      if (segment.audioUrl) continue;
      setVoiceoverStatus(`Generating voiceover for step ${index + 1} of ${segments.length}…`);
      const response = await fetch("/api/voiceover", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: segment.narration, voice: $("#voiceChoice").value }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || `Voice generation failed (${response.status}).`);
      }
      const blob = await response.blob();
      if (!blob.size) throw new Error(`ElevenLabs returned empty audio for step ${index + 1}.`);
      segment.audioUrl = URL.createObjectURL(blob);
      renderSegments();
      updateVoiceoverPanel();
    }
  syncedTimeline = null;
  setVoiceoverStatus("Voiceover ready. Export the MP4 to hold a screen when its narration needs more time.", "success");
  } catch (error) {
    setVoiceoverStatus(error.message || "Could not generate voiceover.", "error");
  } finally {
    generatingVoiceover = false;
    updateVoiceoverPanel();
  }
}

function encodeMonoWav(audioBuffer) {
  const samples = audioBuffer.getChannelData(0);
  const output = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(output);
  const writeText = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  writeText(0, "RIFF");
  view.setUint32(4, output.byteLength - 8, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, audioBuffer.sampleRate, true);
  view.setUint32(28, audioBuffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  const gain = peak > 0.98 ? 0.98 / peak : 1;
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] * gain));
    view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return new Blob([output], { type: "audio/wav" });
}

async function buildSyncedTimeline() {
  if (segments.some((segment) => !segment.audioUrl)) throw new Error("Generate audio for every narration step first.");
  let decodeContext;
  try {
    const sampleRate = 22050;
    decodeContext = new AudioContext();
    const decodedClips = [];
    for (const segment of segments) {
      const response = await fetch(segment.audioUrl);
      const encoded = await response.arrayBuffer();
      const decoded = await decodeContext.decodeAudioData(encoded);
      decodedClips.push(decoded);
    }

    const holds = [];
    let cumulativeHold = 0;
    const schedule = [];
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const clip = decodedClips[index];
      const start = Math.max(0, Math.min(videoDuration, Number(segment.start_seconds) || 0));
      const end = Math.max(start, Math.min(videoDuration, Number(segment.end_seconds) || videoDuration));
      const mappedStart = start + cumulativeHold;
      const mappedEnd = end + cumulativeHold;
      // Anchor each line to the start of its visible source-video interval.
      // When it outlasts that interval, hold the last frame at the interval's
      // end and shift all subsequent footage by the overflow.
      const speechStart = mappedStart;
      const voiceEnd = speechStart + clip.duration;
      const holdDuration = Math.max(0, voiceEnd - mappedEnd);
      if (holdDuration > 0.05) {
        holds.push({ time_seconds: end, duration_seconds: holdDuration });
        cumulativeHold += holdDuration;
      }
      schedule.push({ clip, start: speechStart });
    }
    const outputDuration = videoDuration + cumulativeHold;
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(outputDuration * sampleRate)), sampleRate);
    for (const { clip, start } of schedule) {
      const source = offline.createBufferSource();
      source.buffer = clip;
      source.connect(offline.destination);
      source.start(start);
    }
    const rendered = await offline.startRendering();
    return { wav: encodeMonoWav(rendered), holds, outputDuration };
  } finally {
    if (decodeContext && decodeContext.state !== "closed") await decodeContext.close();
  }
}

async function downloadSyncedWav() {
  if (segments.some((segment) => !segment.audioUrl)) return;
  const button = $("#downloadSyncedWav");
  button.disabled = true;
  setVoiceoverStatus("Laying each voice clip onto the timeline, adding silence for frame holds…");
  try {
    syncedTimeline = await buildSyncedTimeline();
    const wav = syncedTimeline.wav;
    const url = URL.createObjectURL(wav);
    const link = document.createElement("a");
    link.href = url;
    link.download = "screenflow-voiceover-synced.wav";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    const holdCount = syncedTimeline.holds.length;
    setVoiceoverStatus(`Synced WAV downloaded${holdCount ? ` with ${holdCount} screen hold${holdCount === 1 ? "" : "s"} (${syncedTimeline.outputDuration.toFixed(1)}s total)` : "; no extra holds were needed"}.`, "success");
  } catch (error) {
    setVoiceoverStatus(error.message || "Could not assemble the synced WAV in this browser.", "error");
  } finally {
    updateVoiceoverPanel();
  }
}

async function exportVideoWithHolds() {
  if (!originalVideoFile || segments.some((segment) => !segment.audioUrl) || renderingVideo) return;
  renderingVideo = true;
  updateVoiceoverPanel();
  try {
    setVoiceoverStatus("Preparing the synced voice track and screen holds…");
    syncedTimeline = await buildSyncedTimeline();
    const id = crypto.randomUUID();
    for (const [kind, blob, name] of [["video", originalVideoFile, originalVideoFile.name], ["audio", syncedTimeline.wav, "voiceover.wav"]]) {
      setVoiceoverStatus(`Sending ${kind} to the local renderer…`);
      const extension = kind === "video" ? name.split(".").pop().toLowerCase() : "wav";
      const response = await fetch(`/api/render/upload/${kind}`, { method: "POST", headers: { "x-render-id": id, "x-file-ext": extension }, body: blob });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `${kind} upload failed (${response.status}).`);
    }
    const compatibility = $("#exportCompatibility").value;
    setVoiceoverStatus(compatibility === "windows" ? "Rendering Windows Media Player-compatible MP4 locally…" : "Rendering standard MP4 locally with held frames…");
    const response = await fetch("/api/render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, video_duration_seconds: videoDuration, output_duration_seconds: syncedTimeline.outputDuration, holds: syncedTimeline.holds, export_compatibility: compatibility }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `MP4 render failed (${response.status}).`);
    const link = document.createElement("a");
    link.href = result.download_url;
    link.download = "screenflow-voiceover.mp4";
    link.click();
    setVoiceoverStatus(`MP4 exported (${result.video_codec} + ${result.audio_codec}) with ${syncedTimeline.holds.length} screen hold${syncedTimeline.holds.length === 1 ? "" : "s"}. The exported video is ${syncedTimeline.outputDuration.toFixed(1)}s.`, "success");
  } catch (error) {
    setVoiceoverStatus(error.message || "Could not export the MP4.", "error");
  } finally {
    renderingVideo = false;
    updateVoiceoverPanel();
  }
}

async function convertExistingMp4() {
  if (!existingMp4File || convertingMp4) return;
  convertingMp4 = true;
  const button = $("#convertExistingMp4");
  button.disabled = true;
  const id = crypto.randomUUID();
  try {
    $("#compatibilityStatus").textContent = "Converting locally to H.264 Baseline + AAC…";
    const extension = existingMp4File.name.split(".").pop().toLowerCase();
    const response = await fetch("/api/convert/windows-compatible", {
      method: "POST",
      headers: { "x-render-id": id, "x-file-ext": extension },
      body: existingMp4File,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Conversion failed (" + response.status + ").");
    const link = document.createElement("a");
    link.href = result.download_url;
    link.download = "screenflow-voiceover-wmp.mp4";
    link.click();
    $("#compatibilityStatus").textContent = "Converted and verified: " + result.video_codec + " video, " + result.audio_codec + " audio, " + result.pixel_format + ". No voiceover/API credits were used.";
    $("#compatibilityStatus").dataset.state = "success";
  } catch (error) {
    $("#compatibilityStatus").textContent = error.message || "Could not convert this MP4.";
    $("#compatibilityStatus").dataset.state = "error";
  } finally {
    convertingMp4 = false;
    button.disabled = !existingMp4File;
  }
}

$("#chooseVideo").addEventListener("click", () => fileInput.click());
$("#replaceVideo").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => onFile(fileInput.files?.[0]));
$("#analyzeButton").addEventListener("click", analyze);
$("#addStep").addEventListener("click", () => {
  syncedTimeline = null;
  segments.push({ id: crypto.randomUUID(), start_seconds: 0, end_seconds: Math.min(5, videoDuration), action: "New step", narration: "Write narration for this step." });
  renderSegments();
});
$("#downloadScript").addEventListener("click", downloadScript);
$("#generateVoiceover").addEventListener("click", generateVoiceover);
$("#downloadSyncedWav").addEventListener("click", downloadSyncedWav);
$("#exportVideo").addEventListener("click", exportVideoWithHolds);
$("#chooseExistingMp4").addEventListener("click", () => $("#existingMp4").click());
$("#existingMp4").addEventListener("change", () => {
  existingMp4File = $("#existingMp4").files?.[0] || null;
  $("#existingMp4Name").textContent = existingMp4File?.name || "No file selected";
  $("#convertExistingMp4").disabled = !existingMp4File || convertingMp4;
  $("#compatibilityStatus").textContent = "";
});
$("#convertExistingMp4").addEventListener("click", convertExistingMp4);
$("#provider").addEventListener("change", () => {
  const help = {
    ollama: `Ollama Cloud uses your server-side key and Gemma 4 vision model. Add OLLAMA_API_KEY to .env.`,
    gemini: `Gemini uses the server-side API key. Add GEMINI_API_KEY to .env.`,
    huggingface: `Hugging Face Inference needs an HF_TOKEN and a vision model/provider. Availability and credits depend on your account.`,
  };
  $("#providerHelp").textContent = help[$("#provider").value];
});
video.addEventListener("loadedmetadata", () => {
  videoDuration = video.duration;
  $("#analyzeButton").disabled = false;
  $("#draftTag").textContent = `${formatTime(videoDuration)} VIDEO READY`;
});
$("#dropzone").addEventListener("click", (event) => { if (event.target === $("#dropzone")) fileInput.click(); });
$("#dropzone").addEventListener("dragover", (event) => { event.preventDefault(); $("#dropzone").classList.add("dragover"); });
$("#dropzone").addEventListener("dragleave", () => $("#dropzone").classList.remove("dragover"));
$("#dropzone").addEventListener("drop", (event) => { event.preventDefault(); $("#dropzone").classList.remove("dragover"); onFile(event.dataTransfer.files?.[0]); });
