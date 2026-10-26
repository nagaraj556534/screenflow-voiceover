# VideoMule voiceover workflow findings

## Publicly evidenced flow

The documented workflow is recording or upload → video analysis and outline → timestamped script segments → review/edit → voice generation per step → editor timeline → export. Source footage ranges and generated speech durations are distinct. The user can edit script and regenerate narration; later script changes can regenerate the affected step. If speech outlasts the source range, the editor can hold the final frame. If footage outlasts speech, optional silence trimming shortens unused footage. Caption word timings are tracked separately.

The temporary voice preview is described as a local/computer voice; the final selected AI voice is generated later. Cursor-event JSON is used for cursor tracking and Auto Zoom; public documentation does not show it as required for narration.

## Unknowns

VideoMule does not publicly disclose the exact analysis model, frame sampling strategy, prompts, voice provider mapping, or synchronization algorithm. Its roadmap mentions bring-your-own Gemini video analysis as planned; that is not evidence that Gemini is the current production model.

## Sources

- [Video upload and script generation](https://videomule.ai/docs/video-upload-and-script-generation)
- [Reviewing and editing your script](https://videomule.ai/docs/reviewing-and-editing-your-script)
- [Generating your video](https://videomule.ai/docs/generating-your-video)
- [AI video editor](https://videomule.ai/docs/ai-video-editor)
- [Script versions and review](https://videomule.ai/docs/script-versions-and-review)
- [Chrome extension screen recorder](https://videomule.ai/docs/chrome-extension-screen-recorder)
- [Zoom and cursor tracking](https://videomule.ai/docs/zoom-and-cursor-tracking)
- [Captions](https://videomule.ai/docs/captions)
- [AI voiceover generator](https://videomule.ai/tools/ai-voiceover-generator)
