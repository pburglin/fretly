import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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
  assert.match(html, /Paste a YouTube song/);
  assert.match(html, /Beginner/);
  assert.match(html, /Intermediate/);
  assert.match(html, /Expert/);
  assert.match(html, /Song archive/);
  assert.match(html, /Nothing leaves your browser/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape/);
});

test("ships the requested local archive, song playback, and chord-sheet controls", async () => {
  const [page, layout, packageJson] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);

  assert.match(page, /window\.localStorage\.getItem\(STORAGE_KEY\)/);
  assert.match(page, /window\.localStorage\.setItem\(STORAGE_KEY/);
  assert.match(page, /youtube\.com\/embed/);
  assert.match(page, /i\.ytimg\.com\/vi/);
  assert.match(page, /ChordDiagram/);
  assert.match(page, /displayMode === "inline"/);
  assert.match(page, /displayMode === "stacked"/);
  assert.match(page, /ARRANGEMENTS:\s*Record/);
  assert.match(page, /Beginner:\s*\{/);
  assert.match(page, /Intermediate:\s*\{/);
  assert.match(page, /Expert:\s*\{/);
  assert.match(layout, /openGraph:/);
  assert.match(layout, /twitter:/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
});
