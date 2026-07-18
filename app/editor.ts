export type EditableLyricLine = {
  lyric: string;
  chords: { chord: string; at: number }[];
};

const CHORD_MARKER = /\[([A-G](?:#|b)?[^\]\s]*)\]/g;

export function serializeLyricLine(line: EditableLyricLine) {
  const changes = [...line.chords]
    .map((change, index) => ({
      ...change,
      at: Math.max(0, Math.min(change.at, line.lyric.length)),
      index,
    }))
    .sort((left, right) => left.at - right.at || left.index - right.index);
  let output = "";
  let cursor = 0;
  for (const change of changes) {
    output += line.lyric.slice(cursor, change.at);
    output += `[${change.chord}]`;
    cursor = change.at;
  }
  return output + line.lyric.slice(cursor);
}

export function serializeSection(lines: EditableLyricLine[]) {
  return lines.map(serializeLyricLine).join("\n");
}

export function parseLyricLine(value: string): EditableLyricLine {
  const chords: EditableLyricLine["chords"] = [];
  let lyric = "";
  let cursor = 0;
  for (const match of value.matchAll(CHORD_MARKER)) {
    const markerIndex = match.index ?? cursor;
    lyric += value.slice(cursor, markerIndex);
    chords.push({ chord: match[1], at: lyric.length });
    cursor = markerIndex + match[0].length;
  }
  lyric += value.slice(cursor);
  return { lyric, chords };
}

export function parseSection(value: string) {
  return value
    .replace(/\r/g, "")
    .split("\n")
    .map(parseLyricLine)
    .filter((line) => line.lyric.trim() || line.chords.length);
}
