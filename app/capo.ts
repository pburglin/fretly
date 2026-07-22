import { transposeChord, transposeNote } from "./music.ts";

const EASY_OPEN_CHORDS = new Set([
  "C",
  "G",
  "D",
  "A",
  "E",
  "Am",
  "Em",
  "Dm",
  "A7",
  "A7sus4",
  "C7",
  "D7",
  "E7",
  "G7",
  "B7",
  "Am7",
  "Em7",
  "Asus2",
  "Asus4",
  "Dsus2",
  "Dsus4",
  "Esus4",
  "Cadd9",
  "Fmaj7",
]);

const MANAGEABLE_CHORDS = new Map([
  ["F", 1.7],
  ["Bm", 2.5],
  ["Bm7", 2.2],
]);

function normalizeChord(chord: string) {
  const match = chord.match(/^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?$/);
  if (!match) return chord;
  const [, root, suffix, bass] = match;
  return `${transposeNote(root, 0)}${suffix}${
    bass ? `/${transposeNote(bass, 0)}` : ""
  }`;
}

export function beginnerChordDifficulty(chord: string) {
  const normalized = normalizeChord(chord);
  const [base, bass] = normalized.split("/");
  if (base === "N.C.") return 0;

  let score = EASY_OPEN_CHORDS.has(base)
    ? 0
    : (MANAGEABLE_CHORDS.get(base) ?? 3.4);

  if (
    score >= 3 &&
    /^(C|G|D|A|E)(?:maj7|m7|7|7sus4|sus2|sus4|add9)$/.test(base)
  ) {
    score = 1.1;
  }
  if (bass) score += 0.8;
  return score;
}

function fretPenalty(fret: number) {
  if (!fret) return 0;
  if (fret <= 4) return fret * 0.035;
  return 0.14 + (fret - 4) * 0.13;
}

function scoreShapes(chords: string[], capoFret: number) {
  const shapes = chords.map((chord) => transposeChord(chord, -capoFret));
  const difficulties = shapes.map(beginnerChordDifficulty);
  const barreCount = difficulties.filter((difficulty) => difficulty >= 2.4).length;
  const difficulty =
    difficulties.reduce((total, chordScore) => total + chordScore, 0) /
    Math.max(1, shapes.length);
  return {
    shapes,
    score:
      difficulty +
      fretPenalty(capoFret) +
      (barreCount / Math.max(1, shapes.length)) * 2.5,
    barreCount,
  };
}

export type CapoAdvice = {
  recommended: boolean;
  capoFret: number;
  originalScore: number;
  score: number;
  barreCountBefore: number;
  barreCountAfter: number;
  shapes: string[];
};

export function adviseCapo(chords: string[]): CapoAdvice {
  const usableChords = chords.filter((chord) => chord && chord !== "N.C.");
  const original = scoreShapes(usableChords, 0);
  let best = { ...original, capoFret: 0 };

  for (let capoFret = 1; capoFret <= 8; capoFret += 1) {
    const candidate = { ...scoreShapes(usableChords, capoFret), capoFret };
    if (
      candidate.score < best.score - 0.0001 ||
      (Math.abs(candidate.score - best.score) < 0.0001 &&
        candidate.capoFret < best.capoFret)
    ) {
      best = candidate;
    }
  }

  const improvement = original.score - best.score;
  const recommended =
    best.capoFret > 0 &&
    improvement >= 0.35 &&
    best.barreCount <= original.barreCount;

  return {
    recommended,
    capoFret: recommended ? best.capoFret : 0,
    originalScore: original.score,
    score: recommended ? best.score : original.score,
    barreCountBefore: original.barreCount,
    barreCountAfter: recommended
      ? best.barreCount
      : original.barreCount,
    shapes: recommended ? best.shapes : original.shapes,
  };
}
