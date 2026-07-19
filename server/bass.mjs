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

const FLAT_TO_SHARP = {
  Cb: "B",
  Db: "C#",
  Eb: "D#",
  Fb: "E",
  Gb: "F#",
  Ab: "G#",
  Bb: "A#",
};

function noteAt(root, interval) {
  const normalized = FLAT_TO_SHARP[root] ?? root;
  const rootIndex = NOTES.indexOf(normalized);
  return rootIndex < 0 ? root : NOTES[(rootIndex + interval + 12) % 12];
}

export function chordRoot(chord) {
  return String(chord).match(/^[A-G](?:#|b)?/)?.[0] ?? "C";
}

function chordIntervals(chord) {
  const minor = /m(?!aj)/.test(chord);
  const diminished = /dim|m7b5/.test(chord);
  const suspended2 = /sus2/.test(chord);
  const suspended4 = /sus4/.test(chord);
  const seventh = /maj7/.test(chord) ? 11 : /7|m7b5/.test(chord) ? 10 : 9;
  return [
    0,
    diminished
      ? 3
      : suspended2
        ? 2
        : suspended4
          ? 5
          : minor
            ? 3
            : 4,
    diminished ? 6 : 7,
    seventh,
    12,
  ];
}

function notesForChord(chord, skill) {
  const root = chordRoot(chord);
  const intervals = chordIntervals(chord);
  if (skill === "Beginner") return [root];
  if (skill === "Intermediate") {
    return [root, noteAt(root, intervals[2]), root, noteAt(root, intervals[2])];
  }
  return [
    root,
    noteAt(root, intervals[1]),
    noteAt(root, intervals[2]),
    noteAt(root, intervals[3]),
    root,
  ];
}

const SKILL_GUIDANCE = {
  Beginner: {
    title: "Root-note foundation",
    instruction:
      "Play the root note at every chord marker. Start with one note on beat 1 and let it ring; when that is comfortable, repeat the root on all four beats.",
    count: "1 — 2 — 3 — 4 —",
    technique:
      "Use alternating index and middle fingers, stay close to the pickup, and mute the previous string before each change.",
  },
  Intermediate: {
    title: "Root–fifth groove",
    instruction:
      "Outline each chord with root and fifth. Play the root on beats 1 and 3, then use the fifth or octave to lead into the next marker.",
    count: "1 & 2 & 3 & 4 &",
    technique:
      "Keep eighth notes even, use small position shifts, and listen for the kick drum before adding fills.",
  },
  Expert: {
    title: "Chord-tone bass line",
    instruction:
      "Outline the root, third, fifth, and seventh where present. Target every new root and use the final eighth note for a diatonic or chromatic approach.",
    count: "1 e & a 2 e & a 3 e & a 4 e & a",
    technique:
      "Vary register between sections, leave space under vocals, and reserve denser approach lines for turnarounds and transitions.",
  },
};

export function buildBassGuide(chords, skill, bpm, key) {
  const guidance = SKILL_GUIDANCE[skill] ?? SKILL_GUIDANCE.Beginner;
  const uniqueChords = [...new Set(chords.filter(Boolean))];
  return {
    tuning: "E · A · D · G",
    key,
    bpm,
    skill,
    ...guidance,
    chordPlans: uniqueChords.map((chord) => ({
      chord,
      root: chordRoot(chord),
      notes: notesForChord(chord, skill),
    })),
  };
}
