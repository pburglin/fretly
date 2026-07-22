type ChordLine = {
  chords: { chord: string; at: number }[];
};

function flattenedChanges(lines: ChordLine[]) {
  const changes: string[] = [];
  for (const line of lines) {
    for (const { chord } of line.chords) {
      if (changes.at(-1) !== chord) changes.push(chord);
    }
  }
  return changes;
}

export function detectRepeatedChordCycle(lines: ChordLine[]) {
  const changes = flattenedChanges(lines);
  if (changes.length < 16) return [];
  const candidates: string[][] = [];
  for (let index = 0; index <= changes.length - 4; index += 1) {
    const candidate = changes.slice(index, index + 4);
    if (new Set(candidate).size === 4) candidates.push(candidate);
  }
  let strongest: { cycle: string[]; matches: number; considered: number } | null =
    null;
  for (const candidate of candidates) {
    let matches = 0;
    let considered = 0;
    for (let index = 0; index < changes.length - 1; index += 1) {
      const current = candidate.indexOf(changes[index]);
      const next = candidate.indexOf(changes[index + 1]);
      if (current < 0 || next < 0) continue;
      considered += 1;
      if (next === (current + 1) % candidate.length) matches += 1;
    }
    if (
      matches >= 10 &&
      matches / Math.max(1, considered) >= 0.82 &&
      (!strongest || matches > strongest.matches)
    ) {
      strongest = { cycle: candidate, matches, considered };
    }
  }
  return strongest?.cycle ?? [];
}

export function buildChordRows(
  lines: ChordLine[],
  repeatedCycle: string[] = [],
) {
  const rows = lines
    .map((line) =>
      line.chords
        .map((change) => change.chord)
        .filter(
          (chord, index, chords) =>
            index === 0 || chord !== chords[index - 1],
        ),
    )
    .filter((row) => row.length);
  if (repeatedCycle.length !== 4) return rows;

  return rows.flatMap((row) => {
    const onlyCycleChords = row.every((chord) => repeatedCycle.includes(chord));
    const distinctCycleChords = new Set(row).size;
    if (!onlyCycleChords || distinctCycleChords < 2) return [row];
    // Transcription cue boundaries are unrelated to bar boundaries. Once a
    // four-chord loop is overwhelmingly supported across the song, show the
    // complete playable bar in Chord View instead of fragments such as
    // Bm–G–D or A–Bm–G caused only by where a caption row wrapped.
    const repetitions = Math.max(1, Math.round(row.length / 4));
    return Array.from({ length: repetitions }, () => [...repeatedCycle]);
  });
}
