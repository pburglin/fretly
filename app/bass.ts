export type BassSkill = "Beginner" | "Intermediate" | "Expert";

export type BassPoint = {
  note: string;
  string: "E" | "A" | "D" | "G";
  fret: number;
  role: "Root" | "Third" | "Fifth" | "Seventh" | "Octave";
};

const NOTES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
];

const OPEN_STRINGS = [
  { string: "E" as const, midi: 28 },
  { string: "A" as const, midi: 33 },
  { string: "D" as const, midi: 38 },
  { string: "G" as const, midi: 43 },
];

function chordRoot(chord: string) {
  const root = chord.match(/^[A-G](?:#|b)?/)?.[0] ?? "C";
  return (
    {
      Cb: "B",
      Db: "C#",
      Eb: "D#",
      Fb: "E",
      Gb: "F#",
      Ab: "G#",
      Bb: "A#",
    }[root] ?? root
  );
}

function intervalsFor(chord: string, skill: BassSkill) {
  if (skill === "Beginner") {
    return [{ interval: 0, role: "Root" as const }];
  }
  if (skill === "Intermediate") {
    return [
      { interval: 0, role: "Root" as const },
      { interval: 7, role: "Fifth" as const },
      { interval: 12, role: "Octave" as const },
    ];
  }
  const minor = /m(?!aj)/.test(chord);
  const diminished = /dim|m7b5/.test(chord);
  const third = diminished || minor ? 3 : /sus2/.test(chord) ? 2 : /sus4/.test(chord) ? 5 : 4;
  const fifth = diminished ? 6 : 7;
  const seventh = /maj7/.test(chord) ? 11 : /7|m7b5/.test(chord) ? 10 : null;
  return [
    { interval: 0, role: "Root" as const },
    { interval: third, role: "Third" as const },
    { interval: fifth, role: "Fifth" as const },
    ...(seventh === null
      ? []
      : [{ interval: seventh, role: "Seventh" as const }]),
    { interval: 12, role: "Octave" as const },
  ];
}

function lowestRootMidi(rootIndex: number) {
  const candidates = OPEN_STRINGS.flatMap(({ midi }) =>
    Array.from({ length: 6 }, (_, fret) => ({ midi: midi + fret, fret })),
  )
    .filter(({ midi }) => midi % 12 === rootIndex)
    .sort((left, right) => left.midi - right.midi || left.fret - right.fret);
  return candidates[0]?.midi ?? 36;
}

function positionForMidi(targetMidi: number) {
  return OPEN_STRINGS.map(({ string, midi }) => ({
    string,
    fret: targetMidi - midi,
  }))
    .filter(({ fret }) => fret >= 0 && fret <= 12)
    .sort((left, right) => left.fret - right.fret)[0];
}

export function buildBassPattern(chord: string, skill: BassSkill) {
  const root = chordRoot(chord);
  const rootIndex = NOTES.indexOf(root);
  const rootMidi = lowestRootMidi(rootIndex);
  const points = intervalsFor(chord, skill)
    .map(({ interval, role }) => {
      const targetMidi = rootMidi + interval;
      const position = positionForMidi(targetMidi);
      return position
        ? {
            note: NOTES[targetMidi % 12],
            ...position,
            role,
          }
        : null;
    })
    .filter((point): point is BassPoint => point !== null);
  return {
    root,
    points,
    notes: points.map(({ note }) => note),
  };
}

export const BASS_SKILL_COPY: Record<BassSkill, string> = {
  Beginner: "Roots & steady pulse",
  Intermediate: "Roots, fifths & octaves",
  Expert: "Chord tones & approaches",
};
