import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transposeChord, transposeKey, transposeLabel } from "../app/music.ts";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", {
      headers: { accept: "text/html", host: "localhost" },
    }),
    {
      ASSETS: {
        fetch: async () => new Response("Not found", { status: 404 }),
      },
    },
    {
      waitUntil() {},
      passThroughOnException() {},
    },
  );
}

test("server-renders the complete Fretly intake experience", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<title>Fretly — Songs into guitar sessions<\/title>/i);
  assert.match(html, /Turn any song into/);
  assert.match(html, /Add a YouTube song/);
  assert.match(html, /Choose the matching song file/);
  assert.match(html, /Beginner/);
  assert.match(html, /Intermediate/);
  assert.match(html, /Expert/);
  assert.match(html, /Song archive/);
  assert.match(html, /Your audio stays in this browser/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape/);
});

test("ships real browser-local analysis, archive, playback, and chord-sheet controls", async () => {
  const [page, worker, layout, styles, packageJson] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/analysis.worker.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);

  assert.match(page, /accept="audio\/\*,video\/\*"/);
  assert.match(page, /decodeAudioData/);
  assert.match(page, /resampleTo16k/);
  assert.match(page, /new Worker\(new URL\("\.\/analysis\.worker\.ts"/);
  assert.match(page, /window\.localStorage\.getItem\(STORAGE_KEY\)/);
  assert.match(page, /window\.localStorage\.setItem\(STORAGE_KEY/);
  assert.match(page, /youtube\.com\/embed/);
  assert.match(page, /i\.ytimg\.com\/vi/);
  assert.match(page, /ChordDiagram/);
  assert.match(page, /displayMode === "inline"/);
  assert.match(page, /displayMode === "stacked"/);
  assert.match(page, /transposeSteps\?: number/);
  assert.match(page, /setSongTranspose/);
  assert.match(page, /requestAnimationFrame/);
  assert.match(page, /aria-label="Auto-scroll speed"/);
  assert.match(page, /className="chord-tooltip"/);
  assert.match(page, /window\.print\(\)/);
  assert.match(styles, /@media print/);
  assert.match(styles, /\.chord-reference:hover \.chord-tooltip/);
  assert.match(worker, /automatic-speech-recognition/);
  assert.match(worker, /onnx-community\/whisper-tiny/);
  assert.match(worker, /estimateTempo/);
  assert.match(worker, /detectChordTimeline/);
  assert.match(worker, /skill === "Beginner"/);
  assert.match(worker, /skill === "Intermediate"/);
  assert.match(worker, /m11.*maj9/);
  assert.match(packageJson, /@huggingface\/transformers/);
  assert.match(layout, /openGraph:/);
  assert.match(layout, /twitter:/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
});

test("transposes simple, extended, and slash chords without changing their quality", () => {
  assert.equal(transposeChord("C", 2), "D");
  assert.equal(transposeChord("Am7", -2), "Gm7");
  assert.equal(transposeChord("D/F#", 2), "E/G#");
  assert.equal(transposeChord("Bbmaj9", 1), "Bmaj9");
  assert.equal(transposeKey("F# major", -1), "F major");
  assert.equal(transposeLabel(0), "Original");
  assert.equal(transposeLabel(3), "+3 semitones");
});
