import { spawn } from "node:child_process";
import { pipeline } from "@huggingface/transformers";

const SAMPLE_RATE = 16_000;
const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MODEL_ID = "onnx-community/whisper-tiny";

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
    // Full precision avoids the ONNX qdq/MatMulNBits decoder failure seen in
    // current browser runtimes. The model is downloaded once and cached locally.
    transcriberPromise = pipeline("automatic-speech-recognition", MODEL_ID, {
      device: "cpu",
      dtype: "fp32",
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

function formatChord(root, minor, skill) {
  if (skill === "Beginner") return `${root}${minor ? "m" : ""}`;
  if (skill === "Intermediate") return `${root}${minor ? "m7" : "add9"}`;
  return `${root}${minor ? "m11" : "maj9"}`;
}

function detectChordTimeline(audio, duration, skill) {
  const segmentSeconds = 2;
  const windowLength = Math.min(8192, audio.length);
  const timeline = [];
  const overall = new Float64Array(12);

  for (let time = 0; time < duration; time += segmentSeconds) {
    const center = Math.floor((time + segmentSeconds / 2) * SAMPLE_RATE);
    const start = Math.max(
      0,
      Math.min(audio.length - windowLength, center - windowLength / 2),
    );
    const chroma = new Float64Array(12);

    for (let midi = 40; midi <= 83; midi += 1) {
      const frequency = 440 * 2 ** ((midi - 69) / 12);
      const power = goertzel(audio, start, windowLength, frequency);
      chroma[midi % 12] += Math.log1p(Math.max(0, power));
    }

    let bestRoot = 0;
    let bestMinor = false;
    let bestScore = -Infinity;
    for (let root = 0; root < 12; root += 1) {
      const majorScore =
        chroma[root] +
        chroma[(root + 4) % 12] * 0.82 +
        chroma[(root + 7) % 12] * 0.72;
      const minorScore =
        chroma[root] +
        chroma[(root + 3) % 12] * 0.82 +
        chroma[(root + 7) % 12] * 0.72;
      if (majorScore > bestScore) {
        bestScore = majorScore;
        bestRoot = root;
        bestMinor = false;
      }
      if (minorScore > bestScore) {
        bestScore = minorScore;
        bestRoot = root;
        bestMinor = true;
      }
    }

    overall[bestRoot] += bestScore;
    const chord = formatChord(PITCHES[bestRoot], bestMinor, skill);
    if (!timeline.length || timeline.at(-1).chord !== chord) {
      timeline.push({ chord, time });
    }
  }

  const keyRoot = overall.reduce(
    (best, value, index) => (value > overall[best] ? index : best),
    0,
  );
  return { timeline, key: `${PITCHES[keyRoot]} major` };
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

function buildSections(text, chunks, chordTimeline) {
  const words = normalizedWords(text, chunks);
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

export async function analyzeAudioFile(filePath, skill) {
  const audio = await decodeAudio(filePath);
  const duration = audio.length / SAMPLE_RATE;
  if (!audio.length) throw new Error("No usable audio was found in that source.");
  if (duration > 12 * 60) {
    throw new Error("Choose a song under 12 minutes for reliable local processing.");
  }

  const bpm = estimateTempo(audio);
  const { timeline, key } = detectChordTimeline(audio, duration, skill);
  const transcriber = await getTranscriber();
  const transcription = await transcriber(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: true,
  });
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
    transcript: transcription.text.trim(),
    duration,
  };
}
