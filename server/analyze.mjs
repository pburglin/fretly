import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { pipeline } from "@huggingface/transformers";
import {
  groupWordTimestampChunks,
  mergeCaptionConsensus,
  parseWhisperResult,
  removeDashPrefixedDialogue,
  repairTranscriptPhrases,
} from "./transcription.mjs";
import { buildBassGuide } from "./bass.mjs";

const SAMPLE_RATE = 16_000;
const CHORD_LEAD_SECONDS = 0.3;
const CHORD_ALIGNMENT_CENTER_SECONDS = 0.375;
const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MODEL_ID = "onnx-community/whisper-small.en";

const CHORD_QUALITIES = {
  Beginner: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    // Dominant sevenths such as E7 are common open chords and should not be
    // discarded merely because the player selected the beginner arrangement.
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.042 },
    // Suspended dominant shapes are central to beginner arrangements such as
    // Wonderwall. Treating their fourth as an out-of-key note made the
    // detector skip the chord completely.
    { suffix: "7sus4", intervals: [0, 5, 7, 10], penalty: 0.05 },
  ],
  Intermediate: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.032 },
    { suffix: "maj7", intervals: [0, 4, 7, 11], penalty: 0.048 },
    { suffix: "m7", intervals: [0, 3, 7, 10], penalty: 0.045 },
    { suffix: "sus2", intervals: [0, 2, 7], penalty: 0.05 },
    { suffix: "sus4", intervals: [0, 5, 7], penalty: 0.05 },
    { suffix: "7sus4", intervals: [0, 5, 7, 10], penalty: 0.052 },
  ],
  Expert: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.018 },
    { suffix: "maj7", intervals: [0, 4, 7, 11], penalty: 0.028 },
    { suffix: "m7", intervals: [0, 3, 7, 10], penalty: 0.026 },
    { suffix: "sus2", intervals: [0, 2, 7], penalty: 0.032 },
    { suffix: "sus4", intervals: [0, 5, 7], penalty: 0.032 },
    { suffix: "7sus4", intervals: [0, 5, 7, 10], penalty: 0.034 },
    { suffix: "6", intervals: [0, 4, 7, 9], penalty: 0.034 },
    { suffix: "m6", intervals: [0, 3, 7, 9], penalty: 0.036 },
    { suffix: "dim", intervals: [0, 3, 6], penalty: 0.04 },
    { suffix: "m7b5", intervals: [0, 3, 6, 10], penalty: 0.044 },
  ],
};

const MAJOR_KEY_PROFILE = [
  6.35, 2.23, 3.48, 2.33, 4.38, 4.09,
  2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const MINOR_KEY_PROFILE = [
  6.33, 2.68, 3.52, 5.38, 2.6, 3.53,
  2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];
const KEY_CHORD_FAMILIES = {
  major: {
    0: ["major"],
    2: ["minor"],
    4: ["minor"],
    5: ["major"],
    7: ["major"],
    9: ["minor"],
    11: ["diminished"],
  },
  minor: {
    0: ["minor"],
    2: ["diminished"],
    3: ["major"],
    5: ["minor"],
    7: ["minor", "major"],
    8: ["major"],
    10: ["major"],
  },
};
const BEGINNER_POP_DEGREES = {
  major: new Set([0, 5, 7, 9]),
  minor: new Set([0, 3, 8, 10]),
};

let transcriberPromise;
const hannWindows = new Map();

function runForBuffer(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];

    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
        return;
      }
      reject(
        new Error(
          Buffer.concat(stderr).toString("utf8").trim() ||
            `${command} stopped with exit code ${code}.`,
        ),
      );
    });
  });
}

async function decodeAudio(filePath, audioFilter = "") {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    filePath,
    "-vn",
  ];
  if (audioFilter) args.push("-af", audioFilter);
  args.push(
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "f32le",
    "pipe:1",
  );
  const pcm = await runForBuffer("ffmpeg", args);
  const samples = new Float32Array(
    pcm.buffer,
    pcm.byteOffset,
    Math.floor(pcm.byteLength / Float32Array.BYTES_PER_ELEMENT),
  );
  return new Float32Array(samples);
}

function sampledRms(audio) {
  let energy = 0;
  let samples = 0;
  for (let index = 0; index < audio.length; index += 8) {
    energy += audio[index] ** 2;
    samples += 1;
  }
  return Math.sqrt(energy / Math.max(1, samples));
}

async function decodeChordAudio(filePath, monoAudio) {
  try {
    // Lead vocals are normally mixed in the stereo center. Subtracting the
    // right channel from the left gives the harmonic detector a much cleaner
    // accompaniment signal while the untouched mono mix remains available to
    // speech recognition. Mono and nearly mono sources safely fall back.
    const accompaniment = await decodeAudio(filePath, "pan=mono|c0=FL-FR");
    const accompanimentRms = sampledRms(accompaniment);
    const monoRms = sampledRms(monoAudio);
    if (
      accompaniment.length === monoAudio.length &&
      accompanimentRms >= monoRms * 0.035
    ) {
      return accompaniment;
    }
  } catch {
    // Some local files expose only one audio channel, so stereo subtraction is
    // unavailable. The original mono signal remains the best local option.
  }
  return monoAudio;
}

function getTranscriber() {
  if (!transcriberPromise) {
    // Server-side ONNX CPU execution supports the compact 8-bit graph without
    // the browser qdq/MatMulNBits failure. The larger English model materially
    // improves sung-word recognition and is cached after its first download.
    transcriberPromise = pipeline("automatic-speech-recognition", MODEL_ID, {
      device: "cpu",
      dtype: "q8",
    });
  }
  return transcriberPromise;
}

async function transcribeWithWhisperCli(filePath, sourceContext = "") {
  const outputDirectory = await mkdtemp(join(tmpdir(), "fretly-whisper-"));
  const outputName = `${basename(filePath, extname(filePath))}.json`;
  const prompt = [
    String(sourceContext).trim().slice(0, 180),
    "Transcribe only the sung lyrics, preserving repeated verses and choruses.",
  ]
    .filter(Boolean)
    .join(". ");

  try {
    await runForBuffer("whisper", [
      filePath,
      "--model",
      "turbo",
      "--device",
      "cpu",
      "--output_dir",
      outputDirectory,
      "--output_format",
      "json",
      "--verbose",
      "False",
      "--task",
      "transcribe",
      "--language",
      "en",
      "--temperature",
      "0",
      "--beam_size",
      "5",
      "--condition_on_previous_text",
      "False",
      "--fp16",
      "False",
      "--word_timestamps",
      "True",
      "--hallucination_silence_threshold",
      "1",
      "--initial_prompt",
      prompt,
    ]);
    return parseWhisperResult(
      JSON.parse(await readFile(join(outputDirectory, outputName), "utf8")),
    );
  } finally {
    await rm(outputDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

async function transcribeWithTransformers(audio) {
  const transcriber = await getTranscriber();
  const transcription = await transcriber(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: "word",
    do_sample: false,
    num_beams: 3,
    repetition_penalty: 1.05,
    no_repeat_ngram_size: 3,
  });
  return {
    ...transcription,
    chunks: groupWordTimestampChunks(transcription.chunks ?? []),
  };
}

function estimateTempo(audio) {
  const hop = 1024;
  const energy = new Float32Array(Math.floor(audio.length / hop));
  for (let frame = 0; frame < energy.length; frame += 1) {
    let sum = 0;
    const start = frame * hop;
    for (let index = 0; index < hop; index += 1) {
      const value = audio[start + index] ?? 0;
      sum += value * value;
    }
    energy[frame] = Math.sqrt(sum / hop);
  }

  const onset = new Float32Array(energy.length);
  for (let index = 1; index < energy.length; index += 1) {
    onset[index] = Math.max(0, energy[index] - energy[index - 1]);
  }

  let bestBpm = 100;
  let bestScore = -Infinity;
  for (let bpm = 65; bpm <= 180; bpm += 1) {
    const lag = Math.round((60 * SAMPLE_RATE) / (hop * bpm));
    let score = 0;
    for (let index = lag; index < onset.length; index += 1) {
      score += onset[index] * onset[index - lag];
    }
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }
  return bestBpm;
}

function goertzel(audio, start, length, frequency) {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / SAMPLE_RATE);
  let window = hannWindows.get(length);
  if (!window) {
    window = Float64Array.from(
      { length },
      (_, index) =>
        0.5 - 0.5 * Math.cos((2 * Math.PI * index) / Math.max(1, length - 1)),
    );
    hannWindows.set(length, window);
  }
  let previous = 0;
  let previousPrevious = 0;
  for (let index = 0; index < length; index += 1) {
    const sample = (audio[start + index] ?? 0) * window[index];
    const current = sample + coefficient * previous - previousPrevious;
    previousPrevious = previous;
    previous = current;
  }
  return (
    previous * previous +
    previousPrevious * previousPrevious -
    coefficient * previous * previousPrevious
  );
}

function segmentChroma(audio, segmentStart, segmentSeconds) {
  const windowLength = Math.min(4096, audio.length);
  const chroma = new Float64Array(12);
  const bassChroma = new Float64Array(12);
  const offsets = [0.16, 0.39, 0.62, 0.85];

  for (const offset of offsets) {
    const center = Math.floor(
      (segmentStart + segmentSeconds * offset) * SAMPLE_RATE,
    );
    const start = Math.max(
      0,
      Math.min(audio.length - windowLength, center - windowLength / 2),
    );
    for (let midi = 40; midi <= 76; midi += 1) {
      const frequency = 440 * 2 ** ((midi - 69) / 12);
      const power = goertzel(audio, start, windowLength, frequency);
      const amplitude =
        (2 * Math.sqrt(Math.max(0, power))) / Math.max(1, windowLength);
      const compressed = Math.sqrt(amplitude);
      const octaveWeight = 1 / (1 + Math.max(0, midi - 52) * 0.035);
      chroma[midi % 12] += compressed * octaveWeight;
      if (midi <= 52) bassChroma[midi % 12] += compressed;
    }
  }

  for (const profile of [chroma, bassChroma]) {
    const floor = Math.min(...profile);
    let total = 0;
    for (let index = 0; index < profile.length; index += 1) {
      profile[index] = Math.max(0, profile[index] - floor * 0.7);
      total += profile[index];
    }
    if (total) {
      for (let index = 0; index < profile.length; index += 1) {
        profile[index] /= total;
      }
    }
  }
  return { chroma, bassChroma };
}

function buildChordStates(skill) {
  const qualities = CHORD_QUALITIES[skill] ?? CHORD_QUALITIES.Beginner;
  return PITCHES.flatMap((rootName, root) =>
    qualities.map((quality) => ({
      name: `${rootName}${quality.suffix}`,
      root,
      intervals: quality.intervals,
      penalty: quality.penalty,
    })),
  );
}

function scoreChord(chroma, bassChroma, state) {
  const chordTones = new Set(
    state.intervals.map((interval) => (state.root + interval) % 12),
  );
  let inside = 0;
  let outside = 0;
  for (let pitch = 0; pitch < 12; pitch += 1) {
    if (chordTones.has(pitch)) inside += chroma[pitch];
    else outside += chroma[pitch];
  }
  const rootStrength = chroma[state.root];
  const bassRootStrength = bassChroma[state.root];
  const bassFifthStrength = bassChroma[(state.root + 7) % 12];
  return (
    inside / Math.sqrt(state.intervals.length) +
    rootStrength * 0.18 +
    bassRootStrength * 0.24 +
    bassFifthStrength * 0.035 -
    outside * 0.16 -
    state.penalty
  );
}

function estimateKey(overallChroma) {
  let best = { score: -Infinity, root: 0, mode: "major" };
  for (let root = 0; root < 12; root += 1) {
    for (const [mode, profile] of [
      ["major", MAJOR_KEY_PROFILE],
      ["minor", MINOR_KEY_PROFILE],
    ]) {
      let score = 0;
      for (let pitch = 0; pitch < 12; pitch += 1) {
        score += overallChroma[(root + pitch) % 12] * profile[pitch];
      }
      if (score > best.score) best = { score, root, mode };
    }
  }
  return `${PITCHES[best.root]} ${best.mode}`;
}

function chordFamily(state) {
  const suffix = state.name.slice(PITCHES[state.root].length);
  if (suffix === "dim" || suffix === "m7b5") return "diminished";
  if (suffix.includes("sus")) return "suspended";
  if (suffix.startsWith("m") && !suffix.startsWith("maj")) return "minor";
  return "major";
}

function chordRoot(chord) {
  return chord.match(/^[A-G](?:#|b)?/)?.[0] ?? "";
}

function transitionCounts(timeline) {
  const counts = new Map();
  for (let index = 0; index < timeline.length - 1; index += 1) {
    const key = `${chordRoot(timeline[index].chord)}>${chordRoot(
      timeline[index + 1].chord,
    )}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function repeatingPopCycle(timeline, key) {
  const [keyName, mode] = key.split(" ");
  const keyPitch = PITCHES.indexOf(keyName);
  if (!["major", "minor"].includes(mode) || keyPitch < 0) return null;
  // Relative major/minor labels describe the same pitch collection. A song
  // detected as D major must therefore recognize the same Bm–G–D–A loop as
  // one detected as B minor (vi–IV–I–V versus i–VI–III–VII).
  const tonic = mode === "minor" ? keyPitch : (keyPitch + 9) % 12;
  // i–VI–III–VII is the relative-minor spelling of the ubiquitous
  // vi–IV–I–V pop loop (Bm–G–D–A in both Shivers and Wake Me Up). The
  // i–III–VII–IV family covers guitar-driven loops such as Wonderwall.
  const patterns = mode === "major"
    ? [[0, 8, 3, 10]]
    : [
        [0, 8, 3, 10],
        [0, 3, 10, 5],
      ];
  const available = new Set(timeline.map((change) => chordRoot(change.chord)));
  const counts = transitionCounts(timeline);
  const minimumSupport = Math.max(3, Math.floor(timeline.length * 0.04));
  const strongestChordByRoot = new Map();
  const chordOccurrences = new Map();
  const rootOccurrences = new Map();
  for (const { chord } of timeline) {
    chordOccurrences.set(chord, (chordOccurrences.get(chord) ?? 0) + 1);
    const root = chordRoot(chord);
    rootOccurrences.set(root, (rootOccurrences.get(root) ?? 0) + 1);
  }
  for (const [chord, occurrences] of chordOccurrences) {
    const root = chordRoot(chord);
    const strongest = strongestChordByRoot.get(root);
    if (!strongest || occurrences > strongest.occurrences) {
      strongestChordByRoot.set(root, { chord, occurrences });
    }
  }
  let strongest = null;
  for (const [patternIndex, degrees] of patterns.entries()) {
    const roots = degrees.map((degree) => PITCHES[(tonic + degree) % 12]);
    // The fourth chord is the one most often hidden by vocals or a short
    // turnaround. Three present roots and two strongly repeated transitions
    // are enough evidence to use the pattern as a low-confidence tie-breaker.
    if (!roots.slice(0, 3).every((root) => available.has(root))) continue;
    const supports = roots.map((root, index) =>
      counts.get(`${root}>${roots[(index + 1) % roots.length]}`) ?? 0
    );
    const directTransitionEvidence =
      supports[0] >= minimumSupport && supports[1] >= minimumSupport;
    const patternOccurrences = roots.reduce(
      (sum, root) => sum + (rootOccurrences.get(root) ?? 0),
      0,
    );
    const vocabularyCoverage = patternOccurrences / Math.max(1, timeline.length);
    const vocabularyEvidence =
      patternIndex === 0 &&
      roots.every((root) => available.has(root)) &&
      vocabularyCoverage >= 0.58 &&
      roots.filter((root) => (rootOccurrences.get(root) ?? 0) >= minimumSupport)
          .length >= 3;
    if (!directTransitionEvidence && !vocabularyEvidence) continue;
    const supportScore = supports.reduce((sum, support) => sum + support, 0);
    // Prefer the canonical i–VI–III–VII interpretation whenever both loops
    // are plausible. The alternate guitar loop is accepted only when its
    // evidence is clearly stronger, preventing a few noisy iv detections from
    // adding E-family chords to a stable Bm–G–D–A song.
    const score =
      (supportScore + (vocabularyEvidence ? patternOccurrences * 0.35 : 0)) *
      (patternIndex === 0 ? 1 : 0.6);
    if (!strongest || score > strongest.score) {
      strongest = {
        roots,
        chords: roots.map((root, index) => {
          const basicTriad = `${root}${degrees[index] === 0 ? "m" : ""}`;
          // The canonical i–VI–III–VII beginner loop should stay on its
          // familiar triads. A few A7/A7sus4 frames must not turn every A in
          // Wake Me Up into an extended chord. Alternate guitar loops retain
          // their strongest detected voicing (for example Wonderwall's
          // B7sus4).
          return patternIndex === 0
            ? basicTriad
            : strongestChordByRoot.get(root)?.chord ?? basicTriad;
        }),
        patternIndex,
        score,
      };
    }
  }
  return strongest;
}

function isCadentialPassingChord(change, previous, next, key) {
  const [keyName, mode] = key.split(" ");
  const keyRoot = PITCHES.indexOf(keyName);
  if (mode !== "major" || keyRoot < 0 || !previous || !next) return false;
  const degree = (PITCHES.indexOf(chordRoot(change.chord)) - keyRoot + 12) % 12;
  const previousDegree =
    (PITCHES.indexOf(chordRoot(previous.chord)) - keyRoot + 12) % 12;
  const nextDegree =
    (PITCHES.indexOf(chordRoot(next.chord)) - keyRoot + 12) % 12;
  return degree === 5 && previousDegree === 7 && nextDegree === 0;
}

function simplifyRareChordVariants(timeline, duration, key) {
  const stats = new Map();
  for (let index = 0; index < timeline.length; index += 1) {
    const change = timeline[index];
    const current = stats.get(change.chord) ?? {
      duration: 0,
      occurrences: 0,
    };
    current.duration += (timeline[index + 1]?.time ?? duration) - change.time;
    current.occurrences += 1;
    stats.set(change.chord, current);
  }
  const strongestByRoot = new Map();
  for (const [chord, stat] of stats) {
    const root = chordRoot(chord);
    const strongest = strongestByRoot.get(root);
    if (!strongest || stat.duration > strongest.stat.duration) {
      strongestByRoot.set(root, { chord, stat });
    }
  }
  const [keyName] = key.split(" ");
  const keyRoot = PITCHES.indexOf(keyName);
  const dominant =
    keyRoot >= 0 ? PITCHES[(keyRoot + 7) % 12] : "";

  return timeline
    .map((change, index) => {
      const stat = stats.get(change.chord);
      const strongest = strongestByRoot.get(chordRoot(change.chord));
      const nextRoot = chordRoot(timeline[index + 1]?.chord ?? "");
      const resolvesAsDominant =
        chordRoot(change.chord) === dominant &&
        nextRoot === keyName &&
        /7(?:sus4)?$/.test(change.chord);
      if (
        !resolvesAsDominant &&
        strongest &&
        strongest.chord !== change.chord &&
        stat.occurrences <= 2 &&
        stat.duration <= 3 &&
        strongest.stat.duration >= stat.duration * 4
      ) {
        return { ...change, chord: strongest.chord, simplified: true };
      }
      return change;
    })
    .filter(
      (change, index, all) =>
        index === 0 || change.chord !== all[index - 1].chord,
    );
}

function pruneLowConfidenceOutOfKeyRoots(timeline, duration, key) {
  const [keyName, mode] = key.split(" ");
  const keyRoot = PITCHES.indexOf(keyName);
  const allowedDegrees = new Set(
    Object.keys(KEY_CHORD_FAMILIES[mode] ?? {}).map(Number),
  );
  if (keyRoot < 0 || !allowedDegrees.size) return timeline;

  const stats = new Map();
  for (let index = 0; index < timeline.length; index += 1) {
    const root = chordRoot(timeline[index].chord);
    const stat = stats.get(root) ?? {
      duration: 0,
      occurrences: 0,
      maxConfidence: -Infinity,
    };
    stat.duration +=
      (timeline[index + 1]?.time ?? duration) - timeline[index].time;
    stat.occurrences += 1;
    stat.maxConfidence = Math.max(
      stat.maxConfidence,
      timeline[index].confidence ?? 0,
    );
    stats.set(root, stat);
  }
  return timeline
    .filter((change) => {
      const root = chordRoot(change.chord);
      const degree = (PITCHES.indexOf(root) - keyRoot + 12) % 12;
      const stat = stats.get(root);
      return !(
        stat &&
        !allowedDegrees.has(degree) &&
        stat.occurrences <= 2 &&
        stat.duration < duration * 0.05 &&
        stat.maxConfidence < 0.02
      );
    })
    .filter(
      (change, index, all) =>
        index === 0 || change.chord !== all[index - 1].chord,
    );
}

export function constrainMinorPopVocabulary(timeline, duration, skill, key) {
  if (skill !== "Beginner") return timeline;
  const cycle = repeatingPopCycle(timeline, key);
  if (!cycle) return timeline;
  const [keyName] = key.split(" ");
  const tonic = PITCHES.indexOf(keyName);
  const dominant = tonic >= 0 ? PITCHES[(tonic + 7) % 12] : "";
  const rootStats = new Map();
  for (let index = 0; index < timeline.length; index += 1) {
    const root = chordRoot(timeline[index].chord);
    const stat = rootStats.get(root) ?? {
      duration: 0,
      occurrences: 0,
      maxConfidence: -Infinity,
    };
    stat.duration +=
      (timeline[index + 1]?.time ?? duration) - timeline[index].time;
    stat.occurrences += 1;
    stat.maxConfidence = Math.max(
      stat.maxConfidence,
      timeline[index].confidence ?? 0,
    );
    rootStats.set(root, stat);
  }

  return timeline
    .map((change) => {
      const root = chordRoot(change.chord);
      const cycleIndex = cycle.roots.indexOf(root);
      if (cycleIndex >= 0) {
        return { ...change, chord: cycle.chords[cycleIndex] };
      }
      if (root === dominant) return { ...change, chord: root };
      const stat = rootStats.get(root);
      if (
        stat &&
        stat.duration < duration * 0.06 &&
        stat.occurrences < 10 &&
        (cycle.patternIndex === 0 || stat.maxConfidence < 0.02)
      ) {
        return null;
      }
      return change;
    })
    .filter(Boolean)
    .filter(
      (change, index, all) =>
        index === 0 || change.chord !== all[index - 1].chord,
    );
}

export function refineRepeatedProgression(timeline, duration, skill, key = "") {
  if (skill !== "Beginner" || timeline.length < 5) return timeline;
  const stable = simplifyRareChordVariants(
    pruneLowConfidenceOutOfKeyRoots(timeline, duration, key),
    duration,
    key,
  ).map((change) => ({ ...change }));
  const cycle = repeatingPopCycle(stable, key);
  const rootStats = new Map();
  for (let index = 0; index < stable.length; index += 1) {
    const root = chordRoot(stable[index].chord);
    const stat = rootStats.get(root) ?? { duration: 0, occurrences: 0 };
    stat.duration +=
      (stable[index + 1]?.time ?? duration) - stable[index].time;
    stat.occurrences += 1;
    rootStats.set(root, stat);
  }

  let changed = true;
  while (changed && stable.length > 2) {
    changed = false;
    const counts = transitionCounts(stable);
    for (let index = 1; index < stable.length - 1; index += 1) {
      const previous = stable[index - 1];
      const change = stable[index];
      const next = stable[index + 1];
      const hold = next.time - change.time;
      if (isCadentialPassingChord(change, previous, next, key)) {
        continue;
      }

      const previousRoot = chordRoot(previous.chord);
      const root = chordRoot(change.chord);
      const nextRoot = chordRoot(next.chord);
      const rootStat = rootStats.get(root);
      const rareReturnDetour =
        previousRoot === nextRoot &&
        rootStat &&
        rootStat.occurrences <= 2 &&
        rootStat.duration < duration * 0.04;
      if (hold > 2.25 && !rareReturnDetour) continue;
      const direct = counts.get(`${previousRoot}>${nextRoot}`) ?? 0;
      const into = counts.get(`${previousRoot}>${root}`) ?? 0;
      const out = counts.get(`${root}>${nextRoot}`) ?? 0;

      let protectedCycleStep = false;
      let outOfOrderCycleChord = false;
      if (cycle) {
        const previousIndex = cycle.roots.indexOf(previousRoot);
        const chordIndex = cycle.roots.indexOf(root);
        const nextIndex = cycle.roots.indexOf(nextRoot);
        if (previousIndex >= 0 && chordIndex >= 0 && nextIndex >= 0) {
          const expectedChord = (previousIndex + 1) % cycle.roots.length;
          protectedCycleStep =
            chordIndex === expectedChord &&
            nextIndex === (chordIndex + 1) % cycle.roots.length &&
            change.chord === cycle.chords[chordIndex];
          outOfOrderCycleChord =
            chordIndex !== expectedChord && nextIndex === expectedChord;
        }
      }
      if (protectedCycleStep) continue;

      const weak = (change.confidence ?? 1) < 0.025;
      const unsupportedDetour =
        direct >= 3 &&
        direct >= Math.min(into, out) + 2 &&
        (weak || (hold <= 0.75 && (change.confidence ?? 0) < 0.05));
      if (
        rareReturnDetour ||
        (outOfOrderCycleChord && hold <= 2.25 && (change.confidence ?? 0) < 0.05) ||
        unsupportedDetour
      ) {
        stable.splice(index, 1);
        changed = true;
        break;
      }
    }
  }
  return stable.filter(
    (change, index, all) =>
      index === 0 || change.chord !== all[index - 1].chord,
  );
}

export function completeRepeatedMinorProgression(
  timeline,
  duration,
  skill,
  key = "",
) {
  if (skill !== "Beginner") return timeline;
  const cycle = repeatingPopCycle(timeline, key);
  if (!cycle) return timeline;

  const sequentialHolds = [];
  for (let index = 0; index < timeline.length - 1; index += 1) {
    const currentIndex = cycle.roots.indexOf(chordRoot(timeline[index].chord));
    const nextIndex = cycle.roots.indexOf(chordRoot(timeline[index + 1].chord));
    const hold = timeline[index + 1].time - timeline[index].time;
    if (
      currentIndex >= 0 &&
      nextIndex === (currentIndex + 1) % cycle.roots.length &&
      hold >= 0.35 &&
      hold <= 6
    ) {
      sequentialHolds.push(hold);
    }
  }
  sequentialHolds.sort((left, right) => left - right);
  const typicalStep = sequentialHolds.length
    ? sequentialHolds[Math.floor(sequentialHolds.length / 2)]
    : 1;

  const completed = [];
  for (let index = 0; index < timeline.length; index += 1) {
    const change = timeline[index];
    const next = timeline[index + 1];
    completed.push(change);
    if (!next) continue;

    const currentIndex = cycle.roots.indexOf(chordRoot(change.chord));
    const nextIndex = cycle.roots.indexOf(chordRoot(next.chord));
    if (currentIndex < 0 || nextIndex < 0) continue;
    const steps = (nextIndex - currentIndex + cycle.roots.length) %
      cycle.roots.length;
    if (steps <= 1) continue;

    const gap = next.time - change.time;
    // A chroma frame is 0.75 seconds wide, so a real one-beat chord can be
    // absent even when the two surrounding detected changes are only about a
    // second apart. Once the same four-chord cycle is strongly established,
    // use its expected order to restore that low-confidence step. This is the
    // exact Wake Me Up case where D vanished between G and A.
    const minimumInferredHold = Math.max(
      0.32,
      Math.min(0.55, typicalStep * 0.42),
    );
    if (gap < steps * minimumInferredHold || next.time > duration) continue;
    for (let offset = 1; offset < steps; offset += 1) {
      const time = change.time + (gap * offset) / steps;
      completed.push({
        chord: cycle.chords[(currentIndex + offset) % cycle.chords.length],
        time,
        alignmentTime: time + CHORD_ALIGNMENT_CENTER_SECONDS,
        confidence: 0,
        inferred: true,
      });
    }
  }
  return completed;
}

export function alignRepeatedMinorProgression(
  timeline,
  duration,
  skill,
  key = "",
) {
  if (skill !== "Beginner") return timeline;
  const cycle = repeatingPopCycle(timeline, key);
  if (!cycle) return timeline;
  const sequentialHolds = timeline
    .flatMap((change, index) => {
      const next = timeline[index + 1];
      if (!next) return [];
      const currentIndex = cycle.roots.indexOf(chordRoot(change.chord));
      const nextIndex = cycle.roots.indexOf(chordRoot(next.chord));
      const hold = next.time - change.time;
      return currentIndex >= 0 &&
          nextIndex === (currentIndex + 1) % cycle.roots.length &&
          hold >= 0.35 &&
          hold <= 6
        ? [hold]
        : [];
    })
    .sort((left, right) => left - right);
  if (!sequentialHolds.length) return timeline;
  const typicalStep = sequentialHolds[Math.floor(sequentialHolds.length / 2)];
  // Window phase is rate-dependent. With fast one-beat changes, the chord
  // onset is at the leading edge of the 0.75s chroma window; long held
  // changes are best represented near its center. This bounded correction is
  // derived once from the song's repeated grid and applied to absolute times,
  // so it cannot accumulate drift. It gives Wake Me Up roughly 0s and
  // Shivers +0.375s, retaining Bm/heart and G/tastes instead of moving them to
  // the beginning of each phrase.
  const phaseOffset = Math.max(
    0,
    Math.min(CHORD_ALIGNMENT_CENTER_SECONDS, typicalStep * 0.2 - 0.2),
  );
  return timeline.map((change) =>
    cycle.roots.includes(chordRoot(change.chord))
      ? {
          ...change,
          alignmentTime: Math.max(
            0,
            Math.min(duration, change.time + phaseOffset),
          ),
          alignmentOffset: phaseOffset,
          alignmentSource: change.inferred ? "progression-grid" : "audio-window",
        }
      : change
  );
}

export function refineRelativeKey(key, timeline, duration) {
  const [keyName, mode] = key.split(" ");
  const root = PITCHES.indexOf(keyName);
  if (root < 0 || !["major", "minor"].includes(mode)) return key;
  const relativeMode = mode === "minor" ? "major" : "minor";
  const relativeRoot =
    PITCHES[(root + (mode === "minor" ? 3 : 9)) % 12];

  const durationFor = (targetRoot, family) => {
    let total = 0;
    let occurrences = 0;
    for (let index = 0; index < timeline.length; index += 1) {
      const change = timeline[index];
      const stateRoot = chordRoot(change.chord);
      const suffix = change.chord.slice(stateRoot.length);
      const stateFamily =
        suffix.startsWith("m") && !suffix.startsWith("maj")
          ? "minor"
          : suffix.includes("sus")
            ? "suspended"
            : "major";
      if (stateRoot === targetRoot && stateFamily === family) {
        total += (timeline[index + 1]?.time ?? duration) - change.time;
        occurrences += 1;
      }
    }
    return { total, occurrences };
  };

  const current = durationFor(keyName, mode);
  const relative = durationFor(relativeRoot, relativeMode);
  const counts = transitionCounts(timeline);
  const dominantInto = (tonicName) => {
    const tonicIndex = PITCHES.indexOf(tonicName);
    if (tonicIndex < 0) return 0;
    const dominantName = PITCHES[(tonicIndex + 7) % 12];
    return counts.get(`${dominantName}>${tonicName}`) ?? 0;
  };
  const currentCadence = dominantInto(keyName);
  const relativeCadence = dominantInto(relativeRoot);
  const cadenceSupportsRelative =
    relativeCadence >= currentCadence + 2 ||
    (relativeCadence === 0 && currentCadence === 0);
  return relative.occurrences >= Math.max(3, current.occurrences) &&
      relative.total > current.total * 1.02 &&
      cadenceSupportsRelative
    ? `${relativeRoot} ${relativeMode}`
    : key;
}

function refineDominantSevenths(timeline, duration, key, skill) {
  if (skill !== "Beginner") return timeline;
  const [keyName] = key.split(" ");
  const keyRoot = PITCHES.indexOf(keyName);
  if (keyRoot < 0) return timeline;
  const dominantName = PITCHES[(keyRoot + 7) % 12];
  const tonicName = PITCHES[keyRoot];
  const simplified = timeline
    .map((change, index) => {
      if (!change.chord.endsWith("7")) return change;
      const nextDifferentRoot = timeline
        .slice(index + 1)
        .find((candidate) => chordRoot(candidate.chord) !== chordRoot(change.chord));
      const resolvesToTonic =
        chordRoot(change.chord) === dominantName &&
        chordRoot(nextDifferentRoot?.chord ?? "") === tonicName;
      return resolvesToTonic
        ? change
        : { ...change, chord: chordRoot(change.chord) };
    })
    .filter(
      (change, index, all) =>
        index === 0 || change.chord !== all[index - 1].chord,
    );

  const refined = [];
  for (let index = 0; index < simplified.length; index += 1) {
    const change = simplified[index];
    const next = simplified[index + 1];
    refined.push(change);
    const hold = (next?.time ?? duration) - change.time;
    if (
      change.chord === dominantName &&
      next?.chord === tonicName &&
      hold >= 4.5
    ) {
      // A long V resolving to I often adds the seventh only in its final bar.
      // Splitting that last beat preserves beginner-friendly E for most of the
      // hold while retaining reference-sheet changes such as E → E7 → A.
      refined.push({
        chord: `${dominantName}7`,
        time: Math.max(change.time + 1, next.time - 3.5),
      });
    }
  }
  return refined;
}

function keyCompatibility(state, key, skill) {
  const [keyName, mode] = key.split(" ");
  const keyRoot = PITCHES.indexOf(keyName);
  if (keyRoot < 0) return 0;
  const degree = (state.root - keyRoot + 12) % 12;
  const expected =
    (KEY_CHORD_FAMILIES[mode] ?? KEY_CHORD_FAMILIES.major)[degree];
  const family = chordFamily(state);
  const strength =
    skill === "Beginner" ? 1 : skill === "Intermediate" ? 0.72 : 0.42;
  if (!expected) return -0.012 * strength;
  if (family === "suspended") return 0.014 * strength;
  if (
    skill === "Beginner" &&
    expected.includes(family)
  ) {
    return BEGINNER_POP_DEGREES[mode]?.has(degree) ? 0.04 : -0.018;
  }
  return expected.includes(family)
    ? 0.018 * strength
    : -0.045 * strength;
}

export function detectChordTimeline(
  audio,
  duration,
  skill,
  { includeFrames = false } = {},
) {
  const segmentSeconds = 0.75;
  const frameHopSeconds = 0.375;
  const states = buildChordStates(skill);
  const frames = [];
  const overallChroma = new Float64Array(12);

  for (let time = 0; time < duration; time += frameHopSeconds) {
    const { chroma, bassChroma } = segmentChroma(
      audio,
      time,
      segmentSeconds,
    );
    for (let pitch = 0; pitch < 12; pitch += 1) {
      overallChroma[pitch] += chroma[pitch];
    }
    frames.push({
      time,
      emissions: states.map((state) =>
        scoreChord(chroma, bassChroma, state),
      ),
    });
  }

  if (!frames.length) {
    return { timeline: [{ chord: "C", time: 0 }], key: "C major" };
  }

  const key = estimateKey(overallChroma);
  for (const frame of frames) {
    for (let stateIndex = 0; stateIndex < states.length; stateIndex += 1) {
      frame.emissions[stateIndex] += keyCompatibility(
        states[stateIndex],
        key,
        skill,
      );
    }
  }

  // The previous penalty was larger than most real emission differences, so
  // the path often stayed on one chord through an entire verse. This still
  // rejects isolated noisy frames while allowing one- and two-beat changes.
  const transitionPenalty = skill === "Beginner" ? 0.032 : 0.027;
  let previousScores = [...frames[0].emissions];
  const backPointers = [];

  for (let frameIndex = 1; frameIndex < frames.length; frameIndex += 1) {
    let globalBestIndex = 0;
    for (let state = 1; state < previousScores.length; state += 1) {
      if (previousScores[state] > previousScores[globalBestIndex]) {
        globalBestIndex = state;
      }
    }
    const nextScores = new Array(states.length);
    const frameBackPointers = new Array(states.length);
    for (let state = 0; state < states.length; state += 1) {
      const stayScore = previousScores[state];
      const changeScore = previousScores[globalBestIndex] - transitionPenalty;
      const cameFrom = stayScore >= changeScore ? state : globalBestIndex;
      nextScores[state] = frames[frameIndex].emissions[state] +
        Math.max(stayScore, changeScore);
      frameBackPointers[state] = cameFrom;
    }
    previousScores = nextScores;
    backPointers.push(frameBackPointers);
  }

  let stateIndex = previousScores.indexOf(Math.max(...previousScores));
  const statePath = new Array(frames.length);
  statePath[frames.length - 1] = stateIndex;
  for (let frameIndex = frames.length - 1; frameIndex > 0; frameIndex -= 1) {
    stateIndex = backPointers[frameIndex - 1][stateIndex];
    statePath[frameIndex - 1] = stateIndex;
  }

  const timeline = [];
  for (let frameIndex = 0; frameIndex < statePath.length; frameIndex += 1) {
    const chord = states[statePath[frameIndex]].name;
    if (!timeline.length || timeline.at(-1).chord !== chord) {
      const selectedScore = frames[frameIndex].emissions[statePath[frameIndex]];
      const alternativeScore = Math.max(
        ...frames[frameIndex].emissions.filter(
          (_, state) => state !== statePath[frameIndex],
        ),
      );
      timeline.push({
        chord,
        time: frames[frameIndex].time,
        alignmentTime:
          frames[frameIndex].time + CHORD_ALIGNMENT_CENTER_SECONDS,
        confidence: selectedScore - alternativeScore,
      });
    }
  }

  const stabilized = stabilizeChordTimeline(timeline, duration, skill, key);
  const workingKey = refineRelativeKey(key, stabilized, duration);
  const constrained = constrainMinorPopVocabulary(
    stabilized,
    duration,
    skill,
    workingKey,
  );
  const denoised = refineRepeatedProgression(
    constrained,
    duration,
    skill,
    workingKey,
  );
  const pruned = constrainMinorPopVocabulary(
    denoised,
    duration,
    skill,
    workingKey,
  );
  const completed = completeRepeatedMinorProgression(
    pruned,
    duration,
    skill,
    workingKey,
  );
  const aligned = alignRepeatedMinorProgression(
    completed,
    duration,
    skill,
    workingKey,
  );
  const refinedKey = refineRelativeKey(workingKey, aligned, duration);
  const result = {
    timeline: refineDominantSevenths(
      aligned,
      duration,
      refinedKey,
      skill,
    ),
    key: refinedKey,
  };
  if (includeFrames) {
    result.frameCandidates = frames.map((frame) => ({
      time: frame.time,
      candidates: frame.emissions
        .map((score, index) => ({
          chord: states[index].name,
          score,
        }))
        .sort((left, right) => right.score - left.score)
        .slice(0, 6),
    }));
  }
  return result;
}

export function stabilizeChordTimeline(timeline, duration, skill, key = "") {
  const minimumHold =
    skill === "Beginner" ? 0.75 : skill === "Intermediate" ? 0.7 : 0.45;
  const [keyName, keyMode] = key.split(" ");
  const keyRoot = PITCHES.indexOf(keyName);
  const beginnerTimeline =
    skill === "Beginner" && keyMode === "minor" && keyRoot >= 0
      ? timeline.map((change, index) => {
          const nextTime = timeline[index + 1]?.time ?? duration;
          const rootName = change.chord.match(/^[A-G]#?/)?.[0];
          const root = PITCHES.indexOf(rootName);
          const isMinor =
            change.chord.endsWith("m") && !change.chord.endsWith("dim");
          // A brief vocal note can make the minor iv look stronger than the
          // sustained tonic underneath it. Consolidating only short iv runs
          // prevents that common false switch without hiding a real phrase.
          if (
            isMinor &&
            root >= 0 &&
            (root - keyRoot + 12) % 12 === 5 &&
            nextTime - change.time <= 1.5
          ) {
            return { ...change, chord: `${keyName}m` };
          }
          return change;
        })
      : timeline;
  const stable = beginnerTimeline
    .filter((change) => change?.chord && Number.isFinite(change.time))
    .map((change) => ({
      chord: change.chord,
      time: Math.max(0, Math.min(duration, change.time)),
      confidence: change.confidence,
      alignmentTime: change.alignmentTime,
    }))
    .sort((left, right) => left.time - right.time)
    .filter(
      (change, index, all) =>
        index === 0 || change.chord !== all[index - 1].chord,
    );

  let changed = true;
  while (changed && stable.length > 1) {
    changed = false;
    for (let index = 0; index < stable.length; index += 1) {
      const start = stable[index].time;
      const end = stable[index + 1]?.time ?? duration;
      const previous = stable[index - 1];
      const next = stable[index + 1];
      const root = PITCHES.indexOf(chordRoot(stable[index].chord));
      const previousRoot = PITCHES.indexOf(chordRoot(previous?.chord ?? ""));
      const nextRoot = PITCHES.indexOf(chordRoot(next?.chord ?? ""));
      const isCadentialPassingChord =
        skill === "Beginner" &&
        keyRoot >= 0 &&
        end - start >= 0.3 &&
        (root - keyRoot + 12) % 12 === 5 &&
        (previousRoot - keyRoot + 12) % 12 === 7 &&
        (nextRoot - keyRoot + 12) % 12 === 0;
      const isWeakMinimumHold =
        previous &&
        next &&
        !isCadentialPassingChord &&
        end - start <= minimumHold + 0.01 &&
        (stable[index].confidence ?? 1) < 0.04;
      if (isWeakMinimumHold) {
        stable.splice(index, 1);
        if (
          index > 0 &&
          stable[index] &&
          stable[index - 1].chord === stable[index].chord
        ) {
          stable.splice(index, 1);
        }
        changed = true;
        break;
      }
      if (end - start >= minimumHold) continue;

      if (isCadentialPassingChord) {
        if (
          end - start < 0.6 &&
          !Number.isFinite(stable[index].alignmentTime)
        ) {
          stable[index].alignmentTime =
            start + CHORD_ALIGNMENT_CENTER_SECONDS;
        }
        continue;
      }
      if (!previous && next) next.time = start;
      else if (previous && next && previous.chord !== next.chord) {
        const previousStart = stable[index - 1].time;
        const nextEnd = stable[index + 2]?.time ?? duration;
        if (nextEnd - next.time > start - previousStart) next.time = start;
      }
      stable.splice(index, 1);
      if (
        index > 0 &&
        stable[index] &&
        stable[index - 1].chord === stable[index].chord
      ) {
        stable.splice(index, 1);
      }
      changed = true;
      break;
    }
  }
  return stable;
}

function normalizedWords(text, chunks) {
  if (chunks?.length) {
    return chunks.flatMap((chunk, chunkIndex) => {
      const rawText = String(chunk.text ?? "");
      const cleanedText = cleanTranscript(rawText);
      const words = cleanedText.split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      const start = chunk.timestamp?.[0] ?? 0;
      const end = chunk.timestamp?.[1] ?? start + Math.max(1, words.length * 0.4);
      const firstWordAt = rawText
        .toLocaleLowerCase()
        .indexOf(words[0].toLocaleLowerCase());
      const lastWordAt = rawText
        .toLocaleLowerCase()
        .lastIndexOf(words.at(-1).toLocaleLowerCase());
      const effectiveStart =
        firstWordAt > 0
          ? start + ((end - start) * firstWordAt) / Math.max(1, rawText.length)
          : start;
      const effectiveEnd =
        lastWordAt >= 0
          ? start +
            ((end - start) * (lastWordAt + words.at(-1).length)) /
              Math.max(1, rawText.length)
          : end;
      return words.map((word, index) => ({
        text: word,
        group: chunk.group ?? chunkIndex,
        precise: Number.isFinite(Number(chunk.probability)),
        start:
          effectiveStart +
          ((effectiveEnd - effectiveStart) * index) / Math.max(1, words.length),
        end:
          effectiveStart +
          ((effectiveEnd - effectiveStart) * (index + 1)) /
            Math.max(1, words.length),
      }));
    });
  }
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word, index, words) => ({
      text: word,
      group: Math.floor(index / 8),
      precise: false,
      start: index * (180 / Math.max(1, words.length)),
      end: (index + 1) * (180 / Math.max(1, words.length)),
    }));
}

function groupTimedWords(words) {
  const groups = [];
  let current = [];
  for (const word of words) {
    const cueChanged =
      current.length > 0 && word.group !== current[0].group;
    if (cueChanged || current.length >= 14) {
      groups.push(current);
      current = [];
    }
    current.push(word);
  }
  if (current.length) groups.push(current);
  return groups;
}

function fastRepeatedProgressionGrouping(words, chordTimeline, key) {
  const fallbackGroups = groupTimedWords(words);
  const fallback = {
    groups: fallbackGroups,
    anchors: new Map(),
  };
  const cycle = repeatingPopCycle(chordTimeline, key);
  if (!cycle) return fallback;

  const sequentialHolds = chordTimeline.flatMap((change, index) => {
    const next = chordTimeline[index + 1];
    if (!next) return [];
    const currentIndex = cycle.roots.indexOf(chordRoot(change.chord));
    const nextIndex = cycle.roots.indexOf(chordRoot(next.chord));
    const hold = next.time - change.time;
    return currentIndex >= 0 &&
        nextIndex === (currentIndex + 1) % cycle.roots.length &&
        hold >= 0.35 &&
        hold <= 2
      ? [hold]
      : [];
  }).sort((left, right) => left - right);
  const tonicChanges = chordTimeline.filter(
    (change) => chordRoot(change.chord) === cycle.roots[0],
  );
  const tonicDerivedSteps = tonicChanges
    .flatMap((change, index) => {
      const next = tonicChanges[index + 1];
      if (!next) return [];
      const step = (next.time - change.time) / cycle.roots.length;
      return step >= 0.35 && step <= 2 ? [step] : [];
    })
    .sort((left, right) => left - right);
  const timingEvidence = sequentialHolds.length >= 8
    ? sequentialHolds
    : tonicDerivedSteps;
  if (timingEvidence.length < 4) return fallback;
  const typicalStep = timingEvidence[Math.floor(timingEvidence.length / 2)];
  // Fast four-chord pop loops such as Wake Me Up fit one complete harmonic
  // cycle into each lyric row. Whisper's phrase groups are not stable enough
  // to preserve those rows: a fresh run can split at ten words or merge two
  // sentences. Slow loops (for example Shivers, where one chord spans a lyric
  // row) deliberately stay on the regular transcription grouping path.
  if (typicalStep > 1.6) return fallback;

  if (tonicChanges.length < 4) return fallback;

  const phraseCandidates = words.flatMap((word, index) => {
    const previous = words[index - 1];
    const groupChanged = Boolean(previous && word.group !== previous.group);
    const afterSentence = Boolean(previous && /[.!?]["')\]]?$/.test(previous.text));
    const afterClause = Boolean(previous && /[,;:]["')\]]?$/.test(previous.text));
    const beginsFirstPersonPhrase = Boolean(
      previous &&
      /^I$/i.test(word.text.replace(/[^A-Za-z]/g, "")) &&
      /^(?:can't|hope|tried|wish)$/i.test(
        String(words[index + 1]?.text ?? "").replace(/[^A-Za-z']/g, ""),
      ),
    );
    const beginsCapitalPhrase = Boolean(
      previous &&
      /^[A-Z]/.test(word.text) &&
      /^(?:All|And|But|Guided|Hope|Life'?s|Not|So|They|Well|When|Wish)$/.test(
        word.text.replace(/[^A-Za-z']/g, ""),
      ),
    );
    const gap = previous ? Math.max(0, word.start - previous.end) : 0;
    if (
      index !== 0 &&
      !groupChanged &&
      !afterSentence &&
      !afterClause &&
      !beginsFirstPersonPhrase &&
      !beginsCapitalPhrase &&
      gap < 0.42
    ) {
      return [];
    }
    return [{
      index,
      groupChanged,
      afterSentence,
      afterClause,
      beginsFirstPersonPhrase,
      beginsCapitalPhrase,
      gap,
    }];
  });

  const matchedStarts = [];
  let previousWordIndex = -1;
  for (const tonic of tonicChanges) {
    const target = tonic.alignmentTime ?? tonic.time;
    const nearby = phraseCandidates
      .filter(
        (candidate) =>
          candidate.index > previousWordIndex &&
          Math.abs(words[candidate.index].start - target) <= 1.85,
      )
      .map((candidate) => ({
        ...candidate,
        score:
          Math.abs(words[candidate.index].start - target) -
          Number(candidate.afterSentence) * 0.95 -
          Number(candidate.beginsFirstPersonPhrase) * 1.05 -
          Number(candidate.beginsCapitalPhrase) * 1.05 -
          Number(words[candidate.index].start <= target) * 0.16 -
          Number(candidate.groupChanged) * 0.18 -
          Number(candidate.afterClause) * 0.12 -
          Number(candidate.gap >= 0.42) * 0.14,
      }))
      .sort((left, right) => left.score - right.score);
    const best = nearby[0];
    if (!best) continue;
    matchedStarts.push({
      wordIndex: best.index,
      change: tonic,
    });
    previousWordIndex = best.index;
  }
  // Music-video dialogue or a long instrumental passage can make the audio
  // detector lose the first tonic when vocals return. A clearly new vocal
  // section after a long gap is safer than carrying the preceding chord into
  // the next verse, so restart the already-established cycle at that phrase.
  for (const candidate of phraseCandidates.filter(({ gap }) => gap >= 4)) {
    if (matchedStarts.some(({ wordIndex }) => wordIndex === candidate.index)) {
      continue;
    }
    matchedStarts.push({
      wordIndex: candidate.index,
      change: {
        chord: cycle.chords[0],
        time: words[candidate.index].start,
        alignmentTime: words[candidate.index].start,
        inferred: true,
        syntheticSectionRestart: true,
      },
    });
  }
  matchedStarts.sort((left, right) => left.wordIndex - right.wordIndex);
  const cycleDuration = typicalStep * cycle.roots.length;
  const inferredCycleStarts = [];
  for (let index = 0; index < matchedStarts.length - 1; index += 1) {
    const left = matchedStarts[index];
    const right = matchedStarts[index + 1];
    const leftTime = left.change.alignmentTime ?? left.change.time;
    const rightTime = right.change.alignmentTime ?? right.change.time;
    for (
      let expected = leftTime + cycleDuration;
      expected < rightTime - cycleDuration * 0.55;
      expected += cycleDuration
    ) {
      const candidate = phraseCandidates
        .filter(
          (option) =>
            option.index > left.wordIndex &&
            option.index < right.wordIndex &&
            !matchedStarts.some(({ wordIndex }) => wordIndex === option.index) &&
            !inferredCycleStarts.some(
              ({ wordIndex }) => wordIndex === option.index,
            ) &&
            Math.abs(words[option.index].start - expected) <= 1.85,
        )
        .sort(
          (first, second) =>
            Math.abs(words[first.index].start - expected) -
            Math.abs(words[second.index].start - expected),
        )[0];
      if (!candidate) continue;
      inferredCycleStarts.push({
        wordIndex: candidate.index,
        change: {
          chord: cycle.chords[0],
          time: expected,
          alignmentTime: expected,
          inferred: true,
          syntheticSectionRestart: true,
        },
      });
    }
  }
  const finalMatched = matchedStarts.at(-1);
  if (finalMatched) {
    const finalTime =
      finalMatched.change.alignmentTime ?? finalMatched.change.time;
    for (
      let expected = finalTime + cycleDuration;
      expected <= words.at(-1).end + 1.85;
      expected += cycleDuration
    ) {
      const candidate = phraseCandidates
        .filter(
          (option) =>
            option.index > finalMatched.wordIndex &&
            !matchedStarts.some(({ wordIndex }) => wordIndex === option.index) &&
            !inferredCycleStarts.some(
              ({ wordIndex }) => wordIndex === option.index,
            ) &&
            Math.abs(words[option.index].start - expected) <= 1.85,
        )
        .sort(
          (first, second) =>
            Math.abs(words[first.index].start - expected) -
            Math.abs(words[second.index].start - expected),
        )[0];
      if (!candidate) continue;
      inferredCycleStarts.push({
        wordIndex: candidate.index,
        change: {
          chord: cycle.chords[0],
          time: expected,
          alignmentTime: expected,
          inferred: true,
          syntheticSectionRestart: true,
        },
      });
    }
  }
  matchedStarts.push(...inferredCycleStarts);
  matchedStarts.sort((left, right) => left.wordIndex - right.wordIndex);
  if (matchedStarts.length < 4) return fallback;

  const groups = [];
  const anchors = new Map();
  if (matchedStarts[0].wordIndex > 0) {
    groups.push(words.slice(0, matchedStarts[0].wordIndex));
  }
  for (const [matchIndex, match] of matchedStarts.entries()) {
    const nextWordIndex =
      matchedStarts[matchIndex + 1]?.wordIndex ?? words.length;
    if (nextWordIndex <= match.wordIndex) continue;
    const group = words.slice(match.wordIndex, nextWordIndex);
    const lineIndex = groups.length;
    groups.push(group);
    const nextMatchedChange = matchedStarts[matchIndex + 1]?.change;
    anchors.set(lineIndex, {
      cycle,
      startTime: match.change.alignmentTime ?? match.change.time,
      endTime:
        nextMatchedChange?.alignmentTime ??
        nextMatchedChange?.time ??
        group.at(-1).end + typicalStep,
      typicalStep,
      synthetic: Boolean(match.change.syntheticSectionRestart),
    });
  }
  return { groups, anchors };
}

function fastProgressionLineChords(
  lyric,
  group,
  characterStarts,
  chordTimeline,
  progression,
) {
  const { cycle, startTime, endTime, typicalStep, synthetic } = progression;
  const expectedChanges = cycle.chords.map((chord, cycleIndex) => {
    const root = cycle.roots[cycleIndex];
    const detected = synthetic
      ? null
      : chordTimeline.find((change) => {
          const target = change.alignmentTime ?? change.time;
          return (
            target >= startTime - 0.08 &&
            target < endTime - 0.08 &&
            chordRoot(change.chord) === root
          );
        });
    return detected ?? {
      chord,
      time: startTime + cycleIndex * typicalStep,
      alignmentTime: startTime + cycleIndex * typicalStep,
      inferred: true,
    };
  });

  let previousAt = -1;
  return snapChordPositions(
    lyric,
    expectedChanges.map((change, cycleIndex) => {
      if (cycleIndex === 0) {
        previousAt = 0;
        return { chord: cycle.chords[0], at: 0 };
      }
      const target = change.alignmentTime ?? change.time;
      if (target >= group.at(-1).end - 0.05) {
        const at = cycleIndex === cycle.chords.length - 2
          ? characterStarts.at(-1) ?? lyric.length
          : lyric.length;
        previousAt = at;
        return { chord: cycle.chords[cycleIndex], at };
      }
      const localWordIndex = nearestTimedWordIndex(group, target);
      let at = characterStarts[localWordIndex] ?? lyric.length;
      if (at <= previousAt && previousAt < lyric.length) {
        at = characterStarts.find((candidate) => candidate > previousAt) ??
          lyric.length;
      }
      previousAt = at;
      return {
        chord: cycle.chords[cycleIndex],
        at,
      };
    }),
  );
}

function formatTimedWords(words) {
  let lyric = "";
  const characterStarts = [];
  for (const word of words) {
    if (lyric && !/^[,.!?;:]/.test(word.text)) lyric += " ";
    characterStarts.push(lyric.length);
    lyric += word.text;
  }
  return { lyric, characterStarts };
}

function nearestTimedWordIndex(words, targetTime) {
  const distanceToWord = (word) => {
    if (targetTime < word.start) return word.start - targetTime;
    if (targetTime > word.end) return targetTime - word.end;
    return 0;
  };
  let nearest = 0;
  for (let index = 1; index < words.length; index += 1) {
    const candidateDistance = distanceToWord(words[index]);
    const nearestDistance = distanceToWord(words[nearest]);
    if (candidateDistance < nearestDistance) {
      nearest = index;
    } else if (
      words[index].group !== words[index - 1].group &&
      targetTime < words[index].start &&
      targetTime >= words[index - 1].end - 0.18 &&
      candidateDistance <= nearestDistance + 0.25
    ) {
      // Whisper timestamps and chroma windows can disagree by roughly one
      // analysis hop. Favor the incoming phrase only when the change is at the
      // actual boundary. An earlier implementation allowed a 0.75 second
      // look-ahead even while the target sat inside the preceding word, which
      // progressively pushed otherwise valid changes into the following row.
      nearest = index;
    }
  }
  return nearest;
}

const NON_VOCAL_CUE =
  /\b(?:applause|audience|bang|birds|cheering|clapping|crowd|door|drums|explosion|footsteps|glass|instrumental|laughter|music|phone|piano|ringing|shattering|siren|sound effect|thunder|whistling|wind)\b/i;

export function cleanTranscript(text) {
  return text
    .replace(/\[[^\]]{1,100}\]|\{[^}]{1,100}\}/g, " ")
    .replace(/\(([^)]{1,100})\)/g, (match, cue) =>
      NON_VOCAL_CUE.test(cue) ? " " : match,
    )
    .replace(/[♪♫♬♩🎵🎶]+/gu, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/\b(all most)\b/gi, (match) =>
      match[0] === "A" ? "Almost" : "almost",
    )
    .replace(/\b(some thing)\b/gi, (match) =>
      match[0] === "S" ? "Something" : "something",
    )
    .replace(/\b(every thing)\b/gi, (match) =>
      match[0] === "E" ? "Everything" : "everything",
    )
    .replace(/\b(any one)\b/gi, (match) =>
      match[0] === "A" ? "Anyone" : "anyone",
    )
    .replace(/\b(to gether)\b/gi, (match) =>
      match[0] === "T" ? "Together" : "together",
    )
    .replace(/\bminor'?s lady\b/gi, "miner's lady")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function snapChordPositions(lyric, changes) {
  const wordStarts = [...lyric.matchAll(/\S+/g)]
    .map((match) => match.index ?? 0)
    .filter((at, index, starts) => index === 0 || at !== starts[index - 1]);
  if (!wordStarts.length) return [];

  const snapped = [];
  for (const change of changes) {
    const rawAt = Math.max(0, Math.min(change.at, lyric.length));
    // A progression can change after the final sung syllable while the band
    // keeps playing. Preserve that end-of-line position instead of snapping
    // the chord backward onto the last word (or dropping it in a silent gap).
    const at = rawAt === lyric.length
      ? lyric.length
      : wordStarts.reduce((nearest, candidate) =>
          Math.abs(candidate - rawAt) < Math.abs(nearest - rawAt)
            ? candidate
            : nearest,
        );
    const next = { chord: change.chord, at };
    if (snapped.at(-1)?.at === at && at !== lyric.length) {
      // When two changes land on the same word, the later (incoming) chord is
      // the one the player needs to see.
      snapped[snapped.length - 1] = next;
    } else {
      // Multiple changes during the rest after a lyric line are a playable
      // turnaround, not a collision. Keep each one (for example D then A at
      // the end of a Wake Me Up verse row).
      snapped.push(next);
    }
  }
  return snapped.filter(
    (change, index, all) =>
      index === 0 || change.chord !== all[index - 1].chord,
  );
}

export function buildSections(text, chunks, chordTimeline, key = "") {
  const cleanedText = cleanTranscript(text);
  const words = normalizedWords(cleanedText, chunks);
  if (!words.length) {
    return [
      {
        label: "Instrumental",
        lines: [
          {
            lyric: "[No clear vocal line detected]",
            chords: [{ chord: chordTimeline[0]?.chord ?? "C", at: 0 }],
          },
        ],
      },
    ];
  }

  const firstWordStart = words[0].start;
  const lastWordEnd = words.at(-1).end;
  const progressionGrouping = fastRepeatedProgressionGrouping(
    words,
    chordTimeline,
    key,
  );
  const wordGroups = progressionGrouping.groups;
  const wordLineIndexes = [];
  const wordLocalIndexes = [];
  let mappedWordIndex = 0;
  wordGroups.forEach((group, lineIndex) => {
    group.forEach((_, localIndex) => {
      wordLineIndexes[mappedWordIndex] = lineIndex;
      wordLocalIndexes[mappedWordIndex] = localIndex;
      mappedWordIndex += 1;
    });
  });
  let activeAtStart =
    chordTimeline
      .filter(
        (change) => change.time <= firstWordStart + CHORD_LEAD_SECONDS,
      )
      .at(-1) ?? chordTimeline[0];
  const [keyRoot, keyMode] = key.split(" ");
  const activeRoot = chordRoot(activeAtStart?.chord ?? "");
  const activeIsMinor = /m(?!aj)/.test(
    String(activeAtStart?.chord ?? "").slice(activeRoot.length),
  );
  const incomingAtStart = chordTimeline.find(
    (change) => change.time > firstWordStart + CHORD_LEAD_SECONDS,
  );
  const incomingRoot = chordRoot(incomingAtStart?.chord ?? "");
  const incomingIsMinor = /m(?!aj)/.test(
    String(incomingAtStart?.chord ?? "").slice(incomingRoot.length),
  );
  const incomingTarget =
    incomingAtStart?.alignmentTime ?? incomingAtStart?.time ?? Infinity;
  const incomingIsTonic =
    incomingRoot === keyRoot &&
    ((keyMode === "minor" && incomingIsMinor) ||
      (keyMode === "major" && !incomingIsMinor));
  const activeIsTonic =
    activeRoot === keyRoot &&
    ((keyMode === "minor" && activeIsMinor) ||
      (keyMode === "major" && !activeIsMinor));
  const suppressFirstLineIntroChord = Boolean(
    activeAtStart &&
    incomingAtStart &&
    incomingIsTonic &&
    !activeIsTonic &&
    firstWordStart - activeAtStart.time >= 3 &&
    incomingTarget - firstWordStart <= 2.15
  );
  if (suppressFirstLineIntroChord) {
    // A vocal pickup can begin over the tail of an instrumental turnaround.
    // Do not print that old instrumental chord at the first lyric word and do
    // not pull the incoming tonic forward either. Its absolute audio time will
    // place it on the actual word (Bm on "heart" in Shivers).
    activeAtStart = null;
  }
  const timedChanges = chordTimeline.filter(
    (change) => {
      const targetTime = change.alignmentTime ?? change.time;
      return (
        targetTime > firstWordStart + CHORD_LEAD_SECONDS + 0.05 &&
        targetTime <= lastWordEnd + CHORD_LEAD_SECONDS
      );
    },
  );
  const chordAnchors = new Map();
  const trailingChordAnchors = new Map();
  let previousChord = "";
  const anchorChanges = [
    ...(activeAtStart
      ? [{ chord: activeAtStart.chord, time: firstWordStart }]
      : []),
    ...timedChanges,
  ];
  for (const [changeIndex, change] of anchorChanges.entries()) {
    if (change.chord === previousChord) continue;
    const targetTime = change.alignmentTime ?? change.time;
    const nextChange = anchorChanges[changeIndex + 1];
    const nextTarget =
      nextChange?.alignmentTime ?? nextChange?.time ?? Infinity;
    const isSyntheticStart = changeIndex === 0 && Boolean(activeAtStart);
    const upcomingWordIndex = words.findIndex(
      (word) => word.start >= targetTime,
    );
    const upcomingWord =
      upcomingWordIndex >= 0 ? words[upcomingWordIndex] : null;
    const precedingWord =
      upcomingWordIndex > 0 ? words[upcomingWordIndex - 1] : null;
    let wordIndex =
      isSyntheticStart
        ? 0
        : nearestTimedWordIndex(
            words,
            targetTime,
          );
    let trailingLineIndex = -1;
    if (!isSyntheticStart) {
      const targetWord = words[wordIndex];
      const distance =
        targetTime < targetWord.start
          ? targetWord.start - targetTime
          : targetTime > targetWord.end
            ? targetTime - targetWord.end
            : 0;
      if (distance > 1.6) continue;

      const changeFallsBetweenLines =
        upcomingWord &&
        precedingWord &&
        targetTime > precedingWord.end &&
        wordLineIndexes[upcomingWordIndex - 1] !==
          wordLineIndexes[upcomingWordIndex];
      if (changeFallsBetweenLines) {
        const distanceFromPrevious = targetTime - precedingWord.end;
        const distanceToUpcoming = upcomingWord.start - targetTime;
        const nextChangeClaimsUpcomingWord =
          nextTarget <= upcomingWord.end + 0.05;
        if (
          distanceFromPrevious <= distanceToUpcoming ||
          nextChangeClaimsUpcomingWord
        ) {
          trailingLineIndex = wordLineIndexes[upcomingWordIndex - 1];
        } else {
          wordIndex = upcomingWordIndex;
        }
      } else if (!upcomingWord && targetTime > words.at(-1).end) {
        trailingLineIndex = wordGroups.length - 1;
      } else {
        const lineIndex = wordLineIndexes[wordIndex];
        const isLastWordInLine =
          wordLocalIndexes[wordIndex] === wordGroups[lineIndex].length - 1;
        const wordDuration = Math.max(0.01, targetWord.end - targetWord.start);
        const wordProgress = (targetTime - targetWord.start) / wordDuration;
        const nextLineFirstWord = wordGroups[lineIndex + 1]?.[0];
        if (
          isLastWordInLine &&
          wordProgress >= 0.88 &&
          (!nextLineFirstWord || nextLineFirstWord.start - targetTime >= 0.2)
        ) {
          trailingLineIndex = lineIndex;
        }
      }
    }
    if (trailingLineIndex >= 0) {
      const trailing = trailingChordAnchors.get(trailingLineIndex) ?? [];
      if (trailing.at(-1) !== change.chord) trailing.push(change.chord);
      trailingChordAnchors.set(trailingLineIndex, trailing);
      previousChord = change.chord;
      continue;
    }
    // A chord can begin just before a caption boundary. Anchoring against the
    // complete timed transcript assigns it to the new phrase once, instead of
    // allowing overlapping line tolerances to print it on the preceding line.
    chordAnchors.set(wordIndex, change.chord);
    previousChord = change.chord;
  }

  const lines = [];
  let globalWordIndex = 0;
  for (const [lineIndex, group] of wordGroups.entries()) {
    const { lyric, characterStarts } = formatTimedWords(group);
    const progression = progressionGrouping.anchors.get(lineIndex);
    let chords = progression
      ? fastProgressionLineChords(
          lyric,
          group,
          characterStarts,
          chordTimeline,
          progression,
        )
      : snapChordPositions(
          lyric,
          [
            ...group.flatMap((_, localWordIndex) => {
              const chord = chordAnchors.get(globalWordIndex + localWordIndex);
              return chord
                ? [{ chord, at: characterStarts[localWordIndex] }]
                : [];
            }),
            ...(trailingChordAnchors.get(lineIndex) ?? []).map((chord) => ({
              chord,
              at: lyric.length,
            })),
          ],
        );
    if (
      (!chords.length || chords[0].at > 0) &&
      group.some((word) => word.precise) &&
      !(lineIndex === 0 && suppressFirstLineIntroChord)
    ) {
      const activeChord =
        chordTimeline
          .filter(
            (change) =>
              (change.alignmentTime ?? change.time) <= group[0].start + 0.15,
          )
          .at(-1)?.chord;
      if (activeChord) {
        chords =
          chords[0]?.chord === activeChord
            ? [{ ...chords[0], at: 0 }, ...chords.slice(1)]
            : [{ chord: activeChord, at: 0 }, ...chords];
      }
    }
    lines.push({ lyric, chords });
    globalWordIndex += group.length;
  }

  const sections = [];
  for (let index = 0; index < lines.length; index += 6) {
    sections.push({
      label: `Part ${String.fromCharCode(65 + Math.floor(index / 6))}`,
      lines: lines.slice(index, index + 6),
    });
  }
  return sections;
}

export async function analyzeAudioFile(
  filePath,
  skill,
  captionChunks,
  {
    includeDebug = false,
    sourceContext = "",
    instrument = "guitar",
    preferCaptionTranscription = false,
  } = {},
) {
  const audio = await decodeAudio(filePath);
  const chordAudio = await decodeChordAudio(filePath, audio);
  const duration = audio.length / SAMPLE_RATE;
  if (!audio.length) throw new Error("No usable audio was found in that source.");
  if (duration > 12 * 60) {
    throw new Error("Choose a song under 12 minutes for reliable local processing.");
  }

  const bpm = estimateTempo(audio);
  const {
    timeline,
    key,
    frameCandidates,
  } = detectChordTimeline(chordAudio, duration, skill, {
    includeFrames: includeDebug,
  });
  let transcription;
  let lyricsSource;
  let captionCorrections = [];
  if (preferCaptionTranscription && captionChunks?.length) {
    transcription = {
      text: captionChunks.map((chunk) => chunk.text).join(" "),
      chunks: captionChunks,
    };
    lyricsSource = "YouTube captions";
  } else {
    try {
      transcription = await transcribeWithWhisperCli(
        filePath,
        sourceContext,
      );
      if (captionChunks?.length) {
        const consensus = mergeCaptionConsensus(
          transcription.chunks,
          captionChunks,
        );
        transcription = {
          text: consensus.chunks.map((chunk) => chunk.text).join(" "),
          chunks: consensus.chunks,
        };
        captionCorrections = consensus.corrections;
      }
      lyricsSource = captionCorrections.length
        ? "Whisper Turbo with local caption consensus"
        : "Whisper Turbo with word timestamps";
    } catch (error) {
      if (captionChunks?.length) {
        console.warn(
          `[fretly] Whisper Turbo unavailable; using timed YouTube captions: ${
            error instanceof Error ? error.message : error
          }`,
        );
        transcription = {
          text: captionChunks.map((chunk) => chunk.text).join(" "),
          chunks: captionChunks,
        };
        lyricsSource = "YouTube captions";
      } else {
        console.warn(
          `[fretly] Whisper Turbo unavailable; using compact fallback: ${
            error instanceof Error ? error.message : error
          }`,
        );
        transcription = await transcribeWithTransformers(audio);
        lyricsSource = "Whisper Small local fallback";
      }
    }
  }
  transcription.chunks = removeDashPrefixedDialogue(
    repairTranscriptPhrases(transcription.chunks ?? []),
  );
  transcription.text = cleanTranscript(
    transcription.chunks.length
      ? transcription.chunks.map((chunk) => chunk.text).join(" ")
      : transcription.text,
  );
  const sections = buildSections(
    transcription.text,
    transcription.chunks,
    timeline,
    key,
  );
  const displayedChords = [
    ...new Set(
      sections.flatMap((section) =>
        section.lines.flatMap((line) =>
          line.chords.map((change) => change.chord),
        ),
      ),
    ),
  ];

  const chords =
    displayedChords.length
      ? displayedChords
      : [...new Set(timeline.map((change) => change.chord))];
  const result = {
    bpm,
    key,
    instrument,
    chords,
    sections,
    transcript: transcription.text,
    lyricsSource,
    duration,
  };
  if (instrument === "bass") {
    result.bassGuide = buildBassGuide(chords, skill, bpm, key);
  }
  if (includeDebug) {
    result.debug = {
      chordTimeline: timeline,
      chordFrameCandidates: frameCandidates ?? [],
      transcriptionChunks: transcription.chunks ?? [],
      captionCorrections,
    };
  }
  return result;
}
