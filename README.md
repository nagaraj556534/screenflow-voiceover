# ScreenFlow Voiceover

Turn a screen recording into an editable, step-by-step tutorial with narration aligned to the footage.

## Current MVP

- Upload a local video and preview it in the browser.
- Sample up to 32 frames locally (about one per second for short recordings) and show the evidence frames with timestamps.
- Send only those still frames to Ollama Cloud, Gemini, or Hugging Face Inference for a timestamped script draft.
- Edit narration and source-video start/end times, add or remove steps, and download the script as JSON.

AI credentials stay on the local Node server; the browser never receives a key. Ollama Cloud uses Gemma 4 31B for image understanding by default. AI voice generation and final video rendering are the next milestone; they are not implemented yet.

## Run locally

Requires Node.js 20 or newer.

```powershell
Copy-Item .env.example .env
# Edit .env and add your Gemini API key
npm start
```

Open http://localhost:4173. The default provider is Ollama Cloud; add your `OLLAMA_API_KEY` to `.env`. You can also configure `GEMINI_API_KEY` or a Hugging Face `HF_TOKEN`, then choose the provider in the app. Get keys from [Ollama](https://ollama.com/settings/keys), [Google AI Studio](https://aistudio.google.com/apikey), or [Hugging Face](https://huggingface.co/settings/tokens). Keep `.env` private; it is ignored by Git.

## Intended workflow

1. Upload a screen recording.
2. Inspect sampled frames and detect meaningful UI changes.
3. Draft timestamped steps and narration from the recording without requiring a user-provided script.
4. Review and edit the script before speech generation.
5. Generate speech per step and place each clip on a timeline against its source-video range.
6. Preview and export the video with optional captions.

## Timing model

Every narration step keeps separate values for its source-video start/end and generated audio duration. If narration runs past the source range, the renderer may hold the last frame. If the source range runs past the narration, optional silence trimming may shorten unused footage. Word-level caption timing is stored separately from step timing.

## Product boundaries

This is an independent implementation of the publicly documented workflow. VideoMule's private prompts, model choices, and backend algorithms are unknown and are not copied. Cursor events may improve action detection and zoom behavior, but narration analysis must also work with an ordinary uploaded video.

## Reverse-engineering notes

See [`docs/video-workflow-findings.md`](docs/video-workflow-findings.md) for the evidence-based workflow notes and source links.

