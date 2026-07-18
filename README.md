# Fretly

Fretly is a laptop-only song practice app. It accepts either a YouTube URL or
an audio/video file, analyzes the audio locally, and builds a guitar-ready
lyrics and chord sheet.

## Requirements

- macOS with Node.js 22 or newer
- `ffmpeg`
- `yt-dlp`

Both media tools are already available on the laptop where this project was
created.

## Run

```bash
npm install
npm run dev
```

Open the local URL printed by the web process. `npm run dev` starts both the
Fretly web interface and its private analysis server.

The first analysis downloads the Whisper Small English speech model to the
local model cache. Later runs reuse that copy. For YouTube videos with captions,
Fretly prefers those timed captions and falls back to local transcription when
captions are unavailable.

## How data is handled

- YouTube media and uploaded files are processed in a temporary folder and
  deleted after analysis.
- The speech model, transcription, tempo estimation, and chord detection run on
  this laptop.
- The song archive remains in browser local storage.
- This project has no cloud deployment configuration.

Only analyze media you have permission to use.

## Checks

```bash
npm test
```
