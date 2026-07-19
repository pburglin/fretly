export function decodeCaptionText(value) {
  return String(value ?? "")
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

export function parseVttCaptions(text) {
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
    if (cue) {
      chunks.push({
        text: cue,
        timestamp: [start, end],
        group: chunks.length,
      });
    }
  }
  return chunks;
}

export function parseJson3Captions(captions) {
  return (captions.events ?? []).flatMap((event, eventIndex) => {
    const eventStart = Number(event.tStartMs ?? 0) / 1000;
    const eventDuration = Math.max(
      0,
      Number(event.dDurationMs ?? 0) / 1000,
    );
    const segments = (event.segs ?? [])
      .map((segment, segmentIndex, all) => {
        const text = decodeCaptionText(segment.utf8 ?? "");
        if (!text) return null;
        const fallbackOffset =
          (eventDuration * segmentIndex) / Math.max(1, all.length);
        return {
          text,
          offset:
            Number.isFinite(Number(segment.tOffsetMs))
              ? Number(segment.tOffsetMs) / 1000
              : fallbackOffset,
        };
      })
      .filter(Boolean);

    return segments.map((segment, segmentIndex) => {
      const nextOffset =
        segments[segmentIndex + 1]?.offset ??
        Math.max(
          segment.offset +
            Math.max(0.25, segment.text.split(/\s+/).length * 0.3),
          eventDuration,
        );
      return {
        text: segment.text,
        timestamp: [
          eventStart + segment.offset,
          eventStart + Math.max(segment.offset + 0.05, nextOffset),
        ],
        group: eventIndex,
      };
    });
  });
}
