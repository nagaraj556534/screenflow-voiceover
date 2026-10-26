# ScreenFlow Voiceover

Turn a screen recording into an editable, step-by-step tutorial with narration aligned to the footage.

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

## First milestone

Build a local-first vertical slice: upload → sampled-frame analysis → editable timestamped script → per-step speech generation → synchronized preview/export.

Provider adapters should remain replaceable. Credentials belong in local environment configuration and must never be committed. Recordings and generated media should be ignored by Git.

## Reverse-engineering notes

See [`docs/video-workflow-findings.md`](docs/video-workflow-findings.md) for the evidence-based workflow notes and source links.
