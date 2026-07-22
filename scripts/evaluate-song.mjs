import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzeAudioFile } from "../server/analyze.mjs";
import { parseJson3Captions, parseVttCaptions } from "../server/captions.mjs";
import {
  groupWordTimestampChunks,
  parseWhisperResult,
} from "../server/transcription.mjs";

const [
  ,
  ,
  audioArgument,
  skill = "Beginner",
  outputArgument,
  captionArgument,
  sourceContext = "",
  evaluationMode = "",
] = process.argv;

if (!audioArgument || !outputArgument) {
  console.error(
    "Usage: node scripts/evaluate-song.mjs <audio> <skill> <output.json> [captions.json3|captions.vtt] [source context] [prefer-captions]",
  );
  process.exitCode = 1;
} else {
  const audioPath = resolve(audioArgument);
  const outputPath = resolve(outputArgument);
  let captionChunks = [];

  if (captionArgument) {
    const captionPath = resolve(captionArgument);
    const captionText = await readFile(captionPath, "utf8");
    if (captionPath.endsWith(".json3")) {
      captionChunks = parseJson3Captions(JSON.parse(captionText));
    } else if (captionPath.endsWith(".json")) {
      const parsed = JSON.parse(captionText);
      captionChunks = parsed.debug?.transcriptionChunks
        ? groupWordTimestampChunks(parsed.debug.transcriptionChunks)
        : parseWhisperResult(parsed).chunks;
    } else {
      captionChunks = parseVttCaptions(captionText);
    }
  }

  const startedAt = Date.now();
  const analysis = await analyzeAudioFile(audioPath, skill, captionChunks, {
    includeDebug: true,
    sourceContext,
    preferCaptionTranscription: evaluationMode === "prefer-captions",
  });
  await writeFile(outputPath, `${JSON.stringify(analysis, null, 2)}\n`);
  console.log(
    `Evaluation saved to ${outputPath} in ${Math.round((Date.now() - startedAt) / 1000)}s.`,
  );
}
