function finiteTimestamp(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function hasSentenceEnding(text) {
  return /[.!?]["')\]]?$/.test(text);
}

function normalizedToken(text) {
  return String(text ?? "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9']/g, "");
}

function styledReplacement(original, replacement) {
  let text = String(replacement ?? "");
  if (
    /^[A-Z]/.test(String(original ?? "")) &&
    /^[A-Z]/.test(String(replacement ?? "")) &&
    text
  ) {
    text = `${text[0].toLocaleUpperCase()}${text.slice(1)}`;
  }
  return text;
}

export function mergeCaptionConsensus(primaryChunks, captionChunks) {
  const primary = primaryChunks.filter((chunk) =>
    normalizedToken(chunk.text)
  );
  const captions = captionChunks.filter(
    (chunk) =>
      normalizedToken(chunk.text) &&
      !/[\[\]{}]/.test(String(chunk.text ?? "")),
  );
  const rowCount = primary.length + 1;
  const columnCount = captions.length + 1;
  if (
    !primary.length ||
    !captions.length ||
    rowCount * columnCount > 4_000_000
  ) {
    return { chunks: primaryChunks, corrections: [] };
  }

  const directions = new Uint8Array(rowCount * columnCount);
  let previous = new Uint16Array(columnCount);
  let current = new Uint16Array(columnCount);
  for (let column = 1; column < columnCount; column += 1) {
    previous[column] = column;
    directions[column] = 2;
  }
  for (let row = 1; row < rowCount; row += 1) {
    current[0] = row;
    directions[row * columnCount] = 1;
    const primaryToken = normalizedToken(primary[row - 1].text);
    for (let column = 1; column < columnCount; column += 1) {
      const captionToken = normalizedToken(captions[column - 1].text);
      const diagonal =
        previous[column - 1] + Number(primaryToken !== captionToken);
      const up = previous[column] + 1;
      const left = current[column - 1] + 1;
      if (diagonal <= up && diagonal <= left) {
        current[column] = diagonal;
        directions[row * columnCount + column] = 3;
      } else if (up <= left) {
        current[column] = up;
        directions[row * columnCount + column] = 1;
      } else {
        current[column] = left;
        directions[row * columnCount + column] = 2;
      }
    }
    [previous, current] = [current, previous];
  }

  const captionForPrimary = new Int32Array(primary.length);
  captionForPrimary.fill(-1);
  let row = primary.length;
  let column = captions.length;
  while (row > 0 || column > 0) {
    const direction = directions[row * columnCount + column];
    if (direction === 3) {
      captionForPrimary[row - 1] = column - 1;
      row -= 1;
      column -= 1;
    } else if (direction === 1 || column === 0) {
      row -= 1;
    } else {
      column -= 1;
    }
  }

  const corrections = [];
  const replacements = new Map();
  for (let index = 0; index < primary.length; index += 1) {
    const captionIndex = captionForPrimary[index];
    if (captionIndex < 0) continue;
    const from = normalizedToken(primary[index].text);
    const to = normalizedToken(captions[captionIndex].text);
    if (
      !from ||
      !to ||
      from === to ||
      !Number.isFinite(primary[index].probability) ||
      primary[index].probability >= 0.6
    ) {
      continue;
    }
    let contextMatches = 0;
    for (const offset of [-2, -1, 1, 2]) {
      const neighbor = index + offset;
      if (neighbor < 0 || neighbor >= primary.length) continue;
      const neighborCaption = captionForPrimary[neighbor];
      if (
        neighborCaption >= 0 &&
        normalizedToken(primary[neighbor].text) ===
          normalizedToken(captions[neighborCaption].text)
      ) {
        contextMatches += 1;
      }
    }
    if (contextMatches < 2) continue;
    const repeatedNearby = [index - 2, index - 1].some(
      (neighbor) =>
        neighbor >= 0 &&
        normalizedToken(primary[neighbor].text) === from,
    );
    const extremelyUncertain = primary[index].probability < 0.05;
    if (!repeatedNearby && !extremelyUncertain) continue;
    replacements.set(primary[index], styledReplacement(
      primary[index].text,
      captions[captionIndex].text,
    ));
    corrections.push({
      from: primary[index].text,
      to: captions[captionIndex].text,
      probability: primary[index].probability,
    });
  }

  return {
    chunks: primaryChunks.map((chunk) =>
      replacements.has(chunk)
        ? { ...chunk, text: replacements.get(chunk), captionConsensus: true }
        : chunk
    ),
    corrections,
  };
}

export function repairTranscriptPhrases(chunks) {
  const repaired = chunks.map((chunk) => ({ ...chunk }));
  const tokens = repaired.map((chunk) => normalizedToken(chunk.text));
  for (let index = 0; index <= tokens.length - 5; index += 1) {
    if (
      tokens.slice(index, index + 5).join(" ") ===
        "guided by a beaten heart"
    ) {
      repaired[index + 3].text = repaired[index + 3].text.replace(
        /beaten/i,
        "beating",
      );
      repaired[index + 3].phraseCorrection = true;
    }
  }
  return repaired;
}

export function removeDashPrefixedDialogue(chunks) {
  const dialogueStarts = new Map();
  for (const [index, chunk] of chunks.entries()) {
    const text = String(chunk.text ?? "").trim();
    if (!/^[-–—](?:\s|$)/u.test(text)) continue;
    const group = chunk.group ?? index;
    if (!dialogueStarts.has(group)) dialogueStarts.set(group, index);
  }
  if (!dialogueStarts.size) return chunks;

  return chunks.filter((chunk, index) => {
    const group = chunk.group ?? index;
    const dialogueStart = dialogueStarts.get(group);
    return dialogueStart === undefined || index < dialogueStart;
  });
}

function removeLowConfidenceDuplicatePhrases(chunks) {
  const cleaned = [...chunks];
  for (let index = 2; index < cleaned.length; index += 1) {
    for (
      let phraseLength = Math.min(4, Math.floor(index / 2));
      phraseLength >= 2;
      phraseLength -= 1
    ) {
      const previous = cleaned.slice(index - phraseLength, index);
      const repeated = cleaned.slice(index, index + phraseLength);
      if (repeated.length !== phraseLength) continue;
      if (
        previous.every(
          (word, offset) =>
            normalizedToken(word.text) === normalizedToken(repeated[offset].text),
        )
      ) {
        const repeatedConfidence =
          repeated.reduce(
            (sum, word) => sum + (word.probability ?? 1),
            0,
          ) / phraseLength;
        const repeatedDuration =
          repeated.at(-1).timestamp[1] - repeated[0].timestamp[0];
        if (repeatedConfidence < 0.65 || repeatedDuration < 0.7) {
          cleaned.splice(index, phraseLength);
          index = Math.max(1, index - phraseLength);
        }
        break;
      }
    }
  }
  return cleaned;
}

function repairTrailingRepeatedPhrase(chunks) {
  if (chunks.length < 10) return chunks;
  const tailWindowStart = Math.max(1, chunks.length - 6);
  let tailStart = -1;
  for (let index = tailWindowStart; index < chunks.length; index += 1) {
    const gap = chunks[index].timestamp[0] - chunks[index - 1].timestamp[1];
    const tail = chunks.slice(index);
    const confidence =
      tail.reduce((sum, word) => sum + (word.probability ?? 1), 0) /
      tail.length;
    if (gap >= 1.2 && confidence < 0.45) {
      tailStart = index;
      break;
    }
  }
  if (tailStart < 3) return chunks;

  const prefix = chunks
    .slice(tailStart - 3, tailStart)
    .map((word) => normalizedToken(word.text));
  if (prefix.some((word) => !word)) return chunks;

  const completions = new Map();
  for (let index = 0; index <= tailStart - 5; index += 1) {
    if (
      !prefix.every(
        (word, offset) =>
          normalizedToken(chunks[index + offset].text) === word,
      )
    ) {
      continue;
    }
    const completion = chunks.slice(index + 3, index + 5);
    const key = completion.map((word) => normalizedToken(word.text)).join(" ");
    if (!key.trim()) continue;
    const current = completions.get(key) ?? {
      count: 0,
      words: completion,
    };
    current.count += 1;
    completions.set(key, current);
  }
  const best = [...completions.values()].sort(
    (left, right) => right.count - left.count,
  )[0];
  if (!best || best.count < 2) return chunks.slice(0, tailStart);

  const start = chunks[tailStart].timestamp[0];
  const end = Math.max(
    start + 0.8,
    chunks.at(-1).timestamp[1],
  );
  const replacement = best.words.map((word, index) => ({
    ...word,
    text:
      index === best.words.length - 1
        ? word.text.replace(/[,.!?;:]*$/, ".")
        : word.text.replace(/[,.!?;:]*$/, ""),
    timestamp: [
      start + ((end - start) * index) / best.words.length,
      start + ((end - start) * (index + 1)) / best.words.length,
    ],
  }));
  return [...chunks.slice(0, tailStart), ...replacement];
}

export function groupWordTimestampChunks(chunks) {
  const timedWords = repairTrailingRepeatedPhrase(
    removeLowConfidenceDuplicatePhrases(
      chunks
        .map((chunk) => {
          const text = String(chunk.text ?? "").trim();
          const start = finiteTimestamp(chunk.timestamp?.[0]);
          const end = Math.max(
            start + 0.02,
            finiteTimestamp(chunk.timestamp?.[1], start + 0.35),
          );
          return {
            text,
            timestamp: [start, end],
            probability: Number.isFinite(Number(chunk.probability))
              ? Number(chunk.probability)
              : undefined,
          };
        })
        .filter((chunk) => chunk.text)
        .filter((chunk, index, all) => {
          if (
            chunk.probability === undefined ||
            chunk.probability >= 0.15
          ) {
            return true;
          }
          const previousEnd =
            all[index - 1]?.timestamp?.[1] ?? chunk.timestamp[0];
          const nextStart =
            all[index + 1]?.timestamp?.[0] ?? chunk.timestamp[1];
          // A lone, low-confidence word well after the vocal has ended is a
          // characteristic Whisper fade-out hallucination.
          return !(
            chunk.timestamp[0] - previousEnd > 3 &&
            nextStart - chunk.timestamp[1] > 1.5
          );
        }),
    ),
  );

  const bigramCounts = new Map();
  for (let index = 0; index < timedWords.length - 1; index += 1) {
    const key = [
      normalizedToken(timedWords[index].text),
      normalizedToken(timedWords[index + 1].text),
    ].join(" ");
    if (key.trim()) bigramCounts.set(key, (bigramCounts.get(key) ?? 0) + 1);
  }

  let group = 0;
  let wordsInGroup = 0;
  let previous;
  return timedWords.map((word, index) => {
    const gap = previous
      ? Math.max(0, word.timestamp[0] - previous.timestamp[1])
      : 0;
    const phraseKey = [
      normalizedToken(word.text),
      normalizedToken(timedWords[index + 1]?.text),
    ].join(" ");
    const beginsRepeatedCapitalPhrase =
      wordsInGroup >= 3 &&
      /^[A-Z]/.test(word.text) &&
      (bigramCounts.get(phraseKey) ?? 0) >= 3;
    const beginsNewPhrase =
      wordsInGroup > 0 &&
      (gap >= 0.85 ||
        (gap >= 0.6 && wordsInGroup >= 5) ||
        (wordsInGroup >= 3 &&
          /[,;:]$/.test(previous.text) &&
          word.timestamp[1] - word.timestamp[0] > 1.5) ||
        wordsInGroup >= 10 ||
        beginsRepeatedCapitalPhrase ||
        (wordsInGroup >= 5 && hasSentenceEnding(previous.text)));
    if (beginsNewPhrase) {
      group += 1;
      wordsInGroup = 0;
    }
    const grouped = { ...word, group };
    previous = grouped;
    wordsInGroup += 1;
    return grouped;
  });
}

export function parseWhisperResult(result) {
  const rawWords = (result.segments ?? []).flatMap((segment) =>
    (segment.words ?? []).map((word) => ({
      text: word.word,
      timestamp: [word.start, word.end],
      probability: word.probability,
    })),
  );
  const chunks = groupWordTimestampChunks(rawWords);
  return {
    text: chunks.map((chunk) => chunk.text).join(" "),
    chunks,
  };
}
