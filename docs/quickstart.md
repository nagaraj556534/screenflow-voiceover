# Local quickstart

## Requirements

- Node.js 20+
- An Ollama API key, a Gemini API key, or a Hugging Face inference token

## Start

```powershell
Copy-Item .env.example .env
```

The default is Ollama Cloud with `gemma4:31b` for frame understanding. Set `OLLAMA_API_KEY` in `.env`. Alternatively configure `GEMINI_API_KEY` or `HF_TOKEN` and select that provider in the app. Never paste keys into the browser or commit `.env`.

Run:

```powershell
npm start
```

Browse to http://localhost:4173, choose a screen recording, select an AI provider and narration language, then select **Analyze video & draft script**. The browser samples no more than 12 frames from the local video; the server sends those still frames and their timestamps to the selected provider. The original video file stays in the browser.

## Limits in this first slice

- No voice generation or rendered MP4 yet.
- The frame sampler uses evenly spaced timestamps. It does not detect scene cuts or read cursor-event files yet.
- Model-proposed step boundaries are estimates from the sampled evidence and should be reviewed before use.
- For the listed Ollama models, only `gemma4:31b` accepts images in this step. The other listed models are text-only and cannot inspect the sampled frames directly.
- API keys belong in `.env`; never paste a key in the browser or commit the file.

