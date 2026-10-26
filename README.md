# ScreenFlow Voiceover

Turn a screen recording into an editable, step-by-step tutorial with narration aligned to the footage.

## Current MVP

- Upload a local video and preview it in the browser.
- Compare nearby frames locally, send up to 32 evidence frames with extra coverage around cursor/UI changes, and anchor page states and actions to their visible evidence timestamps.
- Send only those still frames to Ollama Cloud, Gemini, or Hugging Face Inference for a timestamped script draft.
- Edit narration and source-video start/end times, add or remove steps, and download the script as JSON. Interaction timestamps use the closest selected evidence frame, with extra guidance to separate clicks from delayed page loads and omit filler narration.
- Generate a separate ElevenLabs MP3 for each narration step, preview each clip, and download one WAV timeline. Action instructions are scheduled to finish at their action timestamp; screen-state narration stays within its visible interval.

AI credentials stay on the local Node server; the browser never receives a key. Ollama Cloud uses Gemma 4 31B for image understanding by default. ElevenLabs speech is generated only after clicking the voiceover button, and its output is aligned to the edited source-video start times. The synced WAV is an audio track that can be placed beside the original video in an editor; final video rendering is not implemented yet.

## Run locally

Requires Node.js 20 or newer.

```powershell
Copy-Item .env.example .env
# Edit .env and add the API key(s) for the providers you use
npm start
```

Open http://localhost:4173. The default analysis provider is Ollama Cloud; add your `OLLAMA_API_KEY` to `.env`. You can also configure `GEMINI_API_KEY` or a Hugging Face `HF_TOKEN`, then choose the provider in the app. To generate voiceover, add `ELEVENLABS_API_KEY` to `.env`; `ELEVENLABS_MODEL` defaults to `eleven_flash_v2_5`. Get keys from [Ollama](https://ollama.com/settings/keys), [Google AI Studio](https://aistudio.google.com/apikey), [Hugging Face](https://huggingface.co/settings/tokens), or [ElevenLabs](https://elevenlabs.io/app/developers). Keep `.env` private; it is ignored by Git.

## Intended workflow

1. Upload a screen recording.
2. Inspect sampled frames and detect meaningful UI changes.
3. Draft timestamped steps and narration from the recording without requiring a user-provided script.
4. Review and edit the script before speech generation.
5. Generate speech per step and place each clip at its edited source-video start time in the synced WAV export.
6. Place the WAV beside the source video in an editor; final video rendering with optional captions is planned for a later milestone.

## Timing model

Every narration step keeps separate values for its source-video start/end and generated audio duration. If narration runs past the source range, the renderer may hold the last frame. If the source range runs past the narration, optional silence trimming may shorten unused footage. Word-level caption timing is stored separately from step timing.

## Product boundaries

This is an independent implementation of the publicly documented workflow. VideoMule's private prompts, model choices, and backend algorithms are unknown and are not copied. Cursor events may improve action detection and zoom behavior, but narration analysis must also work with an ordinary uploaded video.

## Reverse-engineering notes

See [`docs/video-workflow-findings.md`](docs/video-workflow-findings.md) for the evidence-based workflow notes and source links.

