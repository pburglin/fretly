import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  alignRepeatedMinorProgression,
  buildSections,
  cleanTranscript,
  completeRepeatedMinorProgression,
  constrainMinorPopVocabulary,
  detectChordTimeline,
  refineRepeatedProgression,
  refineRelativeKey,
  snapChordPositions,
  stabilizeChordTimeline,
} from "../server/analyze.mjs";
import {
  evaluateSongQuality,
  keysEquivalent,
  scoreChordAlignment,
  scoreChordVocabulary,
  scoreTranscriptAnchors,
} from "../server/quality.mjs";
import { parseJson3Captions } from "../server/captions.mjs";
import {
  groupWordTimestampChunks,
  mergeCaptionConsensus,
  parseWhisperResult,
  removeDashPrefixedDialogue,
  repairTranscriptPhrases,
} from "../server/transcription.mjs";
import { buildBassGuide } from "../server/bass.mjs";
import { BASS_SKILL_COPY, buildBassPattern } from "../app/bass.ts";
import {
  AUTO_SCROLL_PIXELS_PER_SECOND,
  getAutoScrollTarget,
  transposeChord,
  transposeKey,
  transposeLabel,
} from "../app/music.ts";
import {
  parseLyricLine,
  parseSection,
  serializeLyricLine,
  serializeSection,
} from "../app/editor.ts";
import {
  buildChordRows,
  detectRepeatedChordCycle,
} from "../app/chord-view.ts";
import { adviseCapo } from "../app/capo.ts";
import { SONG_QUALITY_REFERENCES } from "./fixtures/song-quality-references.mjs";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", {
      headers: { accept: "text/html", host: "localhost" },
    }),
    {
      ASSETS: {
        fetch: async () => new Response("Not found", { status: 404 }),
      },
    },
    {
      waitUntil() {},
      passThroughOnException() {},
    },
  );
}

test("server-renders the complete Fretly intake experience", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<title>Fretly — Songs into guitar sessions<\/title>/i);
  assert.match(html, /Turn any song into/);
  assert.match(html, /Choose one song source/);
  assert.match(html, /YouTube URL/);
  assert.match(html, /Local file/);
  assert.match(html, /Beginner/);
  assert.match(html, /Intermediate/);
  assert.match(html, /Expert/);
  assert.match(html, /Choose your instrument/);
  assert.match(html, /Bass guitar/);
  assert.match(html, /Root notes, fret positions/);
  assert.match(html, /Song archive/);
  assert.match(html, /Everything runs on this laptop/);
  assert.match(html, /AI-assisted results may need correction/);
  assert.match(html, /AI can[\s\S]*incorrect chords/);
  assert.match(html, /use[\s\S]*Edit[\s\S]*correct the lyrics/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape/);
});

test("ships mutually exclusive sources and a server-side local analysis pipeline", async () => {
  const [page, analyzer, server, layout, styles, packageJson, viteConfig] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../server/analyze.mjs", import.meta.url), "utf8"),
    readFile(new URL("../server/index.mjs", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../vite.config.ts", import.meta.url), "utf8"),
  ]);

  assert.match(page, /accept="audio\/\*,video\/\*"/);
  assert.match(page, /type InputMode = "youtube" \| "file"/);
  assert.match(page, /inputMode === "youtube"/);
  assert.match(page, /form\.set\("mode", inputMode\)/);
  assert.match(page, /useState<Instrument>\("guitar"\)/);
  assert.match(page, /form\.set\("instrument", instrument\)/);
  assert.match(page, /form\.set\("instrument", archivedSong\.instrument/);
  assert.match(page, /BassPatternCard/);
  assert.match(page, /Bass playing plan/);
  assert.match(page, /selectedSong\.instrument === "guitar"/);
  assert.match(page, /fetch\(`\$\{LOCAL_API_URL\}\/api\/analyze`/);
  assert.doesNotMatch(page, /decodeAudioData|analysis\.worker/);
  assert.match(page, /window\.localStorage\.getItem\(STORAGE_KEY\)/);
  assert.match(page, /window\.localStorage\.setItem\(STORAGE_KEY/);
  assert.match(page, /DISPLAY_MODE_KEY/);
  assert.match(page, /savedDisplayMode === "chords"/);
  assert.match(page, /window\.localStorage\.setItem\(DISPLAY_MODE_KEY, displayMode\)/);
  assert.match(page, /youtube\.com\/embed/);
  assert.match(page, /i\.ytimg\.com\/vi/);
  assert.match(page, /ChordDiagram/);
  assert.match(page, /E: \{ frets: \["0", "2", "2", "1", "0", "0"\]/);
  assert.match(page, /Esus4: \{ frets: \["0", "2", "2", "2", "0", "0"\]/);
  assert.match(page, /"F#m7": \{ frets: \["2", "4", "2", "2", "2", "2"\]/);
  assert.match(page, /displayMode === "inline"/);
  assert.match(page, /displayMode === "stacked"/);
  assert.match(page, /transposeSteps\?: number/);
  assert.match(page, /setSongTranspose/);
  assert.match(page, /requestAnimationFrame/);
  assert.match(page, /aria-label="Auto-scroll speed"/);
  assert.match(page, /className="chord-tooltip"/);
  assert.match(page, /window\.print\(\)/);
  assert.match(page, /className="edit-sheet-button"/);
  assert.match(page, /serializeSection\(section\.lines\)/);
  assert.match(page, /lines: parseSection\(section\.text\)/);
  assert.match(page, /Save changes/);
  assert.match(page, /setSongs\(\(current\) =>/);
  assert.match(page, /capoFret\?: number/);
  assert.match(page, /adviseCapo/);
  assert.match(page, /window\.alert/);
  assert.match(page, /const chordShapeSteps = transposeSteps - capoFret/);
  assert.match(page, /Capo advisor/);
  assert.match(page, /↻ Reanalyze song/);
  assert.match(page, /const reanalyzeSong = async/);
  assert.match(page, /song\.id === archivedSong\.id \? refreshedSong : song/);
  assert.match(page, /Song updated with the latest transcription and chord analysis/);
  assert.match(page, /aria-label="AI analysis notice"/);
  assert.match(page, /Get a capo recommendation/);
  assert.match(page, /className="chord-only-view"/);
  assert.match(page, /Print chord view/);
  assert.match(page, /buildChordRows\(section\.lines, repeatedCycle\)/);
  assert.match(styles, /@media print/);
  assert.match(styles, /\.sheet-editor/);
  assert.match(styles, /\.chord-view-selected \.song-hero/);
  assert.match(styles, /\.chord-parts-grid/);
  assert.match(styles, /\.capo-advice-note/);
  assert.match(styles, /\.reanalyze-song/);
  assert.match(styles, /\.ai-notice/);
  assert.match(styles, /\.capo-toggle \{[\s\S]*flex: 0 0 auto/);
  assert.match(styles, /\.chord-reference:hover \.chord-tooltip/);
  assert.match(styles, /\.fretboard \{ display: block/);
  assert.match(styles, /\.chord-tooltip \{[\s\S]*background: #fffef9/);
  assert.match(styles, /repeat\(auto-fill, minmax\(min\(124px, 100%\), 1fr\)\)/);
  assert.match(styles, /\.chord-row \{[^}]*font-size: 15px/);
  assert.match(
    styles,
    /\.stacked-chord-position \.chord-reference \{[^}]*font-size: 12px/,
  );
  assert.match(packageJson, /"dev:api": "node --watch server\/index\.mjs"/);
  assert.match(analyzer, /automatic-speech-recognition/);
  assert.match(analyzer, /onnx-community\/whisper-small\.en/);
  assert.match(analyzer, /"--model",\s*"turbo"/);
  assert.match(analyzer, /"--word_timestamps",\s*"True"/);
  assert.match(analyzer, /"--condition_on_previous_text",\s*"False"/);
  assert.match(analyzer, /dtype: "q8"/);
  assert.match(analyzer, /CHORD_QUALITIES/);
  assert.match(analyzer, /transitionPenalty/);
  assert.match(analyzer, /keyCompatibility/);
  assert.match(analyzer, /num_beams: 3/);
  assert.match(analyzer, /estimateTempo/);
  assert.match(analyzer, /detectChordTimeline/);
  assert.match(analyzer, /pan=mono\|c0=FL-FR/);
  assert.match(analyzer, /stabilizeChordTimeline/);
  assert.match(analyzer, /NON_VOCAL_CUE/);
  assert.match(analyzer, /skill === "Beginner"/);
  assert.match(analyzer, /Intermediate: \[/);
  assert.match(analyzer, /suffix: "7"/);
  assert.match(analyzer, /"ffmpeg"/);
  assert.match(server, /"yt-dlp"/);
  assert.match(server, /bestaudio\[ext=m4a\]\/bestaudio/);
  assert.match(server, /prepareYouTubeSource/);
  assert.match(server, /prepareUploadedSource/);
  assert.match(server, /getYouTubeCaptions/);
  assert.match(server, /VALID_INSTRUMENTS/);
  assert.match(server, /instrument,/);
  assert.match(server, /parseJson3Captions/);
  assert.match(packageJson, /@huggingface\/transformers/);
  assert.match(packageJson, /scripts\/local-dev\.mjs/);
  assert.match(packageJson, /server\/index\.mjs/);
  assert.doesNotMatch(viteConfig, /sites-vite-plugin|hosting\.json/);
  assert.match(layout, /openGraph:/);
  assert.match(layout, /twitter:/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
  await assert.rejects(
    readFile(new URL("../.openai/hosting.json", import.meta.url), "utf8"),
    { code: "ENOENT" },
  );
});

test("bass analysis changes its playing instructions with skill level", () => {
  const beginner = buildBassGuide(
    ["A", "F#m", "E7", "D"],
    "Beginner",
    82,
    "A major",
  );
  const intermediate = buildBassGuide(
    ["A", "F#m", "E7", "D"],
    "Intermediate",
    82,
    "A major",
  );
  const expert = buildBassGuide(
    ["Am7"],
    "Expert",
    110,
    "A minor",
  );

  assert.equal(beginner.title, "Root-note foundation");
  assert.deepEqual(beginner.chordPlans[0].notes, ["A"]);
  assert.equal(intermediate.title, "Root–fifth groove");
  assert.deepEqual(intermediate.chordPlans[0].notes, ["A", "E", "A", "E"]);
  assert.equal(expert.title, "Chord-tone bass line");
  assert.deepEqual(expert.chordPlans[0].notes, ["A", "C", "E", "G", "A"]);
  assert.match(beginner.instruction, /root note at every chord marker/i);
  assert.match(expert.instruction, /root, third, fifth, and seventh/i);
});

test("bass note maps use practical four-string positions", () => {
  const beginnerA = buildBassPattern("A", "Beginner");
  assert.deepEqual(beginnerA.points, [
    { note: "A", string: "A", fret: 0, role: "Root" },
  ]);

  const intermediateC = buildBassPattern("C", "Intermediate");
  assert.deepEqual(
    intermediateC.points.map(({ note, string, fret, role }) => ({
      note,
      string,
      fret,
      role,
    })),
    [
      { note: "C", string: "A", fret: 3, role: "Root" },
      { note: "G", string: "G", fret: 0, role: "Fifth" },
      { note: "C", string: "G", fret: 5, role: "Octave" },
    ],
  );
  assert.equal(BASS_SKILL_COPY.Expert, "Chord tones & approaches");
});

test("capo advisor chooses familiar shapes while preserving the sounding chords", () => {
  const countryRoads = [
    "A", "F#m", "E", "D", "A",
    "A", "F#m", "E", "D", "A",
    "G",
  ];
  const advice = adviseCapo(countryRoads);
  assert.equal(advice.recommended, true);
  assert.equal(advice.capoFret, 2);
  assert.equal(advice.barreCountAfter, 0);
  assert.deepEqual(advice.shapes.slice(0, 5), ["G", "Em", "D", "C", "G"]);
  assert.deepEqual(
    advice.shapes.map((shape) => transposeChord(shape, advice.capoFret)),
    countryRoads,
  );
});

test("capo advisor leaves an already simple open-chord song untouched", () => {
  const advice = adviseCapo(["C", "G", "Am", "Em", "D", "C", "G"]);
  assert.equal(advice.recommended, false);
  assert.equal(advice.capoFret, 0);
  assert.deepEqual(advice.shapes, ["C", "G", "Am", "Em", "D", "C", "G"]);
});

test("chord view produces compact progression rows without adjacent duplicates", () => {
  assert.deepEqual(
    buildChordRows([
      {
        chords: [
          { chord: "A", at: 0 },
          { chord: "A", at: 4 },
          { chord: "F#m", at: 8 },
          { chord: "E", at: 12 },
          { chord: "D", at: 16 },
          { chord: "A", at: 20 },
        ],
      },
      { chords: [] },
      {
        chords: [
          { chord: "A", at: 0 },
          { chord: "E", at: 8 },
          { chord: "D", at: 16 },
          { chord: "A", at: 24 },
        ],
      },
    ]),
    [
      ["A", "F#m", "E", "D", "A"],
      ["A", "E", "D", "A"],
    ],
  );
});

test("chord view restores a strongly repeated four-chord bar across cue wraps", () => {
  const rows = [
    ["Bm", "G", "D", "A"],
    ["Bm", "G", "D"],
    ["A", "Bm", "G", "D"],
    ["A", "Bm", "G"],
    ["D", "A", "Bm", "G"],
    ["D", "A"],
    ["Bm", "G", "D", "A"],
  ].map((chords) => ({
    chords: chords.map((chord, index) => ({ chord, at: index * 4 })),
  }));
  const cycle = detectRepeatedChordCycle(rows);
  assert.deepEqual(cycle, ["Bm", "G", "D", "A"]);
  assert.deepEqual(buildChordRows(rows.slice(0, 4), cycle), [
    ["Bm", "G", "D", "A"],
    ["Bm", "G", "D", "A"],
    ["Bm", "G", "D", "A"],
    ["Bm", "G", "D", "A"],
  ]);
});

test("editable chord markers preserve chord positions through lyric and section changes", () => {
  const line = {
    lyric: "Almost heaven",
    chords: [
      { chord: "C", at: 0 },
      { chord: "G", at: 7 },
    ],
  };
  assert.equal(serializeLyricLine(line), "[C]Almost [G]heaven");
  assert.deepEqual(parseLyricLine("[C]Almost [G]heaven"), line);

  const movedSections = [
    {
      label: "Part A",
      text: "[C]Almost heaven\nWest Virginia",
    },
    {
      label: "Part B",
      text: "Take me home\n[G]to the place I belong",
    },
  ].map((section) => ({
    label: section.label,
    lines: parseSection(section.text),
  }));

  assert.deepEqual(movedSections[1].lines[1], {
    lyric: "to the place I belong",
    chords: [{ chord: "G", at: 0 }],
  });
  assert.equal(
    serializeSection(movedSections[1].lines),
    "Take me home\n[G]to the place I belong",
  );
});

test("transposes simple, extended, and slash chords without changing their quality", () => {
  assert.equal(transposeChord("C", 2), "D");
  assert.equal(transposeChord("Am7", -2), "Gm7");
  assert.equal(transposeChord("D/F#", 2), "E/G#");
  assert.equal(transposeChord("Bbmaj9", 1), "Bmaj9");
  assert.equal(transposeKey("F# major", -1), "F major");
  assert.equal(transposeLabel(0), "Original");
  assert.equal(transposeLabel(3), "+3 semitones");
});

test("auto-scroll speeds remain distinct and accumulate sub-pixel movement", () => {
  assert.deepEqual(AUTO_SCROLL_PIXELS_PER_SECOND, [0, 18, 34, 56, 84, 120]);
  const positions = [1, 2, 3, 4, 5].map((speed) =>
    getAutoScrollTarget(100, 2500, speed, 1000),
  );
  assert.deepEqual(positions, [145, 185, 240, 310, 400]);
  assert.equal(getAutoScrollTarget(995, 1000, 5, 1000), 1000);
});

test("chord detection simplifies harmony for beginners without losing richer levels", () => {
  const sampleRate = 16_000;
  const duration = 4.5;
  const audio = new Float32Array(sampleRate * duration);
  const a7Frequencies = [
    110, 138.591, 164.814, 195.998,
    220, 277.183, 329.628, 391.995,
  ];
  for (let index = 0; index < audio.length; index += 1) {
    for (const frequency of a7Frequencies) {
      audio[index] +=
        Math.sin((2 * Math.PI * frequency * index) / sampleRate) /
        a7Frequencies.length;
    }
  }
  assert.equal(
    detectChordTimeline(audio, duration, "Beginner").timeline[0].chord,
    "A",
  );
  assert.equal(
    detectChordTimeline(audio, duration, "Intermediate").timeline[0].chord,
    "A7",
  );
});

test("chord detection follows a complete beginner progression instead of collapsing it", () => {
  const sampleRate = 16_000;
  const chordSeconds = 2;
  const progression = [
    ["A", [110, 138.591, 164.814, 220, 277.183, 329.628]],
    ["F#m", [92.499, 110, 138.591, 184.997, 220, 277.183]],
    ["E", [82.407, 103.826, 123.471, 164.814, 207.652, 246.942]],
    ["D", [73.416, 92.499, 110, 146.832, 184.997, 220]],
  ];
  const audio = new Float32Array(
    sampleRate * chordSeconds * progression.length,
  );
  progression.forEach(([, frequencies], chordIndex) => {
    for (let index = 0; index < sampleRate * chordSeconds; index += 1) {
      for (const frequency of frequencies) {
        audio[chordIndex * sampleRate * chordSeconds + index] +=
          Math.sin((2 * Math.PI * frequency * index) / sampleRate) /
          frequencies.length;
      }
    }
  });

  const detection = detectChordTimeline(
    audio,
    chordSeconds * progression.length,
    "Beginner",
  );
  const detected = detection.timeline.map(({ chord }) => chord);
  assert.deepEqual(detected, progression.map(([chord]) => chord));
  assert.ok(
    detection.timeline.every(
      (change) => change.alignmentTime > change.time,
    ),
  );
});

test("beginner smoothing removes brief false chords from a stable pop progression", () => {
  const stable = stabilizeChordTimeline(
    [
      { chord: "Bm", time: 0 },
      { chord: "Em", time: 3, confidence: 0.02 },
      { chord: "G", time: 3.75 },
      { chord: "D", time: 7.5 },
      { chord: "Am", time: 11.25, confidence: 0.02 },
      { chord: "A", time: 12 },
      { chord: "Bm", time: 15.75 },
    ],
    19.5,
    "Beginner",
  );
  assert.deepEqual(
    stable.map(({ chord }) => chord),
    ["Bm", "G", "D", "A", "Bm"],
  );
  assert.deepEqual(
    stabilizeChordTimeline(
      [
        { chord: "Bm", time: 0 },
        { chord: "Em", time: 3 },
        { chord: "G", time: 4.5 },
        { chord: "D", time: 8.25 },
      ],
      12,
      "Beginner",
      "B minor",
    ).map(({ chord }) => chord),
    ["Bm", "G", "D"],
  );
});

test("repeating minor pop progressions remove detours and recover skipped chords", () => {
  const noisy = [
    { chord: "Bm", time: 0, confidence: 0.08 },
    { chord: "A", time: 1.5, confidence: 0.01 },
    { chord: "G", time: 3, confidence: 0.06 },
    { chord: "A", time: 4.5, confidence: 0.01 },
    { chord: "D", time: 6, confidence: 0.06 },
    { chord: "A", time: 9, confidence: 0.05 },
    { chord: "Bm", time: 12, confidence: 0.08 },
    { chord: "G", time: 15, confidence: 0.06 },
    { chord: "D", time: 18, confidence: 0.06 },
    { chord: "A", time: 21, confidence: 0.05 },
    { chord: "Bm", time: 24, confidence: 0.08 },
    { chord: "G", time: 27, confidence: 0.06 },
    { chord: "D", time: 30, confidence: 0.06 },
    { chord: "A", time: 33, confidence: 0.05 },
    { chord: "Bm", time: 36, confidence: 0.08 },
    { chord: "G", time: 39, confidence: 0.06 },
    { chord: "D", time: 42, confidence: 0.06 },
    { chord: "A", time: 45, confidence: 0.05 },
  ];
  const denoised = refineRepeatedProgression(
    noisy,
    48,
    "Beginner",
    "B minor",
  );
  assert.deepEqual(
    denoised.slice(0, 4).map(({ chord }) => chord),
    ["Bm", "G", "D", "A"],
  );

  const missingFourth = [
    { chord: "Bm", time: 0 },
    { chord: "G", time: 1 },
    { chord: "D", time: 2 },
    { chord: "Bm", time: 4 },
    { chord: "G", time: 5 },
    { chord: "D", time: 6 },
    { chord: "Bm", time: 8 },
    { chord: "G", time: 9 },
    { chord: "D", time: 10 },
    { chord: "Bm", time: 12 },
    { chord: "G", time: 13 },
    { chord: "D", time: 14 },
  ];
  const completed = completeRepeatedMinorProgression(
    missingFourth,
    16,
    "Beginner",
    "B minor",
  );
  assert.deepEqual(
    completed.slice(0, 5).map(({ chord }) => chord),
    ["Bm", "G", "D", "A", "Bm"],
  );
  assert.equal(completed[3].inferred, true);

  const shortMissingStep = completeRepeatedMinorProgression(
    [
      { chord: "Bm", time: 0, confidence: 0.08 },
      { chord: "G", time: 1.125, confidence: 0.05 },
      { chord: "A", time: 2.25, confidence: 0.004 },
      { chord: "Bm", time: 3.375, confidence: 0.07 },
      { chord: "G", time: 4.5, confidence: 0.05 },
      { chord: "D", time: 5.625, confidence: 0.04 },
      { chord: "A", time: 6.75, confidence: 0.04 },
      { chord: "Bm", time: 7.875, confidence: 0.07 },
      { chord: "G", time: 9, confidence: 0.05 },
      { chord: "D", time: 10.125, confidence: 0.04 },
      { chord: "A", time: 11.25, confidence: 0.04 },
      { chord: "Bm", time: 12.375, confidence: 0.07 },
      { chord: "G", time: 13.5, confidence: 0.05 },
      { chord: "D", time: 14.625, confidence: 0.04 },
      { chord: "A", time: 15.75, confidence: 0.04 },
    ],
    17,
    "Beginner",
    "B minor",
  );
  assert.deepEqual(
    shortMissingStep.slice(0, 5).map(({ chord }) => chord),
    ["Bm", "G", "D", "A", "Bm"],
  );
  assert.equal(shortMissingStep[2].inferred, true);

  const noisyVocabularyLoop = Array.from({ length: 5 }, (_, cycleIndex) =>
    ["Bm", "D", "G", "A7"].map((chord, chordIndex) => ({
      chord,
      time: cycleIndex * 4 + chordIndex,
      confidence: 0.04,
    })),
  ).flat();
  assert.deepEqual(
    [...new Set(
      constrainMinorPopVocabulary(
        noisyVocabularyLoop,
        20,
        "Beginner",
        "B minor",
      ).map(({ chord }) => chord),
    )].sort(),
    ["A", "Bm", "D", "G"].sort(),
  );

  const alternateGuitarLoop = completeRepeatedMinorProgression(
    [
      { chord: "F#m", time: 0 },
      { chord: "A", time: 2 },
      { chord: "E", time: 4 },
      { chord: "F#m", time: 8 },
      { chord: "A", time: 10 },
      { chord: "E", time: 12 },
      { chord: "B7sus4", time: 14 },
      { chord: "F#m", time: 16 },
      { chord: "A", time: 18 },
      { chord: "E", time: 20 },
      { chord: "B7sus4", time: 22 },
      { chord: "F#m", time: 24 },
      { chord: "A", time: 26 },
      { chord: "E", time: 28 },
    ],
    32,
    "Beginner",
    "F# minor",
  );
  assert.deepEqual(
    alternateGuitarLoop.slice(0, 5).map(({ chord }) => chord),
    ["F#m", "A", "E", "B7sus4", "F#m"],
  );
  assert.equal(alternateGuitarLoop[3].inferred, true);

  const rareReturn = refineRepeatedProgression(
    [
      { chord: "F#m", time: 0 },
      { chord: "E", time: 4 },
      { chord: "G", time: 7, confidence: 0.06 },
      { chord: "E", time: 10 },
      { chord: "F#m", time: 14 },
      { chord: "D", time: 18 },
      { chord: "E", time: 22 },
    ],
    100,
    "Beginner",
    "F# minor",
  );
  assert.equal(rareReturn.some(({ chord }) => chord === "G"), false);
});

test("repeating pop progressions use a bounded rate-aware window phase", () => {
  const shiversTiming = [
    { chord: "Bm", time: 0 },
    { chord: "G", time: 3.375 },
    { chord: "D", time: 6.75 },
    { chord: "A", time: 10.125 },
    { chord: "Bm", time: 13.5 },
    { chord: "G", time: 16.875 },
    { chord: "D", time: 20.25 },
    { chord: "A", time: 23.625 },
    { chord: "Bm", time: 27 },
    { chord: "G", time: 30.375 },
    { chord: "D", time: 33.75 },
    { chord: "A", time: 37.125 },
  ];
  const wakeTiming = [
    { chord: "Bm", time: 0 },
    { chord: "G", time: 1 },
    { chord: "D", time: 2 },
    { chord: "A", time: 3 },
    { chord: "Bm", time: 4 },
    { chord: "G", time: 5 },
    { chord: "D", time: 6 },
    { chord: "A", time: 7 },
    { chord: "Bm", time: 8 },
    { chord: "G", time: 9 },
    { chord: "D", time: 10 },
    { chord: "A", time: 11 },
  ];
  const shivers = alignRepeatedMinorProgression(
    shiversTiming,
    40.5,
    "Beginner",
    "B minor",
  );
  const wake = alignRepeatedMinorProgression(
    wakeTiming,
    12,
    "Beginner",
    "B minor",
  );

  assert.equal(shivers[1].alignmentTime, shivers[1].time + 0.375);
  assert.equal(wake[1].alignmentTime, wake[1].time);
  assert.equal(shivers[1].alignmentOffset, 0.375);
  assert.equal(wake[1].alignmentOffset, 0);
  assert.equal(shivers[1].alignmentSource, "audio-window");
  assert.equal("alignmentLead" in shivers[1], false);
  assert.deepEqual(
    shivers.map(({ chord }) => chord),
    shiversTiming.map(({ chord }) => chord),
  );
});

test("fast pop loops use the harmonic grid to repair unstable lyric rows", () => {
  const phrases = [
    ["Feeling my way through the darkness", 0.1, 2.8, 0],
    ["Guided by a beating heart", 3, 6.5, 0],
    ["I can't tell where the journey will end", 8.1, 11.6, 0],
    ["But I know where to start", 11.9, 14.7, 0],
  ];
  const chunks = phrases.flatMap(([phrase, start, end, group]) => {
    const words = phrase.split(" ");
    return words.map((text, index) => ({
      text,
      timestamp: [
        start + ((end - start) * index) / words.length,
        start + ((end - start) * (index + 1)) / words.length,
      ],
      probability: 0.99,
      group,
    }));
  });
  const cycle = ["Bm", "G", "D", "A"];
  const timeline = Array.from({ length: 8 }, (_, cycleIndex) =>
    cycle.map((chord, chordIndex) => ({
      chord,
      time: cycleIndex * 4 + chordIndex,
      alignmentTime: cycleIndex * 4 + chordIndex,
      confidence: 0.05,
    })),
  ).flat();

  const lines = buildSections(
    chunks.map(({ text }) => text).join(" "),
    chunks,
    timeline,
    "B minor",
  ).flatMap((section) => section.lines);

  assert.deepEqual(
    lines.slice(0, 4).map(({ lyric }) => lyric),
    phrases.map(([phrase]) => phrase),
  );
  assert.ok(
    lines.slice(0, 4).every(
      ({ chords }) => chords.map(({ chord }) => chord).join(",") ===
        "Bm,G,D,A",
    ),
  );
  assert.equal(lines[0].chords.at(-1).at, lines[0].lyric.length);
  assert.equal(
    lines[1].chords.find(({ chord }) => chord === "D").at,
    lines[1].lyric.indexOf("heart"),
  );
  assert.equal(lines[1].chords.at(-1).at, lines[1].lyric.length);

  const relativeMajorLines = buildSections(
    chunks.map(({ text }) => text).join(" "),
    chunks,
    timeline,
    "D major",
  ).flatMap((section) => section.lines);
  assert.ok(
    relativeMajorLines.slice(0, 4).every(
      ({ chords }) => chords.map(({ chord }) => chord).join(",") ===
        "Bm,G,D,A",
    ),
  );
});

test("relative-key refinement resolves major and minor tonal centers", () => {
  assert.equal(
    refineRelativeKey(
      "F minor",
      [
        { chord: "G#", time: 0 },
        { chord: "Fm", time: 4 },
        { chord: "G#", time: 7 },
        { chord: "Fm", time: 11 },
        { chord: "G#", time: 14 },
        { chord: "C#", time: 19 },
        { chord: "D#", time: 22 },
      ],
      25,
    ),
    "G# major",
  );
  assert.equal(
    refineRelativeKey(
      "B minor",
      [
        { chord: "Bm", time: 0 },
        { chord: "G", time: 6 },
        { chord: "D", time: 9 },
        { chord: "A", time: 12 },
        { chord: "Bm", time: 15 },
      ],
      21,
    ),
    "B minor",
  );
});

test("capo-normalized quality references preserve the sounding chords", () => {
  for (const reference of SONG_QUALITY_REFERENCES) {
    assert.deepEqual(
      reference.writtenChords.map((chord) =>
        transposeChord(chord, reference.capoFret)
      ),
      reference.soundingChords,
      reference.id,
    );
  }
  assert.equal(adviseCapo(["G#", "Fm", "C#", "D#"]).capoFret, 1);
  assert.equal(
    adviseCapo(["F#m", "A", "E", "B7sus4", "D"]).capoFret,
    2,
  );
  assert.equal(keysEquivalent("B minor", "D major"), true);
  assert.equal(keysEquivalent("F# minor", "A major"), true);
  assert.equal(keysEquivalent("F minor", "A major"), false);
});

test("multi-song quality scoring reports chord and lyric misses", () => {
  assert.deepEqual(
    scoreChordVocabulary(["Bm", "G", "D", "A"], ["Bm", "G", "D", "Em"]),
    {
      matched: 3,
      recall: 0.75,
      precision: 0.75,
      missing: ["A"],
      extra: ["Em"],
    },
  );
  assert.deepEqual(
    scoreTranscriptAnchors("So wake me up while finding myself", [
      "wake me up",
      "finding myself",
      "beating heart",
    ]),
    {
      matched: 2,
      recall: 2 / 3,
      missing: ["beating heart"],
    },
  );
  const shivers = SONG_QUALITY_REFERENCES.find(
    (reference) => reference.id === "shivers",
  );
  const analysis = {
    key: "B minor",
    transcript:
      "arrow to the heart strawberries give me the shivers sunlight cracks",
    sections: [
      {
        label: "Verse",
        lines: [
          {
            lyric: "I took an arrow to the heart",
            chords: [{ chord: "Bm", at: 23 }],
          },
          {
            lyric: "I never kissed a mouth that tastes like yours",
            chords: [{ chord: "G", at: 28 }],
          },
          {
            lyric: "Strawberries and something more I want it all",
            chords: [
              { chord: "D", at: 17 },
              { chord: "A", at: 42 },
            ],
          },
        ],
      },
    ],
    debug: {
      chordTimeline: [
        { chord: "Bm", time: 0 },
        { chord: "G", time: 1 },
        { chord: "D", time: 2 },
        { chord: "A", time: 3 },
      ],
    },
  };
  assert.equal(evaluateSongQuality(shivers, analysis).passed, true);
});

test("quality scoring checks the chord active at each lyric phrase", () => {
  assert.deepEqual(
    scoreChordAlignment(
      [
        {
          lines: [
            {
              lyric: "Today is gonna be the day",
              chords: [
                { chord: "F#m", at: 0 },
                { chord: "A", at: 15 },
              ],
            },
            {
              lyric: "That they're gonna throw it back",
              chords: [{ chord: "E", at: 0 }],
            },
          ],
        },
      ],
      [
        { phrase: "Today is gonna", chord: "F#m" },
        { phrase: "be the day", chord: "A" },
        { phrase: "That they're", chord: "E" },
        { phrase: "missing phrase", chord: "B7sus4" },
      ],
    ),
    {
      matched: 3,
      recall: 0.75,
      missing: [{ phrase: "missing phrase", chord: "B7sus4" }],
      misplaced: [],
    },
  );

  assert.deepEqual(
    scoreChordAlignment(
      [
        {
          lines: [
            {
              lyric: "I took an arrow to the heart",
              chords: [{ chord: "Bm", at: 23 }],
            },
            {
              lyric: "Guided by a beating heart",
              chords: [
                { chord: "Bm", at: 0 },
                { chord: "G", at: 10 },
                { chord: "D", at: 20 },
                { chord: "A", at: 25 },
              ],
            },
          ],
        },
      ],
      [
        { phrase: "heart", chord: "Bm", changeAtPhrase: true },
        { phrase: "a beating", chord: "G", changeAtPhrase: true },
        {
          phrase: "Guided by a beating heart",
          chord: "A",
          trailing: true,
        },
      ],
    ),
    {
      matched: 3,
      recall: 1,
      missing: [],
      misplaced: [],
    },
  );
});

test("transcript cleanup removes non-vocal cues and musical symbols", () => {
  assert.equal(
    cleanTranscript(
      "[Verse 1] (Glass Shattering) ♪♪ [Music] I took an arrow 🎵 to the heart [Applause]",
    ),
    "I took an arrow to the heart",
  );
  assert.equal(cleanTranscript("(Oh) I want it all"), "(Oh) I want it all");
  assert.equal(
    cleanTranscript("All my memories gather round her, minor's lady"),
    "All my memories gather round her, miner's lady",
  );
});

test("dash-prefixed music-video dialogue is removed without dropping the sung prefix", () => {
  assert.deepEqual(
    removeDashPrefixedDialogue([
      { text: "I", group: 1 },
      { text: "was", group: 1 },
      { text: "lost", group: 1 },
      { text: "-", group: 1 },
      { text: "Get", group: 1 },
      { text: "up!", group: 1 },
      { text: "- Where", group: 2 },
      { text: "are", group: 2 },
      { text: "we", group: 2 },
      { text: "going?", group: 2 },
      { text: "I", group: 3 },
      { text: "tried", group: 3 },
    ]),
    [
      { text: "I", group: 1 },
      { text: "was", group: 1 },
      { text: "lost", group: 1 },
      { text: "I", group: 3 },
      { text: "tried", group: 3 },
    ],
  );
});

test("Whisper word timestamps remove repeated phrases and repair a weak outro", () => {
  const words = [
    ["Take", 0, 0.4, 0.99],
    ["me", 0.4, 0.7, 0.99],
    ["home,", 0.7, 1.1, 0.99],
    ["country", 1.1, 1.5, 0.99],
    ["roads.", 1.5, 2, 0.99],
    ["Take", 3, 3.4, 0.99],
    ["me", 3.4, 3.7, 0.99],
    ["home,", 3.7, 4.1, 0.99],
    ["country", 4.1, 4.5, 0.99],
    ["roads.", 4.5, 5, 0.99],
    ["Take", 6, 6.4, 0.99],
    ["me", 6.4, 6.7, 0.99],
    ["home,", 6.7, 7.1, 0.99],
    ["country", 7.1, 7.5, 0.99],
    ["roads.", 7.5, 8, 0.99],
    ["Country", 9, 9.4, 0.97],
    ["roads", 9.4, 9.8, 0.96],
    ["Country", 9.8, 10.05, 0.28],
    ["roads", 10.05, 10.25, 0.25],
    ["Take", 11, 11.35, 0.99],
    ["me", 11.35, 11.65, 0.99],
    ["home,", 11.65, 12, 0.99],
    ["When", 13.7, 14, 0.18],
    ["you", 14, 14.2, 0.22],
    ["come?", 14.2, 14.5, 0.1],
  ].map(([text, start, end, probability]) => ({
    text,
    timestamp: [start, end],
    probability,
  }));

  const cleaned = groupWordTimestampChunks(words);
  const text = cleaned.map((word) => word.text).join(" ");
  assert.doesNotMatch(text, /Country roads Country roads/);
  assert.doesNotMatch(text, /When you come/);
  assert.match(text, /Take me home, country roads\.$/);

  const parsed = parseWhisperResult({
    segments: [
      {
        words: words.slice(0, 5).map((word) => ({
          word: word.text,
          start: word.timestamp[0],
          end: word.timestamp[1],
          probability: word.probability,
        })),
      },
    ],
  });
  assert.equal(parsed.text, "Take me home, country roads.");
  assert.ok(parsed.chunks.every((word) => Number.isFinite(word.timestamp[0])));
});

test("low-confidence Whisper words use locally aligned caption consensus", () => {
  const primary = [
    ["Darling,", 0.46],
    ["just", 0.98],
    ["darling.", 0.53],
    ["Ride", 0.01],
    ["in,", 0.52],
    ["follow", 0.92],
    ["my", 0.99],
    ["lead", 0.99],
  ].map(([text, probability], index) => ({
    text,
    probability,
    timestamp: [index, index + 0.5],
  }));
  const captions = "Darling just dive right in follow my lead"
    .split(" ")
    .map((text, index) => ({
      text,
      timestamp: [index, index + 0.5],
    }));
  const consensus = mergeCaptionConsensus(primary, captions);

  assert.deepEqual(
    consensus.chunks.map(({ text }) => text),
    ["Darling,", "just", "dive", "right", "in,", "follow", "my", "lead"],
  );
  assert.deepEqual(
    consensus.corrections.map(({ from, to }) => [from, to]),
    [
      ["darling.", "dive"],
      ["Ride", "right"],
    ],
  );
});

test("phrase-level cleanup repairs a contextual speech recognition error", () => {
  const chunks = "Guided by a beaten heart"
    .split(" ")
    .map((text, index) => ({
      text,
      timestamp: [index, index + 0.5],
    }));
  const repaired = repairTranscriptPhrases(chunks);

  assert.equal(repaired.map(({ text }) => text).join(" "), "Guided by a beating heart");
  assert.equal(repaired[3].phraseCorrection, true);
});

test("Country Roads reference progression stays complete and aligned by phrase", () => {
  const reference = [
    ["A", "Almost Heaven,"],
    ["F#m", "West Virginia,"],
    ["E", "Blue Ridge Mountains,"],
    ["D", "Shenandoah"],
    ["A", "River."],
    ["A", "Country roads,"],
    ["E", "take me home,"],
    ["F#m", "to the place"],
    ["D", "I belong,"],
    ["A", "West Virginia,"],
    ["E", "mountain mama,"],
    ["D", "take me home,"],
    ["A", "country roads."],
    ["F#m", "Driving down the road"],
    ["G", "I get a feeling"],
    ["D", "that I"],
    ["A", "should have been home"],
    ["E", "yesterday,"],
    ["E7", "yesterday."],
  ];
  let time = 6;
  const chunks = [];
  const timeline = [];
  for (const [chord, lyric] of reference) {
    const words = lyric.split(/\s+/);
    const phraseStart = time;
    timeline.push({ chord, time: phraseStart + 0.08 });
    words.forEach((word, index) => {
      chunks.push({
        text: word,
        timestamp: [
          phraseStart + index * 0.42,
          phraseStart + (index + 1) * 0.42,
        ],
        probability: 0.98,
        group: chunks.length ? chunks.at(-1).group + Number(index === 0) : 0,
      });
    });
    time += Math.max(1.7, words.length * 0.42 + 0.55);
  }
  const sections = buildSections(
    chunks.map((word) => word.text).join(" "),
    chunks,
    timeline,
  );
  const lines = sections.flatMap((section) => section.lines);
  assert.deepEqual(
    lines.map((line) => line.chords[0]?.chord),
    reference.map(([chord]) => chord),
  );
  assert.ok(lines.every((line) => line.chords[0]?.at === 0));
  assert.deepEqual(
    [...new Set(timeline.map(({ chord }) => chord))],
    ["A", "F#m", "E", "D", "G", "E7"],
  );
});

test("lyric rows print a sustained chord once instead of repeating it", () => {
  const sections = buildSections(
    "(Glass Shattering) ♪ one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen",
    [
      {
        text: "(Glass Shattering) ♪ one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen",
        timestamp: [0, 16],
      },
    ],
    [{ chord: "Bm", time: 0 }],
  );
  assert.equal(
    sections
      .flatMap((section) => section.lines)
      .map((line) => line.lyric)
      .join(" "),
    "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen",
  );
  assert.deepEqual(
    sections.flatMap((section) =>
      section.lines.map((line) =>
        line.chords.map(({ chord }) => chord),
      ),
    ),
    [["Bm"], []],
  );
});

test("YouTube segment timestamps keep Shivers chords anchored to reference phrases", () => {
  const reference = [
    ["Bm", "I took an arrow to the heart"],
    ["G", "I never kissed a mouth that tastes like yours"],
    ["D", "Strawberries and something more"],
    ["A", "Oh yeah I want it all"],
    ["Bm", "Lipstick on my guitar"],
    ["G", "Fill up the engine we can drive real far"],
    ["D", "Go dancing underneath the stars"],
    ["A", "Oh yeah I want it all"],
    ["Bm", "I wanna be that guy"],
    ["G", "I wanna drink that smile"],
    ["D", "Like my soul's on fire"],
    ["A", "I wanna stay up all day and all night"],
    ["Bm", "Ooh I love it when you do it like that"],
    ["G", "And when you're close up give me the shivers"],
    ["D", "Oh baby you wanna dance til the sunlight cracks"],
    ["A", "When the party is over bring it right back"],
  ];
  const phraseSeconds = 3.6;
  const songStart = 10;
  const captions = {
    events: reference.map(([, lyric], eventIndex) => {
      const words = lyric.split(" ");
      return {
        tStartMs: (songStart + eventIndex * phraseSeconds) * 1000,
        dDurationMs: phraseSeconds * 1000,
        segs: words.map((word, wordIndex) => ({
          utf8: `${wordIndex ? " " : ""}${word}`,
          tOffsetMs: (wordIndex * phraseSeconds * 1000) / words.length,
        })),
      };
    }),
  };
  const chunks = parseJson3Captions(captions);
  const sections = buildSections(
    reference.map(([, lyric]) => lyric).join(" "),
    chunks,
    reference.map(([chord], index) => ({
      chord,
      time: songStart + index * phraseSeconds + 0.12,
    })),
  );
  const lines = sections.flatMap((section) => section.lines);

  assert.deepEqual(
    lines.map((line) => line.lyric),
    reference.map(([, lyric]) => lyric),
  );
  assert.deepEqual(
    lines.map((line) => line.chords),
    reference.map(([chord]) => [{ chord, at: 0 }]),
  );
});

test("a mid-phrase chord change snaps to its timed word instead of drifting", () => {
  const lyric = "I don't want it to stop you know you make me shiver";
  const words = lyric.split(" ");
  const wordSeconds = 0.48;
  const start = 100;
  const chunks = parseJson3Captions({
    events: [
      {
        tStartMs: start * 1000,
        dDurationMs: words.length * wordSeconds * 1000,
        segs: words.map((word, index) => ({
          utf8: `${index ? " " : ""}${word}`,
          tOffsetMs: index * wordSeconds * 1000,
        })),
      },
    ],
  });
  const youIndex = words.indexOf("you");
  const [line] = buildSections(lyric, chunks, [
    { chord: "D", time: start + 0.1 },
    {
      chord: "A",
      time: start + youIndex * wordSeconds + 0.3,
    },
  ]).flatMap((section) => section.lines);

  assert.deepEqual(line.chords, [
    { chord: "D", at: 0 },
    { chord: "A", at: lyric.indexOf("you") },
  ]);
});

test("a chord inside the final word of one cue does not jump to the next row", () => {
  const sections = buildSections(
    "one two three",
    [
      { text: "one", timestamp: [10, 10.5], probability: 0.99, group: 0 },
      { text: "two", timestamp: [10.5, 11], probability: 0.99, group: 0 },
      { text: "three", timestamp: [11.2, 11.7], probability: 0.99, group: 1 },
    ],
    [
      { chord: "A", time: 10, alignmentTime: 10.1 },
      { chord: "E", time: 10.4, alignmentTime: 10.6 },
    ],
  );

  assert.deepEqual(sections[0].lines, [
    {
      lyric: "one two",
      chords: [
        { chord: "A", at: 0 },
        { chord: "E", at: 4 },
      ],
    },
    { lyric: "three", chords: [{ chord: "E", at: 0 }] },
  ]);
});

test("the first vocal pickup keeps the incoming tonic on its actual word", () => {
  const [line] = buildSections(
    "I took an arrow to the heart",
    [
      { text: "I", timestamp: [20.46, 21.14], probability: 0.99, group: 0 },
      { text: "took", timestamp: [21.14, 21.38], probability: 0.99, group: 0 },
      { text: "an", timestamp: [21.38, 21.7], probability: 0.99, group: 0 },
      { text: "arrow", timestamp: [21.7, 22.02], probability: 0.99, group: 0 },
      { text: "to", timestamp: [22.02, 22.28], probability: 0.99, group: 0 },
      { text: "the", timestamp: [22.28, 22.46], probability: 0.99, group: 0 },
      { text: "heart", timestamp: [22.46, 22.92], probability: 0.99, group: 0 },
    ],
    [
      { chord: "A", time: 16.875, alignmentTime: 17.25 },
      { chord: "Bm", time: 22.125, alignmentTime: 22.5 },
      { chord: "G", time: 25.5, alignmentTime: 25.875 },
    ],
    "B minor",
  ).flatMap((section) => section.lines);

  assert.deepEqual(line.chords, [
    { chord: "Bm", at: "I took an arrow to the ".length },
  ]);
});

test("a progression chord in a vocal gap is preserved at the prior line end", () => {
  const lines = buildSections(
    "heart I can't",
    [
      { text: "heart", timestamp: [13.76, 14.44], probability: 0.99, group: 0 },
      { text: "I", timestamp: [15.8, 16.48], probability: 0.99, group: 1 },
      { text: "can't", timestamp: [16.48, 16.76], probability: 0.99, group: 1 },
    ],
    [
      { chord: "D", time: 14.25, alignmentTime: 14.17 },
      { chord: "A", time: 15, alignmentTime: 14.92 },
      { chord: "Bm", time: 15.75, alignmentTime: 15.67 },
      { chord: "G", time: 16.6875, alignmentTime: 16.61 },
    ],
    "B minor",
  ).flatMap((section) => section.lines);

  assert.deepEqual(lines, [
    {
      lyric: "heart",
      chords: [
        { chord: "D", at: 0 },
        { chord: "A", at: 5 },
      ],
    },
    {
      lyric: "I can't",
      chords: [
        { chord: "Bm", at: 0 },
        { chord: "G", at: 2 },
      ],
    },
  ]);
});

test("lyric alignment keeps the active chord and every change inside the line", () => {
  const sections = buildSections(
    "one two three four five six seven eight",
    [{ text: "one two three four five six seven eight", timestamp: [10, 18] }],
    [
      { chord: "A", time: 8 },
      { chord: "D", time: 12 },
      { chord: "E", time: 14 },
      { chord: "F#m", time: 16 },
      { chord: "A", time: 17.5 },
    ],
  );

  assert.deepEqual(
    sections[0].lines[0].chords.map(({ chord }) => chord),
    ["A", "D", "E", "F#m", "A"],
  );
  assert.equal(sections[0].lines[0].chords[0].at, 0);
  assert.ok(
    sections[0].lines[0].chords.every(
      ({ at }) => at >= 0 && at <= sections[0].lines[0].lyric.length,
    ),
  );
});

test("chord positions snap to words and later collisions replace stale chords", () => {
  assert.deepEqual(
    snapChordPositions("Almost heaven", [
      { chord: "E", at: 0 },
      { chord: "A", at: 2 },
      { chord: "F#m", at: 9 },
      { chord: "E", at: 12 },
    ]),
    [
      { chord: "A", at: 0 },
      { chord: "E", at: 7 },
    ],
  );
  assert.deepEqual(
    snapChordPositions("Guided by a beating heart", [
      { chord: "D", at: 20 },
      { chord: "A", at: 25 },
      { chord: "Bm", at: 25 },
    ]),
    [
      { chord: "D", at: 20 },
      { chord: "A", at: 25 },
      { chord: "Bm", at: 25 },
    ],
  );
});
