import { spawn } from "node:child_process";
import { pipeline } from "@huggingface/transformers";

const SAMPLE_RATE = 16_000;
const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MODEL_ID = "onnx-community/whisper-small.en";

const CHORD_QUALITIES = {
  Beginner: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
  ],
  Intermediate: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.012 },
    { suffix: "maj7", intervals: [0, 4, 7, 11], penalty: 0.018 },
    { suffix: "m7", intervals: [0, 3, 7, 10], penalty: 0.015 },
    { suffix: "sus2", intervals: [0, 2, 7], penalty: 0.012 },
    { suffix: "sus4", intervals: [0, 5, 7], penalty: 0.012 },
  ],
  Expert: [
    { suffix: "", intervals: [0, 4, 7], penalty: 0 },
    { suffix: "m", intervals: [0, 3, 7], penalty: 0 },
    { suffix: "7", intervals: [0, 4, 7, 10], penalty: 0.008 },
    { suffix: "maj7", intervals: [0, 4, 7, 11], penalty: 0.01 },
    { suffix: "m7", intervals: [0, 3, 7, 10], penalty: 0.01 },
    { suffix: "sus2", intervals: [0, 2, 7], penalty: 0.008 },
    { suffix: "sus4", intervals: [0, 5, 7], penalty: 0.008 },
    { suffix: "6", intervals: [0, 4, 7, 9], penalty: 0.016 },
    { suffix: "m6", intervals: [0, 3, 7, 9], penalty: 0.018 },
    { suffix: "dim", intervals: [0, 3, 6], penalty: 0.022 },
    { suffix: "m7b5", intervals: [0, 3, 6, 10], penalty: 0.024 },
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

let transcriberPromise;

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

async function decodeAudio(filePath) {
  const pcm = await runForBuffer("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    filePath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "f32le",
    "pipe:1",
  ]);
  const samples = new Float32Array(
    pcm.buffer,
    pcm.byteOffset,
    Math.floor(pcm.byteLength / Float32Array.BYTES_PER_ELEMENT),
  );
  return new Float32Array(samples);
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
  let previous = 0;
  let previousPrevious = 0;
  for (let index = 0; index < length; index += 1) {
    const sample = audio[start + index] ?? 0;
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
  const offsets = [0.2, 0.5, 0.8];

  for (const offset of offsets) {
    const center = Math.floor(
      (segmentStart + segmentSeconds * offset) * SAMPLE_RATE,
    );
    const start = Math.max(
      0,
      Math.min(audio.length - windowLength, center - windowLength / 2),
    );
    for (let midi = 40; midi <= 83; midi += 1) {
      const frequency = 440 * 2 ** ((midi - 69) / 12);
      const power = goertzel(audio, start, windowLength, frequency);
      chroma[midi % 12] += Math.log1p(Math.max(0, power));
    }
  }

  const floor = Math.min(...chroma);
  let total = 0;
  for (let index = 0; index < chroma.length; index += 1) {
    chroma[index] = Math.max(0, chroma[index] - floor * 0.55);
    total += chroma[index];
  }
  if (total) {
    for (let index = 0; index < chroma.length; index += 1) {
      chroma[index] /= total;
    }
  }
  return chroma;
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

function scoreChord(chroma, state) {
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
  return (
    inside / Math.sqrt(state.intervals.length) +
    rootStrength * 0.24 -
    outside * 0.13 -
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

export function detectChordTimeline(audio, duration, skill) {
  const segmentSeconds = 1.5;
  const states = buildChordStates(skill);
  const frames = [];
  const overallChroma = new Float64Array(12);

  for (let time = 0; time < duration; time += segmentSeconds) {
    const chroma = segmentChroma(audio, time, segmentSeconds);
    for (let pitch = 0; pitch < 12; pitch += 1) {
      overallChroma[pitch] += chroma[pitch];
    }
    frames.push({
      time,
      emissions: states.map((state) => scoreChord(chroma, state)),
    });
  }

  if (!frames.length) {
    return { timeline: [{ chord: "C", time: 0 }], key: "C major" };
  }

  const transitionPenalty = skill === "Beginner" ? 0.11 : 0.095;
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
      timeline.push({ chord, time: frames[frameIndex].time });
    }
  }

  return { timeline, key: estimateKey(overallChroma) };
}

function normalizedWords(text, chunks) {
  if (chunks?.length) {
    return chunks.flatMap((chunk) => {
      const words = chunk.text.trim().split(/\s+/).filter(Boolean);
      const start = chunk.timestamp?.[0] ?? 0;
      const end = chunk.timestamp?.[1] ?? start + Math.max(1, words.length * 0.4);
      return words.map((word, index) => ({
        text: word,
        start: start + ((end - start) * index) / Math.max(1, words.length),
        end: start + ((end - start) * (index + 1)) / Math.max(1, words.length),
      }));
    });
  }
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word, index, words) => ({
      text: word,
      start: index * (180 / Math.max(1, words.length)),
      end: (index + 1) * (180 / Math.max(1, words.length)),
    }));
}

function cleanTranscript(text) {
  return text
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
    .replace(/\s{2,}/g, " ")
    .trim();
}

function buildSections(text, chunks, chordTimeline) {
  const cleanedText = cleanTranscript(text);
  const cleanedChunks = chunks?.map((chunk) => ({
    ...chunk,
    text: cleanTranscript(chunk.text),
  }));
  const words = normalizedWords(cleanedText, cleanedChunks);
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

  const lines = [];
  for (let index = 0; index < words.length; index += 8) {
    const group = words.slice(index, index + 8);
    const lyric = group
      .map((word) => word.text)
      .join(" ")
      .replace(/\s+([,.!?])/g, "$1");
    const start = group[0].start;
    const end = group.at(-1).end;
    const changes = chordTimeline.filter(
      (change) => change.time >= start && change.time <= end,
    );
    const fallback =
      chordTimeline.filter((change) => change.time <= start).at(-1) ??
      chordTimeline[0];
    const relevant = changes.length ? changes : fallback ? [fallback] : [];
    const chords = relevant.slice(0, 3).map((change) => ({
      chord: change.chord,
      at: Math.round(
        Math.max(
          0,
          Math.min(
            lyric.length - 1,
            ((change.time - start) / Math.max(0.1, end - start)) * lyric.length,
          ),
        ),
      ),
    }));
    lines.push({ lyric, chords });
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

export async function analyzeAudioFile(filePath, skill, captionChunks) {
  const audio = await decodeAudio(filePath);
  const duration = audio.length / SAMPLE_RATE;
  if (!audio.length) throw new Error("No usable audio was found in that source.");
  if (duration > 12 * 60) {
    throw new Error("Choose a song under 12 minutes for reliable local processing.");
  }

  const bpm = estimateTempo(audio);
  const { timeline, key } = detectChordTimeline(audio, duration, skill);
  let transcription;
  if (captionChunks?.length) {
    transcription = {
      text: captionChunks.map((chunk) => chunk.text).join(" "),
      chunks: captionChunks,
    };
  } else {
    const transcriber = await getTranscriber();
    transcription = await transcriber(audio, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
      do_sample: false,
      num_beams: 3,
      repetition_penalty: 1.05,
      no_repeat_ngram_size: 3,
    });
  }
  transcription.text = cleanTranscript(transcription.text);
  const sections = buildSections(
    transcription.text,
    transcription.chunks,
    timeline,
  );

  return {
    bpm,
    key,
    chords: [...new Set(timeline.map((change) => change.chord))],
    sections,
    transcript: transcription.text,
    lyricsSource: captionChunks?.length ? "YouTube captions" : "Whisper Small English",
    duration,
  };
}
