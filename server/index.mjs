import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { analyzeAudioFile } from "./analyze.mjs";

const PORT = Number(process.env.FRETLY_API_PORT || 8788);
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const VALID_SKILLS = new Set(["Beginner", "Intermediate", "Expert"]);

function runForText(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      reject(
        new Error(
          error.code === "ENOENT"
            ? `${command} is not installed on this laptop.`
            : error.message,
        ),
      );
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8").trim());
        return;
      }
      reject(
        new Error(
          Buffer.concat(stderr).toString("utf8").trim() ||
            `${command} stopped with exit code ${code}.`,
        ),
      );
    });
  });
}

function setCors(request, response) {
  const origin = request.headers.origin ?? "";
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
  }
  response.setHeader("Vary", "Origin");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function safeExtension(fileName) {
  const extension = extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(extension) ? extension : ".media";
}

function decodeCaptionText(value) {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function parseVttTime(value) {
  const parts = value.trim().split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(value) || 0;
}

function parseVttCaptions(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  const chunks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes("-->")) continue;
    const [startText, endText] = lines[index].split("-->");
    const start = parseVttTime(startText);
    const end = parseVttTime(endText.trim().split(/\s+/)[0]);
    const cueLines = [];
    for (index += 1; index < lines.length && lines[index].trim(); index += 1) {
      cueLines.push(lines[index]);
    }
    const cue = decodeCaptionText(cueLines.join(" "));
    if (cue) chunks.push({ text: cue, timestamp: [start, end] });
  }
  return chunks;
}

async function getYouTubeCaptions(metadata) {
  const manual = metadata.subtitles ?? {};
  const automatic = metadata.automatic_captions ?? {};
  const source = Object.keys(manual).some((key) => key === "en" || key.startsWith("en-"))
    ? manual
    : automatic;
  const language =
    ["en", "en-US", "en-GB"].find((key) => source[key]?.length) ??
    Object.keys(source).find((key) => key.startsWith("en"));
  if (!language) return [];

  const tracks = source[language];
  const track =
    tracks.find((candidate) => candidate.ext === "json3") ??
    tracks.find((candidate) => candidate.ext === "vtt");
  if (!track?.url) return [];

  try {
    const response = await fetch(track.url, { signal: AbortSignal.timeout(12_000) });
    if (!response.ok) return [];
    if (track.ext === "json3") {
      const captions = await response.json();
      return (captions.events ?? [])
        .filter((event) => event.segs?.length)
        .map((event) => {
          const text = decodeCaptionText(
            event.segs.map((segment) => segment.utf8 ?? "").join(""),
          );
          const start = Number(event.tStartMs ?? 0) / 1000;
          const end = start + Number(event.dDurationMs ?? 0) / 1000;
          return { text, timestamp: [start, end] };
        })
        .filter((chunk) => chunk.text);
    }
    return parseVttCaptions(await response.text());
  } catch {
    return [];
  }
}

async function parseForm(request) {
  const webRequest = new Request(`http://127.0.0.1:${PORT}${request.url}`, {
    method: request.method,
    headers: request.headers,
    body: Readable.toWeb(request),
    duplex: "half",
  });
  return webRequest.formData();
}

async function prepareYouTubeSource(url, workingDirectory) {
  const metadataText = await runForText("yt-dlp", [
    "--no-playlist",
    "--dump-single-json",
    "--skip-download",
    url,
  ]);
  const metadata = JSON.parse(metadataText);
  const captionChunks = await getYouTubeCaptions(metadata);
  const outputTemplate = join(workingDirectory, "youtube.%(ext)s");
  const downloadedPath = (
    await runForText("yt-dlp", [
      "--no-playlist",
      "--no-warnings",
      "--format",
      "bestaudio[ext=m4a]/bestaudio",
      "--extract-audio",
      "--audio-format",
      "wav",
      "--audio-quality",
      "0",
      "--print",
      "after_move:filepath",
      "--output",
      outputTemplate,
      url,
    ])
  )
    .split("\n")
    .filter(Boolean)
    .at(-1);

  if (!downloadedPath) throw new Error("YouTube did not return a usable audio file.");

  return {
    filePath: downloadedPath,
    captionChunks,
    source: {
      kind: "youtube",
      videoId: String(metadata.id ?? ""),
      youtubeUrl: String(metadata.webpage_url ?? url),
      title: String(metadata.title ?? "YouTube song"),
      artist: String(metadata.artist ?? metadata.uploader ?? "YouTube"),
      thumbnail: String(metadata.thumbnail ?? ""),
    },
  };
}

async function prepareUploadedSource(file, workingDirectory) {
  if (!(file instanceof File) || !file.size) {
    throw new Error("Choose an audio or video file from this laptop.");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error("Choose a file smaller than 300 MB.");
  }
  const filePath = join(
    workingDirectory,
    `upload${safeExtension(file.name)}`,
  );
  await writeFile(filePath, Buffer.from(await file.arrayBuffer()));
  return {
    filePath,
    captionChunks: [],
    source: {
      kind: "file",
      videoId: "",
      youtubeUrl: "",
      title: basename(file.name, extname(file.name)) || "Untitled song",
      artist: "Local file",
      thumbnail: "",
    },
  };
}

const server = createServer(async (request, response) => {
  setCors(request, response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === "GET" && request.url === "/api/health") {
    sendJson(response, 200, { ok: true, service: "fretly-local-analysis" });
    return;
  }

  if (request.method !== "POST" || request.url !== "/api/analyze") {
    sendJson(response, 404, { error: "Not found." });
    return;
  }

  let workingDirectory;
  try {
    const form = await parseForm(request);
    const mode = String(form.get("mode") ?? "");
    const skill = String(form.get("skill") ?? "");
    if (!VALID_SKILLS.has(skill)) throw new Error("Choose a valid playing level.");
    if (mode !== "youtube" && mode !== "file") {
      throw new Error("Choose YouTube or a local file.");
    }

    workingDirectory = await mkdtemp(join(tmpdir(), "fretly-"));
    const prepared =
      mode === "youtube"
        ? await prepareYouTubeSource(String(form.get("youtubeUrl") ?? ""), workingDirectory)
        : await prepareUploadedSource(form.get("file"), workingDirectory);
    const analysis = await analyzeAudioFile(
      prepared.filePath,
      skill,
      prepared.captionChunks,
    );
    sendJson(response, 200, { source: prepared.source, analysis });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : "Local analysis failed.";
    const message = /Sign in to confirm|cookies/i.test(rawMessage)
      ? "YouTube requires authentication for that video. Try another public video or use a local file."
      : rawMessage;
    console.error(`[fretly] ${rawMessage}`);
    sendJson(response, 400, { error: message });
  } finally {
    if (workingDirectory) {
      await rm(workingDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Fretly analysis server: http://127.0.0.1:${PORT}`);
});
