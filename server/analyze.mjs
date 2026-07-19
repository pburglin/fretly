import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { pipeline } from "@huggingface/transformers";
import {
  groupWordTimestampChunks,
  parseWhisperResult,
} from "./transcription.mjs";
import { buildBassGuide } from "./bass.mjs";

const SAMPLE_RATE = 16_000;
const CHORD_LEAD_SECONDS = 0.3;
const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MODEL_ID = "onnx-community/whisper-small.en";

const CHORD_QUALITIES = {
  Beginner: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    // Dominant sevenths such as E7 are common open chords and should not be
    // discarded merely because the player selected the beginner arrangement.
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.042 },
  ],
  Intermediate: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.032 },
    { suffix: "maj7", intervals: [0, 4, 7, 11], penalty: 0.048 },
    { suffix: "m7", intervals: [0, 3, 7, 10], penalty: 0.045 },
    { suffix: "sus2", intervals: [0, 2, 7], penalty: 0.05 },
    { suffix: "sus4", intervals: [0, 5, 7], penalty: 0.05 },
  ],
  Expert: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.018 },
    { suffix: "maj7", intervals: [0, 4, 7, 11], penalty: 0.028 },
    { suffix: "m7", intervals: [0, 3, 7, 10], penalty: 0.026 },
    { suffix: "sus2", intervals: [0, 2, 7], penalty: 0.032 },
    { suffix: "sus4", intervals: [0, 5, 7], penalty: 0.032 },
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
  if (suffix.startsWith("m") && !suffix.startsWith("maj")) return "minor";
  return "major";
}

function chordRoot(chord) {
  return chord.match(/^[A-G](?:#|b)?/)?.[0] ?? "";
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
  const strength =
    skill === "Beginner" ? 1 : skill === "Intermediate" ? 0.72 : 0.42;
  if (!expected) return -0.012 * strength;
  if (
    skill === "Beginner" &&
    expected.includes(chordFamily(state))
  ) {
    return BEGINNER_POP_DEGREES[mode]?.has(degree) ? 0.04 : -0.018;
  }
  return expected.includes(chordFamily(state))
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
        confidence: selectedScore - alternativeScore,
      });
    }
  }

  const result = {
    timeline: refineDominantSevenths(
      stabilizeChordTimeline(timeline, duration, skill, key),
      duration,
      key,
      skill,
    ),
    key,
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
        if (end - start < 0.6) {
          stable[index].alignmentTime = Math.max(0, start - 0.5);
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
      candidateDistance <= nearestDistance + 0.75
    ) {
      // Whisper timestamps and chroma windows can disagree by roughly one
      // analysis hop. Caption events normally begin at a sung phrase, so favor
      // the incoming phrase when it is still musically close; this avoids
      // printing its chord on the final word of the preceding phrase.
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
    const rawAt = Math.max(0, Math.min(change.at, lyric.length - 1));
    const at = wordStarts.reduce((nearest, candidate) =>
      Math.abs(candidate - rawAt) < Math.abs(nearest - rawAt)
        ? candidate
        : nearest,
    );
    const next = { chord: change.chord, at };
    if (snapped.at(-1)?.at === at) {
      // When two changes land on the same word, the later (incoming) chord is
      // the one the player needs to see.
      snapped[snapped.length - 1] = next;
    } else {
      snapped.push(next);
    }
  }
  return snapped.filter(
    (change, index, all) =>
      index === 0 || change.chord !== all[index - 1].chord,
  );
}

export function buildSections(text, chunks, chordTimeline) {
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
  const activeAtStart =
    chordTimeline
      .filter(
        (change) => change.time <= firstWordStart + CHORD_LEAD_SECONDS,
      )
      .at(-1) ?? chordTimeline[0];
  const timedChanges = chordTimeline.filter(
    (change) =>
      change.time > firstWordStart + CHORD_LEAD_SECONDS + 0.05 &&
      change.time <= lastWordEnd + CHORD_LEAD_SECONDS,
  );
  const chordAnchors = new Map();
  let previousChord = "";
  let previousAnchor = -1;
  for (const [changeIndex, change] of [
    ...(activeAtStart
      ? [{ chord: activeAtStart.chord, time: firstWordStart }]
      : []),
    ...timedChanges,
  ].entries()) {
    if (change.chord === previousChord) continue;
    let wordIndex =
      changeIndex === 0
        ? 0
        : nearestTimedWordIndex(
            words,
            change.alignmentTime ?? change.time,
          );
    if (changeIndex > 0) {
      const targetTime = change.alignmentTime ?? change.time;
      const targetWord = words[wordIndex];
      const distance =
        targetTime < targetWord.start
          ? targetWord.start - targetTime
          : targetTime > targetWord.end
            ? targetTime - targetWord.end
            : 0;
      if (distance > 1.6) continue;
      wordIndex = Math.max(wordIndex, previousAnchor + 1);
      if (wordIndex >= words.length) continue;
    }
    // A chord can begin just before a caption boundary. Anchoring against the
    // complete timed transcript assigns it to the new phrase once, instead of
    // allowing overlapping line tolerances to print it on the preceding line.
    chordAnchors.set(wordIndex, change.chord);
    previousChord = change.chord;
    previousAnchor = wordIndex;
  }

  const lines = [];
  let globalWordIndex = 0;
  for (const group of groupTimedWords(words)) {
    const { lyric, characterStarts } = formatTimedWords(group);
    let chords = snapChordPositions(
      lyric,
      group.flatMap((_, localWordIndex) => {
        const chord = chordAnchors.get(globalWordIndex + localWordIndex);
        return chord
          ? [{ chord, at: characterStarts[localWordIndex] }]
          : [];
      }),
    );
    if (
      (!chords.length || chords[0].at > 0) &&
      group.some((word) => word.precise)
    ) {
      const activeChord =
        chordTimeline
          .filter((change) => change.time <= group[0].start + 0.15)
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
  { includeDebug = false, sourceContext = "", instrument = "guitar" } = {},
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
  if (captionChunks?.length) {
    transcription = {
      text: captionChunks.map((chunk) => chunk.text).join(" "),
      chunks: captionChunks,
    };
  } else {
    try {
      transcription = await transcribeWithWhisperCli(
        filePath,
        sourceContext,
      );
    } catch (error) {
      console.warn(
        `[fretly] Whisper Turbo unavailable; using compact fallback: ${
          error instanceof Error ? error.message : error
        }`,
      );
      transcription = await transcribeWithTransformers(audio);
    }
  }
  transcription.text = cleanTranscript(transcription.text);
  const sections = buildSections(
    transcription.text,
    transcription.chunks,
    timeline,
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
    lyricsSource: captionChunks?.length
      ? "YouTube captions"
      : "Whisper Turbo with word timestamps",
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
    };
  }
  return result;
}
