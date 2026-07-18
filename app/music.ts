const CHROMATIC_NOTES = [
  "C", "C#", "D", "D#", "E", "F",
  "F#", "G", "G#", "A", "A#", "B",
];

const NOTE_VALUES: Record<string, number> = {
  C: 0, "B#": 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3,
  E: 4, Fb: 4, "E#": 5, F: 5, "F#": 6, Gb: 6, G: 7,
  "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11,
};

export const AUTO_SCROLL_PIXELS_PER_SECOND = [0, 18, 34, 56, 84, 120];

export function getAutoScrollTarget(
  startedFrom: number,
  elapsedMilliseconds: number,
  speed: number,
  maximumScroll: number,
) {
  const pixelsPerSecond = AUTO_SCROLL_PIXELS_PER_SECOND[speed] ?? 0;
  return Math.min(
    maximumScroll,
    startedFrom + pixelsPerSecond * (elapsedMilliseconds / 1000),
  );
}

export function transposeNote(note: string, steps: number) {
  const value = NOTE_VALUES[note];
  if (value === undefined) return note;
  return CHROMATIC_NOTES[(value + steps + 120) % 12];
}

export function transposeChord(chord: string, steps: number) {
  if (!steps) return chord;
  const match = chord.match(/^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?$/);
  if (!match) return chord;
  const [, root, suffix, bass] = match;
  return `${transposeNote(root, steps)}${suffix}${bass ? `/${transposeNote(bass, steps)}` : ""}`;
}

export function transposeKey(key: string, steps: number) {
  const match = key.match(/^([A-G][#b]?)(.*)$/);
  if (!match || !steps) return key;
  return `${transposeNote(match[1], steps)}${match[2]}`;
}

export function transposeLabel(steps: number) {
  if (!steps) return "Original";
  return `${steps > 0 ? "+" : ""}${steps} semitone${Math.abs(steps) === 1 ? "" : "s"}`;
}
