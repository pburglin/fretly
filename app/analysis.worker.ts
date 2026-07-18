/// <reference lib="webworker" />

import { pipeline } from "@huggingface/transformers";

type SkillLevel = "Beginner" | "Intermediate" | "Expert";

type ChordChange = {
  chord: string;
  time: number;
};

type WordChunk = {
  text: string;
  timestamp: [number | null, number | null];
};

const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MODEL_ID = "onnx-community/whisper-tiny";
let transcriberPromise: ReturnType<typeof pipeline> | null = null;

function report(status: string, progress: number) {
  self.postMessage({ type: "progress", status, progress });
}

function getTranscriber() {
  if (!transcriberPromise) {
    transcriberPromise = pipeline("automatic-speech-recognition", MODEL_ID, {
      dtype: "q8",
      device: "wasm",
      progress_callback: (event: { status?: string; progress?: number }) => {
        if (event.status === "progress" && typeof event.progress === "number") {
          report("Downloading the private speech model", 8 + Math.round(event.progress * 0.3));
        }
      },
    });
  }
  return transcriberPromise;
}

function estimateTempo(audio: Float32Array, sampleRate: number) {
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
    const lag = Math.round((60 * sampleRate) / (hop * bpm));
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

function goertzel(
  audio: Float32Array,
  start: number,
  length: number,
  frequency: number,
  sampleRate: number,
) {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
  let previous = 0;
  let previousPrevious = 0;
  for (let index = 0; index < length; index += 1) {
    const sample = audio[start + index] ?? 0;
    const current = sample + coefficient * previous - previousPrevious;
    previousPrevious = previous;
    previous = current;
  }
  return previous * previous + previousPrevious * previousPrevious - coefficient * previous * previousPrevious;
}

function formatChord(root: string, minor: boolean, skill: SkillLevel) {
  if (skill === "Beginner") return `${root}${minor ? "m" : ""}`;
  if (skill === "Intermediate") return `${root}${minor ? "m7" : "add9"}`;
  return `${root}${minor ? "m11" : "maj9"}`;
}

function detectChordTimeline(
  audio: Float32Array,
  sampleRate: number,
  duration: number,
  skill: SkillLevel,
) {
  const segmentSeconds = 2;
  const windowLength = Math.min(8192, audio.length);
  const timeline: ChordChange[] = [];
  const overall = new Float64Array(12);

  for (let time = 0; time < duration; time += segmentSeconds) {
    const center = Math.floor((time + segmentSeconds / 2) * sampleRate);
    const start = Math.max(0, Math.min(audio.length - windowLength, center - windowLength / 2));
    const chroma = new Float64Array(12);

    for (let midi = 40; midi <= 83; midi += 1) {
      const frequency = 440 * 2 ** ((midi - 69) / 12);
      const power = goertzel(audio, start, windowLength, frequency, sampleRate);
      chroma[midi % 12] += Math.log1p(Math.max(0, power));
    }

    let bestRoot = 0;
    let bestMinor = false;
    let bestScore = -Infinity;
    for (let root = 0; root < 12; root += 1) {
      const majorScore = chroma[root] + chroma[(root + 4) % 12] * 0.82 + chroma[(root + 7) % 12] * 0.72;
      const minorScore = chroma[root] + chroma[(root + 3) % 12] * 0.82 + chroma[(root + 7) % 12] * 0.72;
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
    if (!timeline.length || timeline[timeline.length - 1].chord !== chord) {
      timeline.push({ chord, time });
    }
  }

  const keyRoot = overall.reduce(
    (best, value, index) => (value > overall[best] ? index : best),
    0,
  );
  return { timeline, key: `${PITCHES[keyRoot]} major` };
}

function normalizedWords(text: string, chunks?: WordChunk[]) {
  if (chunks?.length) {
    return chunks
      .map((chunk) => ({
        text: chunk.text.trim(),
        start: chunk.timestamp?.[0] ?? 0,
        end: chunk.timestamp?.[1] ?? chunk.timestamp?.[0] ?? 0,
      }))
      .filter((word) => word.text);
  }
  return text
    .trim()
    .split(/\s+/)
    .map((word, index, words) => ({
      text: word,
      start: index * (180 / Math.max(1, words.length)),
      end: (index + 1) * (180 / Math.max(1, words.length)),
    }));
}

function buildSections(
  text: string,
  chunks: WordChunk[] | undefined,
  chordTimeline: ChordChange[],
) {
  const words = normalizedWords(text, chunks);
  if (!words.length) {
    return [
      {
        label: "Instrumental",
        lines: [{ lyric: "[No clear vocal line detected]", chords: [{ chord: chordTimeline[0]?.chord ?? "C", at: 0 }] }],
      },
    ];
  }

  const lines: { lyric: string; chords: { chord: string; at: number }[]; start: number; end: number }[] = [];
  for (let index = 0; index < words.length; index += 8) {
    const group = words.slice(index, index + 8);
    const lyric = group.map((word) => word.text).join(" ").replace(/\s+([,.!?])/g, "$1");
    const start = group[0].start;
    const end = group[group.length - 1].end;
    const changes = chordTimeline.filter((change) => change.time >= start && change.time <= end);
    const fallback =
      chordTimeline.filter((change) => change.time <= start).at(-1) ?? chordTimeline[0];
    const relevant = changes.length ? changes : fallback ? [fallback] : [];
    const chords = relevant.slice(0, 3).map((change) => ({
      chord: change.chord,
      at: Math.round(
        Math.max(0, Math.min(lyric.length - 1, ((change.time - start) / Math.max(0.1, end - start)) * lyric.length)),
      ),
    }));
    lines.push({ lyric, chords, start, end });
  }

  const sections = [];
  for (let index = 0; index < lines.length; index += 6) {
    sections.push({
      label: `Part ${String.fromCharCode(65 + Math.floor(index / 6))}`,
      lines: lines.slice(index, index + 6).map(({ lyric, chords }) => ({ lyric, chords })),
    });
  }
  return sections;
}

self.addEventListener("message", async (event) => {
  if (event.data?.type !== "analyze") return;
  const { audio, sampleRate, duration, skill } = event.data as {
    audio: Float32Array;
    sampleRate: number;
    duration: number;
    skill: SkillLevel;
  };

  try {
    report("Listening for tempo and harmony", 4);
    const bpm = estimateTempo(audio, sampleRate);
    const { timeline, key } = detectChordTimeline(audio, sampleRate, duration, skill);
    report("Loading the private speech model", 8);
    const transcriber = await getTranscriber();
    report("Transcribing lyrics on this device", 46);
    const transcription = (await transcriber(audio, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: "word",
    })) as { text: string; chunks?: WordChunk[] };
    report("Aligning chord changes with the words", 91);
    const sections = buildSections(transcription.text, transcription.chunks, timeline);
    const chords = [...new Set(timeline.map((change) => change.chord))];
    self.postMessage({
      type: "complete",
      result: { bpm, key, chords, sections, transcript: transcription.text.trim() },
    });
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : "The local analysis could not finish.",
    });
  }
});

export {};
