import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { evaluateSongQuality } from "../server/quality.mjs";
import { SONG_QUALITY_REFERENCES } from "../tests/fixtures/song-quality-references.mjs";

const directory = resolve(process.argv[2] ?? ".fretly-eval/quality-loop");
const variant = process.argv[3] ?? "improved";
const strict = process.argv.includes("--strict");
const percent = (value) => `${Math.round(value * 100)}%`;
const results = [];

for (const reference of SONG_QUALITY_REFERENCES) {
  const file = resolve(directory, `${reference.id}-${variant}.json`);
  try {
    const analysis = JSON.parse(await readFile(file, "utf8"));
    results.push(evaluateSongQuality(reference, analysis));
  } catch (error) {
    console.warn(`${reference.id}: ${error instanceof Error ? error.message : error}`);
  }
}

for (const result of results) {
  console.log(
    [
      result.id.padEnd(14),
      `chords ${percent(result.vocabulary.recall)}/${percent(result.vocabulary.precision)}`,
      `moves ${percent(result.transitions.recall)}/${percent(result.transitions.precision)}`,
      `lyrics ${percent(result.lyrics.recall)}`,
      `alignment ${percent(result.alignment.recall)}`,
      `key ${result.key}${result.keyMatched ? "" : ` (expected ${result.expectedKey})`}`,
      result.passed ? "PASS" : "REVIEW",
    ].join("  "),
  );
  if (result.vocabulary.missing.length) {
    console.log(`  missing chords: ${result.vocabulary.missing.join(", ")}`);
  }
  if (result.vocabulary.extra.length) {
    console.log(`  extra chords: ${result.vocabulary.extra.join(", ")}`);
  }
  if (result.lyrics.missing.length) {
    console.log(`  missing lyric anchors: ${result.lyrics.missing.join(", ")}`);
  }
  if (result.alignment.missing.length) {
    console.log(
      `  missing alignment phrases: ${
        result.alignment.missing.map(({ phrase }) => phrase).join(", ")
      }`,
    );
  }
  if (result.alignment.misplaced.length) {
    console.log(
      `  misplaced chords: ${
        result.alignment.misplaced.map(
          ({ phrase, chord, detected }) =>
            `${phrase} (${detected || "none"} → ${chord})`,
        ).join(", ")
      }`,
    );
  }
}

if (strict && (results.length !== SONG_QUALITY_REFERENCES.length ||
  results.some((result) => !result.passed))) {
  process.exitCode = 1;
}
