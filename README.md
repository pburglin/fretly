# Fretly

Fretly turns a YouTube song or a local audio/video file into a practical,
editable playing guide for guitar or bass guitar. Media analysis happens on the
user's laptop, while processed songs and preferences stay in browser local
storage.

> [!IMPORTANT]
> Fretly uses AI-assisted transcription and music analysis. Lyrics, chords, and
> chord positions can be incorrect. Every generated song can be edited and
> corrected inside the app.

![Fretly landing page with source, instrument, and skill selection](docs/screenshots/landing-chrome-v2.jpg)

## Highlights

- Separate YouTube URL and local-file workflows
- Guitar and four-string bass arrangements
- Beginner, Intermediate, and Expert complexity levels
- Locally generated lyrics with word-level timing
- Skill-aware chord detection and false-chord filtering
- Inline, stacked, and compact chord-only views
- Graphical guitar chord shapes and bass fretboard note maps
- Chord transposition with the original key retained for reference
- Beginner capo recommendations with simpler chord shapes
- Configurable hands-free auto-scroll
- Editable lyrics, sections, chord names, and chord positions
- Printable full-song and progression-only layouts
- Per-browser archive backed by `localStorage`
- Reanalysis of archived YouTube songs using the latest analysis logic

## Screenshots

### Guitar arrangement — Take Me Home, Country Roads

![Country Roads guitar arrangement with chord diagrams and synchronized lyrics](docs/screenshots/guitar-country-roads-chrome-v2.jpg)

### Bass arrangement — Treasure

![Treasure bass arrangement with playing plan and four-string note maps](docs/screenshots/bass-treasure.jpg)

## Architecture

Fretly runs as two local processes:

1. The web interface on `http://localhost:3000`
2. The private analysis API on `http://127.0.0.1:8788`

```mermaid
flowchart LR
    U["Browser UI<br/>React + Next.js"] -->|"multipart POST /api/analyze"| API["Local Node analysis API"]
    U <--> LS["Browser localStorage<br/>songs + preferences"]

    YT["YouTube URL"] --> YTDLP["yt-dlp<br/>metadata, captions, audio"]
    FILE["Local audio/video"] --> TMP["Temporary media file"]
    YTDLP --> TMP
    YTDLP --> CAPTIONS["Timed captions<br/>when available"]

    TMP --> FFMPEG["FFmpeg decoding<br/>mono + accompaniment"]
    TMP --> ASR["Whisper Turbo CLI<br/>word timestamps"]
    ASR -. "fallback" .-> HF["Transformers.js<br/>Whisper Small q8"]
    CAPTIONS --> CONSENSUS["Low-confidence<br/>caption consensus"]
    ASR --> CONSENSUS
    CONSENSUS --> ALIGN["Lyric cleanup and<br/>word-level alignment"]
    HF --> ALIGN

    FFMPEG --> MUSIC["Tempo, chroma, key,<br/>and chord analysis"]
    MUSIC --> ARRANGE["Skill-aware smoothing<br/>and arrangement"]
    ALIGN --> ARRANGE
    ARRANGE --> GUITAR["Guitar chord sheet,<br/>shapes, capo advice"]
    ARRANGE --> BASS["Bass roots, chord tones,<br/>fret maps, groove plan"]
    GUITAR --> API
    BASS --> API
    API --> U
```

### Analysis pipeline

1. **Source preparation**
   - YouTube mode uses `yt-dlp` to read metadata, obtain English captions when
     available, and extract the best available audio.
   - Local-file mode accepts common audio and video formats up to 300 MB.
   - Media is written to an operating-system temporary directory and removed
     after the request completes.
2. **Audio decoding**
   - `ffmpeg` converts the source to 16 kHz floating-point PCM.
   - A stereo center-cancelled signal is used when possible to reduce lead-vocal
     interference during chord analysis.
3. **Lyrics**
   - The local Whisper Turbo CLI is the primary transcription path and
     generates word timestamps.
   - When timed YouTube captions are available, they are aligned locally with
     Whisper and only replace low-confidence words supported by surrounding
     matches. Captions remain the fallback if the CLI is unavailable.
   - If the CLI is unavailable, the app falls back to the quantized
     `onnx-community/whisper-small.en` model through Transformers.js.
   - Cleanup removes non-vocal cues, music symbols, weak fade-out
     hallucinations, low-confidence repeated phrases, and known contextual
     speech-recognition errors.
4. **Harmony**
   - Tempo is estimated from the onset-energy autocorrelation.
   - Goertzel-based chroma features and major/minor key profiles score chord
     candidates.
   - A transition-aware path search, key-aware vocabulary constraints, and
     confidence-aware pop-loop completion remove brief false changes, restore
     weak or missing steps such as Bm–G–D–A, and preserve cadences.
   - Chord events use a bounded, chord-rate-aware window phase and absolute
     word timestamps, so alignment cannot drift as a song progresses. Changes
     during a vocal rest remain visible at the end of the preceding lyric row.
   - The compact Chord View recognizes strongly repeated four-chord loops and
     displays complete playable bars even when caption rows wrap mid-cycle.
5. **Arrangement**
   - Guitar complexity controls chord quality and voicing presentation.
   - Bass arrangements convert the harmonic timeline into roots, fifths,
     octaves, chord tones, fret positions, rhythmic counts, and technique
     guidance appropriate to the selected level.

## Tech stack

| Area | Technology |
| --- | --- |
| UI | React 19, Next.js 16 App Router, TypeScript |
| Local web runtime | Vinext, Vite, Cloudflare-compatible worker output |
| Analysis API | Node.js HTTP server, Web `FormData` |
| Media retrieval | `yt-dlp` |
| Audio decoding | `ffmpeg` |
| Primary transcription | OpenAI Whisper Turbo CLI, CPU inference |
| Transcription fallback | Transformers.js, ONNX Whisper Small English q8 |
| Music analysis | Custom JavaScript tempo, chroma, key, chord, and alignment pipeline |
| Persistence | Browser `localStorage` |
| Styling | Hand-written responsive CSS with print layouts |
| Tests | Node.js test runner plus server-render/build regressions |

No database, cloud storage, user account, or hosted analysis service is
required.

## Requirements

- macOS or Linux
- Node.js `22.13.0` or newer
- npm
- `ffmpeg`
- `yt-dlp`
- Recommended: the `whisper` CLI from the `openai-whisper` Python package

The Whisper CLI provides the highest-quality local transcription path. Fretly
still runs without it by using its Transformers.js fallback, although the first
fallback analysis must download the ONNX model.

### Install system tools on macOS

Using [Homebrew](https://brew.sh/):

```bash
brew install node ffmpeg yt-dlp pipx
pipx ensurepath
pipx install openai-whisper
```

Open a new terminal after `pipx ensurepath`, then verify:

```bash
node --version
ffmpeg -version
yt-dlp --version
whisper --help
```

On Linux, install Node.js 22+, `ffmpeg`, `yt-dlp`, Python, and `pipx` using the
package manager appropriate for the distribution, then run
`pipx install openai-whisper`.

## Installation

```bash
git clone git@github.com:pburglin/fretly.git
cd fretly
npm ci
```

Start both local services:

```bash
npm run dev
```

Then open:

```text
http://localhost:3000
```

The first transcription may take several minutes and may download a model to
the local machine. Later runs reuse the cached model.

### Run services separately

This is useful when diagnosing one side of the app:

```bash
npm run dev:web
npm run dev:api
```

The web interface uses port `3000`. The analysis API uses port `8788` by
default; set `FRETLY_API_PORT` before starting `dev:api` to change the API port.
If the port changes, update `LOCAL_API_URL` in `app/page.tsx` as well.

## Usage

1. Open the landing page.
2. Select exactly one source:
   - **YouTube URL** to let the local server retrieve the video's audio, or
   - **Local file** to analyze an audio/video file already on the laptop.
3. Choose **Guitar** or **Bass guitar**. Guitar is selected by default.
4. Choose a playing level:
   - **Beginner** — open/basic guitar chords or root-note bass lines
   - **Intermediate** — richer guitar harmony or root–fifth–octave bass parts
   - **Expert** — extended harmony or chord-tone/approach-note bass lines
5. Select **Analyze** and wait for the local pipeline to finish.
6. Use the generated song page to:
   - play the associated YouTube video,
   - switch between inline, stacked, and progression-only views,
   - hover or focus a cue for its graphical shape/note map,
   - transpose the arrangement,
   - request beginner capo advice for guitar,
   - configure and start auto-scroll,
   - print the current view, or
   - enter **Edit** mode to correct the result.
7. Open the song later from the archive. YouTube songs can be reanalyzed in
   place while retaining their archive identity.

### Browser archive

The archive and these preferences are stored only in the current browser
profile:

- Processed songs and manual corrections
- Selected transpose and capo overrides
- Inline/stacked/chord-only view preference
- Auto-scroll speed

Clearing site data for `localhost` removes the archive. There is currently no
cloud sync or export/import function.

## Project structure

```text
app/
  page.tsx              Main UI, archive, editing, practice, and print flows
  globals.css           Responsive application and print styling
  music.ts              Transposition and auto-scroll helpers
  capo.ts               Capo recommendation scoring
  bass.ts               Four-string bass fretboard positions
  chord-view.ts         Compact progression construction
  editor.ts             Editable chord-marker parsing and serialization
server/
  index.mjs             Local HTTP API and source preparation
  analyze.mjs           Audio decoding and music-analysis pipeline
  transcription.mjs     Whisper word parsing and transcript repair
  captions.mjs          YouTube JSON3/VTT caption parsing
  quality.mjs           Reference-song quality metrics
  bass.mjs              Skill-aware bass instructions
scripts/
  local-dev.mjs         Starts the web and analysis processes together
  evaluate-song.mjs     Runs repeatable analysis experiments on local media
  benchmark-song-quality.mjs
                         Scores chord, lyric, and alignment quality
tests/
  rendered-html.test.mjs
  fixtures/song-quality-references.mjs
docs/screenshots/
  landing-chrome-v2.jpg
  guitar-country-roads-chrome-v2.jpg
  bass-treasure.jpg
```

## Validation

Build the production bundle and run the complete regression suite:

```bash
npm test
```

Other useful commands:

```bash
npm run build
npm run lint
```

The tests cover server-rendered intake UI, guitar and bass arrangements,
transposition, capo advice, editing, auto-scroll speeds, chord detection,
transcript cleanup, caption consensus, word-level alignment, and
reference-song progressions.

### Five-song quality benchmark

The quality loop uses the exact requested YouTube recordings for Country Roads,
Wake Me Up, Wonderwall, Shivers, and Perfect. Reference fixtures record the
corresponding Ultimate Guitar chord vocabularies, representative transitions,
lyric anchors, and lyric/chord alignment anchors. Capo arrangements are
transposed to their sounding key before comparison.

After placing locally evaluated JSON results in `.fretly-eval/quality-loop`,
run:

```bash
node scripts/benchmark-song-quality.mjs \
  .fretly-eval/quality-loop production --strict
```

The strict gate requires all five songs to meet the chord-vocabulary,
progression, transcription, and alignment thresholds. Evaluation media and
generated result files remain local and are excluded from Git.

## Privacy and media handling

- Processing stays on the laptop except for retrieving a user-selected YouTube
  video, its metadata/captions, and the initial download of model files.
- Uploaded and downloaded media is deleted from the temporary analysis
  directory after each request.
- Processed songs stay in browser local storage.
- Fretly does not include analytics, advertisements, accounts, or a cloud
  database.

Only analyze media you have permission to use. YouTube availability and
download behavior can vary by region, account requirements, and changes to the
YouTube service.

## Troubleshooting

### The page says the local analysis server is unavailable

Run `npm run dev`, not only `npm run dev:web`, and confirm that the terminal
prints both local addresses.

### `ffmpeg`, `yt-dlp`, or `whisper` is not installed

Install the missing tool using the commands in [Requirements](#requirements).
If only `whisper` is missing, Fretly should automatically use its
Transformers.js fallback.

### The first analysis is slow

Model initialization and CPU transcription are compute-intensive. The model is
cached after its first download, but full-song transcription can still take
several minutes depending on the laptop.

### YouTube asks for authentication

Try another public video or use the Local file workflow. Some videos cannot be
retrieved by `yt-dlp` without a signed-in browser session or cookies; Fretly
does not read browser cookies.

### AI results are imperfect

Use **Edit** to correct lyrics, add/remove chord markers, move words between
lines or sections, and rename sections. Corrections are saved in the browser
archive.
