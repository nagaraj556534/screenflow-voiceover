# Local quickstart

## Requirements

- Node.js 20+
- Gemini API key with access to the model configured in `.env`

## Start

```powershell
Copy-Item .env.example .env
```

Set `GEMINI_API_KEY` in `.env`, then run:

```powershell
npm start
```

Browse to http://localhost:4173, choose a screen recording, select the narration language, then select **Analyze video & draft script**. The browser samples no more than 12 frames from the local video; the server sends those still frames and their timestamps to Gemini. The original video file stays in the browser.

## Limits in this first slice

- No voice generation or rendered MP4 yet.
- The frame sampler uses evenly spaced timestamps. It does not detect scene cuts or read cursor-event files yet.
- Model-proposed step boundaries are estimates from the sampled evidence and should be reviewed before use.
- API keys belong in `.env`; never paste a key in the browser or commit the file.
