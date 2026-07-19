type ChordLine = {
  chords: { chord: string; at: number }[];
};

export function buildChordRows(lines: ChordLine[]) {
  return lines
    .map((line) =>
      line.chords
        .map((change) => change.chord)
        .filter(
          (chord, index, chords) =>
            index === 0 || chord !== chords[index - 1],
        ),
    )
    .filter((row) => row.length);
}
