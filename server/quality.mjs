function normalizedText(value) {
  return String(value ?? "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9' ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizedTextWithPositions(value) {
  const source = String(value ?? "");
  let text = "";
  const positions = [];
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index].toLocaleLowerCase();
    if (/[a-z0-9']/.test(character)) {
      text += character;
      positions.push(index);
    } else if (text && text.at(-1) !== " ") {
      text += " ";
      positions.push(index);
    }
  }
  while (text.endsWith(" ")) {
    text = text.slice(0, -1);
    positions.pop();
  }
  return { text, positions };
}

export function comparisonChord(chord) {
  const match = String(chord ?? "").match(/^([A-G][#b]?)([^/]*)(?:\/.*)?$/);
  if (!match) return String(chord ?? "");
  const [, root, suffix] = match;
  if (suffix.startsWith("m") && !suffix.startsWith("maj")) return `${root}m`;
  if (suffix.includes("sus4")) {
    return `${root}${suffix.includes("7") ? "7sus4" : "sus4"}`;
  }
  if (suffix === "7") return `${root}7`;
  return root;
}

function ratio(matched, total) {
  return total ? matched / total : 1;
}

const KEY_PITCHES = {
  C: 0,
  "C#": 1,
  Db: 1,
  D: 2,
  "D#": 3,
  Eb: 3,
  E: 4,
  F: 5,
  "F#": 6,
  Gb: 6,
  G: 7,
  "G#": 8,
  Ab: 8,
  A: 9,
  "A#": 10,
  Bb: 10,
  B: 11,
};

export function keysEquivalent(detectedKey, referenceKey) {
  const [detectedRoot, detectedMode] = String(detectedKey ?? "").split(" ");
  const [referenceRoot, referenceMode] = String(referenceKey ?? "").split(" ");
  const detectedPitch = KEY_PITCHES[detectedRoot];
  const referencePitch = KEY_PITCHES[referenceRoot];
  if (
    !Number.isInteger(detectedPitch) ||
    !Number.isInteger(referencePitch) ||
    !["major", "minor"].includes(detectedMode) ||
    !["major", "minor"].includes(referenceMode)
  ) {
    return false;
  }
  if (detectedMode === referenceMode) {
    return detectedPitch === referencePitch;
  }
  const detectedMajor =
    detectedMode === "major" ? detectedPitch : (detectedPitch + 3) % 12;
  const referenceMajor =
    referenceMode === "major" ? referencePitch : (referencePitch + 3) % 12;
  return detectedMajor === referenceMajor;
}

export function scoreChordVocabulary(referenceChords, detectedChords) {
  const reference = new Set(referenceChords.map(comparisonChord));
  const detected = new Set(detectedChords.map(comparisonChord));
  const matched = [...reference].filter((chord) => detected.has(chord)).length;
  return {
    matched,
    recall: ratio(matched, reference.size),
    precision: ratio(matched, detected.size),
    missing: [...reference].filter((chord) => !detected.has(chord)),
    extra: [...detected].filter((chord) => !reference.has(chord)),
  };
}

function transitionSet(progressions) {
  const transitions = new Set();
  for (const progression of progressions) {
    for (let index = 0; index < progression.length - 1; index += 1) {
      transitions.add(
        `${comparisonChord(progression[index])}>${
          comparisonChord(progression[index + 1])
        }`,
      );
    }
  }
  return transitions;
}

export function scoreChordTransitions(referenceProgressions, timeline) {
  const reference = transitionSet(referenceProgressions);
  const detected = transitionSet([
    timeline.map((change) => change.chord),
  ]);
  const matched = [...reference].filter((change) => detected.has(change)).length;
  return {
    matched,
    recall: ratio(matched, reference.size),
    precision: ratio(
      [...detected].filter((change) => reference.has(change)).length,
      detected.size,
    ),
    missing: [...reference].filter((change) => !detected.has(change)),
    extra: [...detected].filter((change) => !reference.has(change)),
  };
}

export function scoreTranscriptAnchors(transcript, anchors) {
  const normalized = normalizedText(transcript);
  const matched = anchors.filter((anchor) =>
    normalized.includes(normalizedText(anchor))
  );
  return {
    matched: matched.length,
    recall: ratio(matched.length, anchors.length),
    missing: anchors.filter((anchor) => !matched.includes(anchor)),
  };
}

export function scoreChordAlignment(sections, anchors) {
  const lines = sections.flatMap((section) => section.lines ?? []);
  const observations = [];
  let carriedChord = "";
  for (const line of lines) {
    const chords = [...(line.chords ?? [])].sort(
      (left, right) => left.at - right.at,
    );
    const normalized = normalizedTextWithPositions(line.lyric);
    observations.push({
      lyric: line.lyric,
      normalized,
      chords,
      carriedChord,
    });
    if (chords.length) carriedChord = chords.at(-1).chord;
  }

  const matched = [];
  const missing = [];
  const misplaced = [];
  for (const anchor of anchors) {
    const phrase = normalizedText(anchor.phrase);
    const observation = observations.find(({ normalized }) =>
      normalized.text.includes(phrase)
    );
    if (!observation) {
      missing.push(anchor);
      continue;
    }
    const normalizedIndex = observation.normalized.text.indexOf(phrase);
    const characterIndex =
      observation.normalized.positions[normalizedIndex] ?? 0;
    let activeChord = observation.carriedChord;
    for (const change of observation.chords) {
      if (change.at > characterIndex) break;
      activeChord = change.chord;
    }
    const chordAtPhrase = observation.chords.find(
      (change) => change.at === characterIndex,
    )?.chord;
    const trailingChord = observation.chords.findLast(
      (change) => change.at >= observation.lyric.length,
    )?.chord;
    const detectedChord = anchor.trailing
      ? trailingChord
      : anchor.changeAtPhrase
        ? chordAtPhrase
        : activeChord;
    if (comparisonChord(detectedChord) === comparisonChord(anchor.chord)) {
      matched.push(anchor);
    } else {
      misplaced.push({
        ...anchor,
        detected: comparisonChord(detectedChord),
      });
    }
  }
  return {
    matched: matched.length,
    recall: ratio(matched.length, anchors.length),
    missing,
    misplaced,
  };
}

export function evaluateSongQuality(reference, analysis) {
  const timeline = analysis.debug?.chordTimeline ?? [];
  const vocabulary = scoreChordVocabulary(
    reference.comparisonChords,
    timeline.map((change) => change.chord),
  );
  const transitions = scoreChordTransitions(
    reference.progressions,
    timeline,
  );
  const lyrics = scoreTranscriptAnchors(
    analysis.transcript,
    reference.lyricAnchors,
  );
  const alignment = scoreChordAlignment(
    analysis.sections ?? [],
    reference.alignmentAnchors ?? [],
  );
  const keyMatched = keysEquivalent(analysis.key, reference.soundingKey);
  return {
    id: reference.id,
    key: analysis.key,
    expectedKey: reference.soundingKey,
    keyMatched,
    vocabulary,
    transitions,
    lyrics,
    alignment,
    passed:
      vocabulary.recall >= 0.8 &&
      vocabulary.precision >= 0.75 &&
      transitions.recall >= 0.7 &&
      lyrics.recall >= 0.75 &&
      alignment.recall >= 0.6 &&
      keyMatched,
  };
}
