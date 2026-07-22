"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { adviseCapo } from "./capo";
import { BASS_SKILL_COPY, buildBassPattern } from "./bass";
import { buildChordRows, detectRepeatedChordCycle } from "./chord-view";
import { parseSection, serializeSection } from "./editor";
import {
  getAutoScrollTarget,
  transposeChord,
  transposeKey,
  transposeLabel,
} from "./music";

type SkillLevel = "Beginner" | "Intermediate" | "Expert";
type DisplayMode = "inline" | "stacked" | "chords";
type InputMode = "youtube" | "file";
type Instrument = "guitar" | "bass";

type LyricLine = {
  lyric: string;
  chords: { chord: string; at: number }[];
};

type Song = {
  id: string;
  videoId: string;
  youtubeUrl: string;
  title: string;
  artist: string;
  key: string;
  bpm: number;
  skill: SkillLevel;
  instrument: Instrument;
  chords: string[];
  sections: { label: string; lines: LyricLine[] }[];
  processedAt: string;
  transposeSteps?: number;
  capoFret?: number;
  sourceKind?: InputMode;
  bassGuide?: BassGuide;
};

type BassGuide = {
  tuning: string;
  title: string;
  instruction: string;
  count: string;
  technique: string;
  chordPlans: { chord: string; root: string; notes: string[] }[];
};

type AnalysisResult = Pick<Song, "bpm" | "key" | "chords" | "sections"> & {
  transcript: string;
  duration: number;
  instrument?: Instrument;
  bassGuide?: BassGuide;
};

type ServerAnalysisResponse = {
  source: Pick<Song, "videoId" | "youtubeUrl" | "title" | "artist"> & {
    kind: InputMode;
    thumbnail: string;
  };
  analysis: AnalysisResult;
};

type DraftSection = {
  id: string;
  label: string;
  text: string;
};

const STORAGE_KEY = "fretly-song-archive-v1";
const SCROLL_SPEED_KEY = "fretly-auto-scroll-speed-v1";
const DISPLAY_MODE_KEY = "fretly-chord-display-mode-v1";
const LOCAL_API_URL = "http://127.0.0.1:8788";

const CHORD_FINGERINGS: Record<string, { frets: string[]; fingers: number[] }> = {
  C: { frets: ["x", "3", "2", "0", "1", "0"], fingers: [0, 3, 2, 0, 1, 0] },
  G: { frets: ["3", "2", "0", "0", "0", "3"], fingers: [2, 1, 0, 0, 0, 3] },
  D: { frets: ["x", "x", "0", "2", "3", "2"], fingers: [0, 0, 0, 1, 3, 2] },
  A: { frets: ["x", "0", "2", "2", "2", "0"], fingers: [0, 0, 1, 2, 3, 0] },
  E: { frets: ["0", "2", "2", "1", "0", "0"], fingers: [0, 2, 3, 1, 0, 0] },
  Am: { frets: ["x", "0", "2", "2", "1", "0"], fingers: [0, 0, 2, 3, 1, 0] },
  Em: { frets: ["0", "2", "2", "0", "0", "0"], fingers: [0, 2, 3, 0, 0, 0] },
  Dm: { frets: ["x", "x", "0", "2", "3", "1"], fingers: [0, 0, 0, 2, 3, 1] },
  F: { frets: ["x", "x", "3", "2", "1", "1"], fingers: [0, 0, 3, 2, 1, 1] },
  B7: { frets: ["x", "2", "1", "2", "0", "2"], fingers: [0, 2, 1, 3, 0, 4] },
  C7: { frets: ["x", "3", "2", "3", "1", "0"], fingers: [0, 3, 2, 4, 1, 0] },
  D7: { frets: ["x", "x", "0", "2", "1", "2"], fingers: [0, 0, 0, 2, 1, 3] },
  E7: { frets: ["0", "2", "0", "1", "0", "0"], fingers: [0, 2, 0, 1, 0, 0] },
  G7: { frets: ["3", "2", "0", "0", "0", "1"], fingers: [3, 2, 0, 0, 0, 1] },
  A7: { frets: ["x", "0", "2", "0", "2", "0"], fingers: [0, 0, 1, 0, 2, 0] },
  A7sus4: { frets: ["x", "0", "2", "0", "3", "0"], fingers: [0, 0, 1, 0, 2, 0] },
  B7sus4: { frets: ["x", "2", "4", "2", "5", "0"], fingers: [0, 1, 2, 1, 4, 0] },
  Fmaj7: { frets: ["x", "x", "3", "2", "1", "0"], fingers: [0, 0, 3, 2, 1, 0] },
  "D/F#": { frets: ["2", "0", "0", "2", "3", "2"], fingers: [1, 0, 0, 2, 4, 3] },
  Em7: { frets: ["0", "2", "2", "0", "3", "0"], fingers: [0, 1, 2, 0, 3, 0] },
  Cadd9: { frets: ["x", "3", "2", "0", "3", "3"], fingers: [0, 2, 1, 0, 3, 4] },
  Am7: { frets: ["x", "0", "2", "0", "1", "0"], fingers: [0, 0, 2, 0, 1, 0] },
  Asus2: { frets: ["x", "0", "2", "2", "0", "0"], fingers: [0, 0, 1, 2, 0, 0] },
  Asus4: { frets: ["x", "0", "2", "2", "3", "0"], fingers: [0, 0, 1, 2, 3, 0] },
  Dsus2: { frets: ["x", "x", "0", "2", "3", "0"], fingers: [0, 0, 0, 1, 2, 0] },
  Esus4: { frets: ["0", "2", "2", "2", "0", "0"], fingers: [0, 1, 2, 3, 0, 0] },
  "F#m7": { frets: ["2", "4", "2", "2", "2", "2"], fingers: [1, 3, 1, 1, 1, 1] },
  Bm7: { frets: ["x", "2", "4", "2", "3", "2"], fingers: [0, 1, 3, 1, 2, 1] },
  Gmaj7: { frets: ["3", "2", "0", "0", "0", "2"], fingers: [3, 2, 0, 0, 0, 1] },
  Emaj9: { frets: ["0", "2", "1", "1", "0", "2"], fingers: [0, 2, 1, 1, 0, 3] },
  "B/D#": { frets: ["x", "6", "4", "4", "4", "x"], fingers: [0, 3, 1, 1, 1, 0] },
  "C#m11": { frets: ["x", "4", "4", "4", "5", "4"], fingers: [0, 1, 1, 1, 2, 1] },
  Amaj7: { frets: ["x", "0", "2", "1", "2", "0"], fingers: [0, 0, 2, 1, 3, 0] },
  "F#m9": { frets: ["2", "4", "2", "2", "2", "4"], fingers: [1, 3, 1, 1, 1, 4] },
};

const PITCH_INDEX: Record<string, number> = {
  C: 0, "C#": 1, D: 2, "D#": 3, E: 4, F: 5,
  "F#": 6, G: 7, "G#": 8, A: 9, "A#": 10, B: 11,
};

function getVideoId(value: string) {
  try {
    const url = new URL(value.trim());
    if (url.hostname === "youtu.be") return url.pathname.slice(1).split("/")[0];
    if (url.hostname.includes("youtube.com")) {
      if (url.pathname.startsWith("/shorts/")) return url.pathname.split("/")[2];
      return url.searchParams.get("v") ?? "";
    }
    return "";
  } catch {
    return "";
  }
}

function generatedFingering(chord: string) {
  const rootMatch = chord.match(/^[A-G]#?/);
  const root = rootMatch?.[0] ?? "C";
  const rootIndex = PITCH_INDEX[root] ?? 0;
  const minor = chord.includes("m") && !chord.includes("maj");
  const eShapeFret = (rootIndex - PITCH_INDEX.E + 12) % 12 || 12;
  const aShapeFret = (rootIndex - PITCH_INDEX.A + 12) % 12 || 12;
  const useEShape = eShapeFret <= aShapeFret;
  const fret = useEShape ? eShapeFret : aShapeFret;
  const values = useEShape
    ? minor
      ? [fret, fret + 2, fret + 2, fret, fret, fret]
      : [fret, fret + 2, fret + 2, fret + 1, fret, fret]
    : minor
      ? ["x", fret, fret + 2, fret + 2, fret + 1, fret]
      : ["x", fret, fret + 2, fret + 2, fret + 2, fret];
  return {
    frets: values.map(String),
    fingers: [1, 3, 4, minor ? 1 : 2, 1, 1],
  };
}

function ChordDiagram({
  chord,
  originalChord,
  compact = false,
}: {
  chord: string;
  originalChord?: string;
  compact?: boolean;
}) {
  const simpleChord = chord
    .replace(/m7b5$/, "m")
    .replace(/(maj9|maj7|add9|7sus4|sus2|sus4|7|6)$/, "")
    .replace(/(m11|m9|m7|m6)$/, "m");
  const fingering =
    CHORD_FINGERINGS[chord] ??
    CHORD_FINGERINGS[simpleChord] ??
    generatedFingering(chord);
  const numericFrets = fingering.frets
    .filter((fret) => fret !== "x" && fret !== "0")
    .map(Number);
  const baseFret = Math.max(1, Math.min(...numericFrets));
  return (
    <span className={`chord-card ${compact ? "compact" : ""}`} aria-label={`${chord} chord diagram`}>
      <strong>{chord}</strong>
      {originalChord && originalChord !== chord && (
        <small className="original-chord">Original {originalChord}</small>
      )}
      <span className="fretboard">
        <span className={`nut ${baseFret > 1 ? "shifted" : ""}`} />
        {baseFret > 1 && <span className="base-fret">{baseFret}fr</span>}
        {Array.from({ length: 5 }).map((_, row) => (
          <span className="fret-line" key={row} style={{ top: 14 + row * 17 }} />
        ))}
        {Array.from({ length: 6 }).map((_, string) => (
          <span className="string-line" key={string} style={{ left: 9 + string * 14 }} />
        ))}
        {fingering.frets.map((fret, string) =>
          fret === "x" || fret === "0" ? (
            <span
              className="string-state"
              key={string}
              style={{ left: 5 + string * 14 }}
            >
              {fret === "x" ? "×" : "○"}
            </span>
          ) : (
            <span
              className="finger-dot"
              key={string}
              style={{
                left: 3 + string * 14,
                top: 18 + Math.min(4, Number(fret) - baseFret) * 17,
              }}
            >
              {fingering.fingers[string] || ""}
            </span>
          ),
        )}
      </span>
    </span>
  );
}

function BassPatternCard({
  chord,
  originalChord,
  skill,
  compact = false,
}: {
  chord: string;
  originalChord?: string;
  skill: SkillLevel;
  compact?: boolean;
}) {
  const pattern = buildBassPattern(chord, skill);
  const strings = ["G", "D", "A", "E"] as const;
  return (
    <span
      className={`bass-card ${compact ? "compact" : ""}`}
      aria-label={`${chord} bass pattern: ${pattern.notes.join(", ")}`}
    >
      <strong>{chord}</strong>
      {originalChord && originalChord !== chord && (
        <small className="original-chord">Original {originalChord}</small>
      )}
      <span className="bass-note-sequence">
        {pattern.notes.join(" · ")}
      </span>
      <span className="bass-neck" aria-hidden="true">
        {strings.map((string) => (
          <span className="bass-string-row" key={string}>
            <b>{string}</b>
            {Array.from({ length: 8 }, (_, fret) => {
              const point = pattern.points.find(
                (candidate) =>
                  candidate.string === string && candidate.fret === fret,
              );
              return (
                <i
                  className={`${point ? "played" : ""} ${
                    point?.role === "Root" ? "root" : ""
                  }`}
                  key={fret}
                  title={point ? `${point.note} · ${point.role}` : undefined}
                >
                  {point ? point.note : ""}
                </i>
              );
            })}
          </span>
        ))}
      </span>
      <small className="bass-pattern-hint">
        {skill === "Beginner"
          ? "Play the root"
          : skill === "Intermediate"
            ? "Root · fifth · octave"
            : "Outline the chord tones"}
      </small>
    </span>
  );
}

function ChordReference({
  chord,
  originalChord,
  className = "",
  instrument = "guitar",
  skill = "Beginner",
}: {
  chord: string;
  originalChord: string;
  className?: string;
  instrument?: Instrument;
  skill?: SkillLevel;
}) {
  return (
    <span
      className={`chord-reference ${
        instrument === "bass" ? "bass-reference" : ""
      } ${className}`}
      tabIndex={0}
      aria-label={`${chord} ${instrument === "bass" ? "bass cue" : "chord"}${
        chord !== originalChord ? `, originally ${originalChord}` : ""
      }`}
    >
      <span className="chord-reference-label">{chord}</span>
      <span className="chord-tooltip" role="tooltip">
        {instrument === "bass" ? (
          <BassPatternCard
            chord={chord}
            originalChord={chord !== originalChord ? originalChord : undefined}
            skill={skill}
            compact
          />
        ) : (
          <ChordDiagram
            chord={chord}
            originalChord={chord !== originalChord ? originalChord : undefined}
            compact
          />
        )}
      </span>
    </span>
  );
}

function InlineLine({
  line,
  chordSteps,
  instrument,
  skill,
}: {
  line: LyricLine;
  chordSteps: number;
  instrument: Instrument;
  skill: SkillLevel;
}) {
  const elements: React.ReactNode[] = [];
  let cursor = 0;
  line.chords.forEach((change, index) => {
    const at = Math.max(cursor, Math.min(change.at, line.lyric.length));
    if (at > cursor) elements.push(line.lyric.slice(cursor, at));
    elements.push(
      <ChordReference
        chord={transposeChord(change.chord, chordSteps)}
        originalChord={change.chord}
        className="inline-chord"
        instrument={instrument}
        skill={skill}
        key={`${change.chord}-${index}`}
      />,
    );
    cursor = at;
  });
  elements.push(line.lyric.slice(cursor));
  return <p className="inline-line">{elements}</p>;
}

function StackedLine({
  line,
  chordSteps,
  instrument,
  skill,
}: {
  line: LyricLine;
  chordSteps: number;
  instrument: Instrument;
  skill: SkillLevel;
}) {
  const trailingChordCount = line.chords.filter(
    (change) => change.at >= line.lyric.length,
  ).length;
  const rowLength = Math.max(
    line.lyric.length + Math.max(1, trailingChordCount) * 6 + 8,
    48,
  );
  return (
    <div className="stacked-line">
      <div className="chord-row" style={{ minWidth: `${rowLength}ch` }}>
        {line.chords.map((change, index) => {
          const samePositionBefore = line.chords
            .slice(0, index)
            .filter((candidate) => candidate.at === change.at).length;
          const visualAt = change.at + samePositionBefore * 5;
          return (
            <span
              className="stacked-chord-position"
              style={{ left: `${Math.min(visualAt, rowLength - 6)}ch` }}
              key={`${change.chord}-${index}`}
            >
              <ChordReference
                chord={transposeChord(change.chord, chordSteps)}
                originalChord={change.chord}
                instrument={instrument}
                skill={skill}
              />
            </span>
          );
        })}
      </div>
      <div className="lyric-row">{line.lyric}</div>
    </div>
  );
}

function ChordOnlyView({
  song,
  soundingSteps,
  chordSteps,
  capoFret,
}: {
  song: Song;
  soundingSteps: number;
  chordSteps: number;
  capoFret: number;
}) {
  const repeatedCycle = detectRepeatedChordCycle(
    song.sections.flatMap((section) => section.lines),
  );
  return (
    <div className="chord-only-view">
      <header className="chord-view-print-header">
        <span>
          Fretly {song.instrument === "bass" ? "bass roadmap" : "chord view"}
        </span>
        <h1>{song.title}</h1>
        <p>
          {song.artist} ·{" "}
          {transposeKey(song.key, soundingSteps).replace(" major", "")} ·{" "}
          {song.bpm} BPM
          {capoFret
            ? ` · Capo ${capoFret} · ${transposeKey(song.key, chordSteps).replace(" major", "")} shapes`
            : ""}
        </p>
      </header>
      <div className="chord-parts-grid">
        {song.sections.map((section, sectionIndex) => {
          const rows = buildChordRows(section.lines, repeatedCycle);
          return (
            <article
              className="chord-part-card"
              key={`${section.label}-${sectionIndex}`}
            >
              <div className="chord-part-heading">
                <span>{String(sectionIndex + 1).padStart(2, "0")}</span>
                <h3>{section.label}</h3>
              </div>
              {rows.length ? (
                <div className="chord-sequence-list">
                  {rows.map((row, rowIndex) => (
                    <p className="chord-sequence" key={rowIndex}>
                      {row.map((originalChord, chordIndex) => (
                        <span
                          className="chord-sequence-item"
                          key={`${originalChord}-${chordIndex}`}
                        >
                          <ChordReference
                            chord={transposeChord(originalChord, chordSteps)}
                            originalChord={originalChord}
                            instrument={song.instrument}
                            skill={song.skill}
                          />
                          {chordIndex < row.length - 1 && (
                            <span className="chord-comma">,</span>
                          )}
                        </span>
                      ))}
                    </p>
                  ))}
                </div>
              ) : (
                <p className="no-chord-changes">No chord changes marked</p>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}

export default function Home() {
  const [songs, setSongs] = useState<Song[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [inputMode, setInputMode] = useState<InputMode>("youtube");
  const [instrument, setInstrument] = useState<Instrument>("guitar");
  const [skill, setSkill] = useState<SkillLevel>("Beginner");
  const [displayMode, setDisplayMode] = useState<DisplayMode>("inline");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [analysisStatus, setAnalysisStatus] = useState("");
  const [error, setError] = useState("");
  const [reanalyzingId, setReanalyzingId] = useState<string | null>(null);
  const [reanalysisMessage, setReanalysisMessage] = useState("");
  const [playerOpen, setPlayerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(true);
  const [autoScrollOn, setAutoScrollOn] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState(3);
  const [editMode, setEditMode] = useState(false);
  const [draftSections, setDraftSections] = useState<DraftSection[]>([]);
  const [editError, setEditError] = useState("");
  const scrollFrame = useRef<number | null>(null);

  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const parsed = (JSON.parse(saved) as Song[]).map((song) => ({
          ...song,
          transposeSteps: song.transposeSteps ?? 0,
          capoFret: song.capoFret ?? 0,
          sourceKind: song.sourceKind ?? (song.videoId ? "youtube" : "file"),
          instrument: song.instrument ?? "guitar",
        }));
        setSongs(parsed);
        const hashId = window.location.hash.replace("#song=", "");
        if (parsed.some((song) => song.id === hashId)) setSelectedId(hashId);
      } catch {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    }
    const savedSpeed = Number(window.localStorage.getItem(SCROLL_SPEED_KEY));
    if (savedSpeed >= 1 && savedSpeed <= 5) setAutoScrollSpeed(savedSpeed);
    const savedDisplayMode = window.localStorage.getItem(DISPLAY_MODE_KEY);
    if (
      savedDisplayMode === "inline" ||
      savedDisplayMode === "stacked" ||
      savedDisplayMode === "chords"
    ) {
      setDisplayMode(savedDisplayMode);
    }
  }, []);

  useEffect(() => {
    if (songs.length) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(songs));
  }, [songs]);

  useEffect(() => {
    window.localStorage.setItem(SCROLL_SPEED_KEY, String(autoScrollSpeed));
  }, [autoScrollSpeed]);

  useEffect(() => {
    window.localStorage.setItem(DISPLAY_MODE_KEY, displayMode);
  }, [displayMode]);

  useEffect(() => {
    if (!autoScrollOn || !selectedId) return;
    const startedAt = performance.now();
    const startedFrom = window.scrollY;
    const tick = (now: number) => {
      const maximumScroll =
        document.documentElement.scrollHeight - window.innerHeight;
      const target = getAutoScrollTarget(
        startedFrom,
        now - startedAt,
        autoScrollSpeed,
        maximumScroll,
      );
      window.scrollTo({ top: Math.round(target), behavior: "auto" });
      const atEnd = target >= maximumScroll - 1;
      if (atEnd) {
        setAutoScrollOn(false);
        return;
      }
      scrollFrame.current = window.requestAnimationFrame(tick);
    };
    scrollFrame.current = window.requestAnimationFrame(tick);
    return () => {
      if (scrollFrame.current !== null) window.cancelAnimationFrame(scrollFrame.current);
    };
  }, [autoScrollOn, autoScrollSpeed, selectedId]);

  const selectedSong = songs.find((song) => song.id === selectedId) ?? null;
  const transposeSteps = selectedSong?.transposeSteps ?? 0;
  const capoFret =
    selectedSong?.instrument === "bass" ? 0 : selectedSong?.capoFret ?? 0;
  const chordShapeSteps = transposeSteps - capoFret;
  const capoShapes =
    selectedSong && capoFret
      ? [
          ...new Set(
            selectedSong.chords.map((chord) =>
              transposeChord(chord, chordShapeSteps),
            ),
          ),
        ]
      : [];
  const filteredSongs = useMemo(
    () =>
      songs.filter((song) =>
        `${song.title} ${song.artist}`.toLowerCase().includes(search.toLowerCase()),
      ),
    [songs, search],
  );

  const analyze = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    if (inputMode === "youtube" && !getVideoId(url)) {
      setError("Paste a valid YouTube video URL to begin.");
      return;
    }
    if (inputMode === "file" && !mediaFile) {
      setError("Choose an audio or video file from this laptop.");
      return;
    }
    setIsAnalyzing(true);
    setProgress(8);
    setAnalysisStatus(
      inputMode === "youtube"
        ? "Fetching the YouTube audio on this laptop"
        : "Reading the media file on this laptop",
    );

    try {
      const form = new FormData();
      form.set("mode", inputMode);
      form.set("skill", skill);
      form.set("instrument", instrument);
      if (inputMode === "youtube") {
        form.set("youtubeUrl", url.trim());
      } else if (mediaFile) {
        form.set("file", mediaFile);
      }

      setProgress(22);
      setAnalysisStatus(
        instrument === "bass"
          ? "Transcribing lyrics and building the bass roadmap"
          : "Transcribing lyrics and mapping chord changes",
      );
      const response = await fetch(`${LOCAL_API_URL}/api/analyze`, {
        method: "POST",
        body: form,
      });
      const payload = (await response.json()) as
        | ServerAnalysisResponse
        | { error: string };
      if (!response.ok || "error" in payload) {
        throw new Error("error" in payload ? payload.error : "Local analysis failed.");
      }

      const song: Song = {
        id: `${payload.source.videoId || "local"}-${skill.toLowerCase()}-${Date.now()}`,
        videoId: payload.source.videoId,
        youtubeUrl: payload.source.youtubeUrl,
        title: payload.source.title,
        artist: payload.source.artist,
        key: payload.analysis.key,
        bpm: payload.analysis.bpm,
        skill,
        instrument,
        chords: payload.analysis.chords,
        sections: payload.analysis.sections,
        bassGuide: payload.analysis.bassGuide,
        processedAt: new Date().toISOString(),
        transposeSteps: 0,
        capoFret: 0,
        sourceKind: payload.source.kind,
      };
      setProgress(100);
      setAnalysisStatus(
        instrument === "bass" ? "Bass roadmap ready" : "Chord sheet ready",
      );
      setSongs((current) => [song, ...current]);
      setSelectedId(song.id);
      window.location.hash = `song=${song.id}`;
      setPlayerOpen(false);
      setUrl("");
      setMediaFile(null);
    } catch (analysisError) {
      setError(
        analysisError instanceof Error
          ? analysisError.message
          : "The laptop analysis server could not finish.",
      );
    } finally {
      setIsAnalyzing(false);
      setAnalysisStatus("");
      setProgress(0);
    }
  };

  const openSong = (id: string) => {
    setSelectedId(id);
    setReanalysisMessage("");
    setPlayerOpen(false);
    setAutoScrollOn(false);
    setEditMode(false);
    setDraftSections([]);
    setEditError("");
    window.location.hash = `song=${id}`;
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const newAnalysis = () => {
    setSelectedId(null);
    setReanalysisMessage("");
    setPlayerOpen(false);
    setAutoScrollOn(false);
    setEditMode(false);
    setDraftSections([]);
    setEditError("");
    window.history.replaceState(null, "", window.location.pathname);
  };

  const reanalyzeSong = async () => {
    if (!selectedSong || reanalyzingId) return;
    const youtubeUrl =
      selectedSong.youtubeUrl ||
      (selectedSong.videoId
        ? `https://www.youtube.com/watch?v=${selectedSong.videoId}`
        : "");
    if (!youtubeUrl) {
      setReanalysisMessage(
        "Reanalysis is available for archived YouTube songs that still have their video URL.",
      );
      return;
    }

    const archivedSong = selectedSong;
    setReanalyzingId(archivedSong.id);
    setReanalysisMessage("");
    setProgress(8);
    setAnalysisStatus("Fetching the YouTube audio on this laptop");
    setAutoScrollOn(false);
    setEditMode(false);

    try {
      const form = new FormData();
      form.set("mode", "youtube");
      form.set("skill", archivedSong.skill);
      form.set("instrument", archivedSong.instrument ?? "guitar");
      form.set("youtubeUrl", youtubeUrl);
      setProgress(22);
      setAnalysisStatus(
        archivedSong.instrument === "bass"
          ? "Reprocessing lyrics and bass guidance"
          : "Reprocessing lyrics and chord changes",
      );

      const response = await fetch(`${LOCAL_API_URL}/api/analyze`, {
        method: "POST",
        body: form,
      });
      const payload = (await response.json()) as
        | ServerAnalysisResponse
        | { error: string };
      if (!response.ok || "error" in payload) {
        throw new Error(
          "error" in payload ? payload.error : "Local reanalysis failed.",
        );
      }

      const refreshedSong: Song = {
        ...archivedSong,
        videoId: payload.source.videoId,
        youtubeUrl: payload.source.youtubeUrl || youtubeUrl,
        title: payload.source.title,
        artist: payload.source.artist,
        key: payload.analysis.key,
        bpm: payload.analysis.bpm,
        chords: payload.analysis.chords,
        sections: payload.analysis.sections,
        instrument: archivedSong.instrument ?? "guitar",
        bassGuide: payload.analysis.bassGuide,
        processedAt: new Date().toISOString(),
        transposeSteps: 0,
        capoFret: 0,
        sourceKind: "youtube",
      };
      setProgress(100);
      setAnalysisStatus("Latest analysis ready");
      setSongs((current) =>
        current.map((song) =>
          song.id === archivedSong.id ? refreshedSong : song,
        ),
      );
      setPlayerOpen(false);
      setDraftSections([]);
      setEditError("");
      setReanalysisMessage(
        archivedSong.instrument === "bass"
          ? "Song updated with the latest transcription and bass analysis."
          : "Song updated with the latest transcription and chord analysis.",
      );
    } catch (analysisError) {
      setReanalysisMessage(
        analysisError instanceof Error
          ? analysisError.message
          : "The laptop analysis server could not reanalyze this song.",
      );
    } finally {
      setReanalyzingId(null);
      setAnalysisStatus("");
      setProgress(0);
    }
  };

  const removeSong = (id: string) => {
    const next = songs.filter((song) => song.id !== id);
    setSongs(next);
    if (selectedId === id) newAnalysis();
    if (!next.length) window.localStorage.removeItem(STORAGE_KEY);
  };

  const setSongTranspose = (steps: number) => {
    if (!selectedSong) return;
    const clamped = Math.max(-11, Math.min(11, steps));
    setSongs((current) =>
      current.map((song) =>
        song.id === selectedSong.id
          ? { ...song, transposeSteps: clamped, capoFret: 0 }
          : song,
      ),
    );
  };

  const useCapoAdvisor = () => {
    if (!selectedSong) return;
    const occurrences = selectedSong.sections.flatMap((section) =>
      section.lines.flatMap((line) =>
        line.chords.map((change) => change.chord),
      ),
    );
    const advice = adviseCapo(
      occurrences.length ? occurrences : selectedSong.chords,
    );
    if (!advice.recommended) {
      window.alert(
        "This song is already in its simplest practical beginner position. No capo would make the chord shapes meaningfully easier, so the music was left unchanged.",
      );
      return;
    }
    setSongs((current) =>
      current.map((song) =>
        song.id === selectedSong.id
          ? { ...song, capoFret: advice.capoFret, transposeSteps: 0 }
          : song,
      ),
    );
  };

  const removeCapo = () => {
    if (!selectedSong) return;
    setSongs((current) =>
      current.map((song) =>
        song.id === selectedSong.id ? { ...song, capoFret: 0 } : song,
      ),
    );
  };

  const selectDisplayMode = (mode: DisplayMode) => {
    setDisplayMode(mode);
    if (mode === "chords") setAutoScrollOn(false);
  };

  const beginEditing = () => {
    if (!selectedSong) return;
    setAutoScrollOn(false);
    setEditError("");
    setDraftSections(
      selectedSong.sections.map((section, index) => ({
        id: `${selectedSong.id}-${index}-${Date.now()}`,
        label: section.label,
        text: serializeSection(section.lines),
      })),
    );
    setEditMode(true);
  };

  const updateDraftSection = (
    id: string,
    changes: Partial<Pick<DraftSection, "label" | "text">>,
  ) => {
    setDraftSections((current) =>
      current.map((section) =>
        section.id === id ? { ...section, ...changes } : section,
      ),
    );
  };

  const moveDraftSection = (index: number, direction: -1 | 1) => {
    setDraftSections((current) => {
      const destination = index + direction;
      if (destination < 0 || destination >= current.length) return current;
      const next = [...current];
      [next[index], next[destination]] = [next[destination], next[index]];
      return next;
    });
  };

  const saveEdits = () => {
    if (!selectedSong) return;
    const sections = draftSections
      .map((section, index) => ({
        label: section.label.trim() || `Part ${String.fromCharCode(65 + index)}`,
        lines: parseSection(section.text),
      }))
      .filter((section) => section.lines.length);
    if (!sections.length) {
      setEditError("Keep at least one lyric line before saving.");
      return;
    }
    const chords = [
      ...new Set(
        sections.flatMap((section) =>
          section.lines.flatMap((line) =>
            line.chords.map((change) => change.chord),
          ),
        ),
      ),
    ];
    setSongs((current) =>
      current.map((song) =>
        song.id === selectedSong.id ? { ...song, sections, chords } : song,
      ),
    );
    setEditMode(false);
    setDraftSections([]);
    setEditError("");
  };

  return (
    <main
      className={`app-shell ${
        selectedSong && displayMode === "chords"
          ? "chord-view-selected"
          : ""
      } ${selectedSong?.instrument === "bass" ? "bass-song" : ""}`}
    >
      <header className="topbar">
        <button className="brand" onClick={newAnalysis} aria-label="Fretly home">
          <span className="brand-mark"><i /><i /><i /></span>
          <span>fretly</span>
        </button>
        <div className="privacy-pill">
          <span className="status-dot" />
          Local processing
        </div>
        <button className="new-song" onClick={newAnalysis}>
          <span>＋</span> New song
        </button>
      </header>

      <div className={`workspace ${archiveOpen ? "" : "archive-collapsed"}`}>
        <aside className="archive-panel">
          <div className="archive-heading">
            <div>
              <span className="eyebrow">Your library</span>
              <h2>Song archive</h2>
            </div>
            <button
              className="icon-button"
              aria-label={archiveOpen ? "Collapse archive" : "Expand archive"}
              onClick={() => setArchiveOpen((value) => !value)}
            >
              {archiveOpen ? "‹" : "›"}
            </button>
          </div>

          {archiveOpen && (
            <>
              <label className="search-box">
                <span>⌕</span>
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search your songs"
                  aria-label="Search archived songs"
                />
              </label>
              <div className="archive-list">
                {filteredSongs.length ? (
                  filteredSongs.map((song) => (
                    <article
                      className={`archive-card ${selectedId === song.id ? "active" : ""}`}
                      key={song.id}
                    >
                      <button className="archive-card-main" onClick={() => openSong(song.id)}>
                        {song.videoId ? (
                          <img
                            src={`https://i.ytimg.com/vi/${song.videoId}/mqdefault.jpg`}
                            alt=""
                          />
                        ) : (
                          <span className="archive-local-art" aria-hidden="true">♪</span>
                        )}
                        <span>
                          <strong>{song.title}</strong>
                          <small>{song.artist}</small>
                          <em>
                            {song.instrument === "bass" ? "Bass" : "Guitar"} ·{" "}
                            {song.skill} ·{" "}
                            {transposeKey(song.key, song.transposeSteps ?? 0).replace(" major", "")}
                            {(song.capoFret ?? 0) > 0
                              ? ` · capo ${song.capoFret}`
                              : ""}
                            {(song.transposeSteps ?? 0) !== 0
                              ? ` · original ${song.key.replace(" major", "")}`
                              : ""}
                          </em>
                        </span>
                      </button>
                      <button
                        className="delete-song"
                        onClick={() => removeSong(song.id)}
                        aria-label={`Remove ${song.title}`}
                      >
                        ×
                      </button>
                    </article>
                  ))
                ) : (
                  <div className="archive-empty">
                    <span>♫</span>
                    <p>{search ? "No songs match that search." : "Processed songs will live here."}</p>
                  </div>
                )}
              </div>
              <div className="storage-note">
                <span>◉</span>
                <p><strong>Private by design</strong>Your archive stays in this browser.</p>
              </div>
            </>
          )}
        </aside>

        <section className="content">
          {!selectedSong ? (
            <div className="home-view">
              <div className="hero-copy">
                <span className="eyebrow coral">Listen · Learn · Play</span>
                <h1>Turn any song into<br /><em>your next session.</em></h1>
                <p>
                  Choose a YouTube link or a media file and get a guitar- or
                  bass-ready arrangement synchronized with the lyrics.
                </p>
              </div>

              <form className="analyze-card" onSubmit={analyze}>
                <div className="form-title">
                  <span className="youtube-mark">{inputMode === "youtube" ? "▶" : "♪"}</span>
                  <div>
                    <strong>Choose one song source</strong>
                    <small>Processed by the private server on this laptop</small>
                  </div>
                </div>
                <div className="source-picker" aria-label="Song source">
                  <button
                    type="button"
                    className={inputMode === "youtube" ? "selected" : ""}
                    onClick={() => {
                      setInputMode("youtube");
                      setMediaFile(null);
                      setError("");
                    }}
                  >
                    <span>▶</span>
                    <strong>YouTube URL</strong>
                    <small>Server retrieves the audio</small>
                  </button>
                  <button
                    type="button"
                    className={inputMode === "file" ? "selected" : ""}
                    onClick={() => {
                      setInputMode("file");
                      setUrl("");
                      setError("");
                    }}
                  >
                    <span>♪</span>
                    <strong>Local file</strong>
                    <small>Audio or video from this laptop</small>
                  </button>
                </div>
                {inputMode === "youtube" ? (
                  <label className="url-field">
                    <span>YouTube URL</span>
                    <div>
                      <span className="link-icon">↗</span>
                      <input
                        value={url}
                        onChange={(event) => setUrl(event.target.value)}
                        placeholder="https://youtube.com/watch?v=..."
                        aria-describedby="url-error"
                        disabled={isAnalyzing}
                      />
                    </div>
                  </label>
                ) : (
                  <label className={`media-picker ${mediaFile ? "has-file" : ""}`}>
                    <input
                      type="file"
                      accept="audio/*,video/*"
                      onChange={(event) => setMediaFile(event.target.files?.[0] ?? null)}
                      disabled={isAnalyzing}
                    />
                    <span className="media-icon">{mediaFile ? "✓" : "♪"}</span>
                    <span>
                      <strong>{mediaFile ? mediaFile.name : "Choose a song file"}</strong>
                      <small>
                        {mediaFile
                          ? `${(mediaFile.size / 1024 / 1024).toFixed(1)} MB · ready for local analysis`
                          : "MP3, M4A, WAV, MP4, MOV, and other common formats"}
                      </small>
                    </span>
                    <b>{mediaFile ? "Change" : "Browse"}</b>
                  </label>
                )}
                {error && <p className="field-error" id="url-error">{error}</p>}
                <fieldset className="instrument-fieldset">
                  <legend>Choose your instrument</legend>
                  <div className="instrument-picker">
                    <label className={instrument === "guitar" ? "selected" : ""}>
                      <input
                        type="radio"
                        name="instrument"
                        value="guitar"
                        checked={instrument === "guitar"}
                        onChange={() => setInstrument("guitar")}
                      />
                      <span className="instrument-icon" aria-hidden="true">♮</span>
                      <strong>Guitar</strong>
                      <small>Chords, shapes, capo & strumming</small>
                    </label>
                    <label className={instrument === "bass" ? "selected" : ""}>
                      <input
                        type="radio"
                        name="instrument"
                        value="bass"
                        checked={instrument === "bass"}
                        onChange={() => setInstrument("bass")}
                      />
                      <span className="instrument-icon bass" aria-hidden="true">𝄢</span>
                      <strong>Bass guitar</strong>
                      <small>Root notes, fret positions & groove</small>
                    </label>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>Choose your playing level</legend>
                  <div className="skill-picker">
                    {(["Beginner", "Intermediate", "Expert"] as SkillLevel[]).map((level) => (
                      <label className={skill === level ? "selected" : ""} key={level}>
                        <input
                          type="radio"
                          name="skill"
                          value={level}
                          checked={skill === level}
                          onChange={() => setSkill(level)}
                        />
                        <span className="level-icon">{level === "Beginner" ? "I" : level === "Intermediate" ? "II" : "III"}</span>
                        <strong>{level}</strong>
                        <small>
                          {instrument === "bass"
                            ? BASS_SKILL_COPY[level]
                            : level === "Beginner"
                              ? "Open chords"
                              : level === "Intermediate"
                                ? "Richer voicings"
                                : "Full harmony"}
                        </small>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <button className="analyze-button" disabled={isAnalyzing}>
                  {isAnalyzing ? (
                    <><span className="spinner" /> {analysisStatus} · {progress}%</>
                  ) : (
                    <>
                      Analyze for {instrument === "bass" ? "bass" : "guitar"}{" "}
                      <span>→</span>
                    </>
                  )}
                </button>
                {isAnalyzing && (
                  <div className="progress-track" aria-label={`Analysis ${progress}% complete`}>
                    <span style={{ width: `${progress}%` }} />
                  </div>
                )}
                <div className="local-assurance">
                  <span>◇</span>
                  <p>
                    <strong>Everything runs on this laptop</strong>
                    The local server handles media, transcription, and chord detection;
                    its speech model is cached after the first run.
                  </p>
                </div>
                <aside className="ai-notice" aria-label="AI analysis notice">
                  <span aria-hidden="true">AI</span>
                  <p>
                    <strong>AI-assisted results may need correction</strong>
                    Fretly uses AI to transcribe lyrics and determine chords. AI can
                    mishear words or suggest incorrect chords. After analysis, use{" "}
                    <b>Edit</b> to correct the lyrics, chord positions, lines, and
                    song sections. Your changes are saved in this browser.
                  </p>
                </aside>
              </form>

              <div className="workflow-strip">
                <span><b>01</b><i>♪</i><strong>Listen</strong><small>Map the song structure</small></span>
                <span><b>02</b><i>≋</i><strong>Transcribe</strong><small>Align words to timing</small></span>
                <span><b>03</b><i>♮</i><strong>Arrange</strong><small>Match your skill level</small></span>
              </div>
              <p className="prototype-note">
                YouTube and local-file processing are separate paths. Nothing is
                uploaded to Fretly or stored in a cloud database.
              </p>
            </div>
          ) : (
            <div className="song-view">
              <div className="song-hero">
                <div className="thumbnail-wrap">
                  {selectedSong.videoId ? (
                    <>
                      <img
                        src={`https://i.ytimg.com/vi/${selectedSong.videoId}/hqdefault.jpg`}
                        alt={`YouTube thumbnail for ${selectedSong.title}`}
                      />
                      <button onClick={() => setPlayerOpen((value) => !value)}>
                        <span>▶</span>{playerOpen ? "Close player" : "Play song"}
                      </button>
                    </>
                  ) : (
                    <div className="local-song-art">
                      <span>♪</span>
                      <strong>Local media</strong>
                      <small>Analyzed on this laptop</small>
                    </div>
                  )}
                </div>
                <div className="song-title-block">
                  <div className="song-title-actions">
                    <button className="back-link" onClick={newAnalysis}>
                      ← New analysis
                    </button>
                    {selectedSong.videoId && (
                      <button
                        className="reanalyze-song"
                        onClick={reanalyzeSong}
                        disabled={reanalyzingId !== null}
                      >
                        {reanalyzingId === selectedSong.id ? (
                          <>
                            <span className="spinner" />
                            {analysisStatus} · {progress}%
                          </>
                        ) : (
                          <>↻ Reanalyze song</>
                        )}
                      </button>
                    )}
                  </div>
                  <span className="eyebrow coral">Ready to play</span>
                  <h1>{selectedSong.title}</h1>
                  <p>{selectedSong.artist}</p>
                  <div className="song-stats">
                    <span>
                      <small>PLAYING KEY</small>
                      <strong>{transposeKey(selectedSong.key, transposeSteps).replace(" major", "")}</strong>
                    </span>
                    <span>
                      <small>ORIGINAL KEY</small>
                      <strong>{selectedSong.key.replace(" major", "")}</strong>
                    </span>
                    {capoFret > 0 && (
                      <span>
                        <small>CAPO</small>
                        <strong>Fret {capoFret}</strong>
                      </span>
                    )}
                    <span><small>TEMPO</small><strong>{selectedSong.bpm} <i>BPM</i></strong></span>
                    <span><small>LEVEL</small><strong>{selectedSong.skill}</strong></span>
                    <span>
                      <small>INSTRUMENT</small>
                      <strong>
                        {selectedSong.instrument === "bass"
                          ? "Bass guitar"
                          : "Guitar"}
                      </strong>
                    </span>
                  </div>
                </div>
              </div>

              {reanalyzingId === selectedSong.id && (
                <div
                  className="reanalysis-progress"
                  aria-label={`Reanalysis ${progress}% complete`}
                >
                  <span style={{ width: `${progress}%` }} />
                </div>
              )}
              {reanalysisMessage && (
                <p
                  className={`reanalysis-message ${
                    reanalysisMessage.startsWith("Song updated")
                      ? "success"
                      : "error"
                  }`}
                  role="status"
                >
                  {reanalysisMessage}
                </p>
              )}

              {playerOpen && selectedSong.videoId && (
                <div className="video-player">
                  <iframe
                    src={`https://www.youtube.com/embed/${selectedSong.videoId}?autoplay=1`}
                    title={`Play ${selectedSong.title} on YouTube`}
                    allow="autoplay; encrypted-media; picture-in-picture"
                    allowFullScreen
                  />
                </div>
              )}

              <section
                className={`practice-controls ${
                  selectedSong.instrument === "bass" ? "bass-controls" : ""
                }`}
                aria-label="Practice controls"
              >
                <div className="practice-control transpose-control">
                  <span className="control-icon">♮</span>
                  <div className="control-copy">
                    <span className="eyebrow">Transpose</span>
                    <strong>{transposeLabel(transposeSteps)}</strong>
                    <small>
                      Original {selectedSong.key.replace(" major", "")} · Playing{" "}
                      {transposeKey(selectedSong.key, transposeSteps).replace(" major", "")}
                    </small>
                  </div>
                  <div className="stepper" aria-label="Transpose chord sheet">
                    <button
                      onClick={() => setSongTranspose(transposeSteps - 1)}
                      disabled={transposeSteps <= -11}
                      aria-label="Transpose down one semitone"
                    >
                      −
                    </button>
                    <button
                      className="reset-transpose"
                      onClick={() => setSongTranspose(0)}
                      disabled={transposeSteps === 0}
                    >
                      Reset
                    </button>
                    <button
                      onClick={() => setSongTranspose(transposeSteps + 1)}
                      disabled={transposeSteps >= 11}
                      aria-label="Transpose up one semitone"
                    >
                      +
                    </button>
                  </div>
                </div>

                {selectedSong.instrument === "guitar" && (
                  <div className={`practice-control capo-control ${capoFret ? "active" : ""}`}>
                    <span className="control-icon">⌃</span>
                    <div className="control-copy">
                      <span className="eyebrow">Capo advisor</span>
                      <strong>
                        {capoFret ? `Capo fret ${capoFret}` : "Easier chords"}
                      </strong>
                      <small>
                        {capoFret
                          ? `${transposeKey(selectedSong.key, chordShapeSteps).replace(" major", "")} shapes · sounds in ${selectedSong.key.replace(" major", "")}`
                          : "Fewer barre chords"}
                      </small>
                    </div>
                    <button
                      className="capo-toggle"
                      onClick={capoFret ? removeCapo : useCapoAdvisor}
                      aria-label={
                        capoFret
                          ? "Remove capo arrangement"
                          : "Get a capo recommendation"
                      }
                    >
                      {capoFret ? "Remove" : "Advise"}
                    </button>
                  </div>
                )}

                <div className={`practice-control scroll-control ${autoScrollOn ? "active" : ""}`}>
                  <span className="control-icon">↧</span>
                  <div className="control-copy">
                    <span className="eyebrow">Hands-free</span>
                    <strong>Auto-scroll</strong>
                    <label>
                      <span>Speed</span>
                      <input
                        type="range"
                        min="1"
                        max="5"
                        step="1"
                        value={autoScrollSpeed}
                        onChange={(event) => setAutoScrollSpeed(Number(event.target.value))}
                        aria-label="Auto-scroll speed"
                      />
                      <b>{autoScrollSpeed}/5</b>
                    </label>
                  </div>
                  <button
                    className="scroll-toggle"
                    onClick={() => setAutoScrollOn((value) => !value)}
                    aria-pressed={autoScrollOn}
                  >
                    {autoScrollOn ? "Pause" : "Start"}
                  </button>
                </div>

                <button className="print-control" onClick={() => window.print()}>
                  <span>▧</span>
                  <strong>
                    {displayMode === "chords"
                      ? selectedSong.instrument === "bass"
                        ? "Print bass roadmap"
                        : "Print chord view"
                      : "Print song"}
                  </strong>
                  <small>
                    {displayMode === "chords"
                      ? "Compact progressions only"
                      : selectedSong.instrument === "bass"
                        ? "Details, note maps & sheet"
                        : "Details, shapes & sheet"}
                  </small>
                </button>
              </section>

              {selectedSong.instrument === "guitar" && capoFret > 0 && (
                <div className="capo-advice-note" role="status">
                  <span>⌃</span>
                  <p>
                    <strong>Capo {capoFret} keeps you in the video&apos;s {selectedSong.key.replace(" major", "")} key.</strong>
                    Play the easier shapes{" "}
                    <b>{capoShapes.join(", ")}</b>. The capo raises them back to
                    the original sounding key.
                  </p>
                </div>
              )}

              {selectedSong.instrument === "bass" && selectedSong.bassGuide && (
                <section className="bass-guide" aria-label="Bass playing plan">
                  <div className="bass-guide-heading">
                    <span className="bass-guide-mark">𝄢</span>
                    <div>
                      <span className="eyebrow">Bass playing plan</span>
                      <h2>{selectedSong.bassGuide.title}</h2>
                    </div>
                    <span className="bass-tuning">
                      <small>STANDARD TUNING</small>
                      <strong>{selectedSong.bassGuide.tuning}</strong>
                    </span>
                  </div>
                  <div className="bass-guide-grid">
                    <p>
                      <small>YOUR PART</small>
                      <strong>{selectedSong.bassGuide.instruction}</strong>
                    </p>
                    <p>
                      <small>COUNT IT</small>
                      <b>{selectedSong.bassGuide.count}</b>
                    </p>
                    <p>
                      <small>TECHNIQUE</small>
                      <strong>{selectedSong.bassGuide.technique}</strong>
                    </p>
                  </div>
                </section>
              )}

              {displayMode !== "chords" && (
                <section className="chord-overview">
                  <div className="section-heading">
                    <div>
                      <span className="eyebrow">
                        {selectedSong.instrument === "bass"
                          ? "Four-string note maps"
                          : "Chord shapes"}
                      </span>
                      <h2>
                        {selectedSong.instrument === "bass"
                          ? "Your bass palette"
                          : "Your chord palette"}
                      </h2>
                    </div>
                    <span className="chord-count">
                      {selectedSong.chords.length}{" "}
                      {selectedSong.instrument === "bass" ? "bass cues" : "chords"}
                    </span>
                  </div>
                  <div className="chord-grid">
                    {selectedSong.chords.map((originalChord) => {
                      const chord = transposeChord(originalChord, chordShapeSteps);
                      return selectedSong.instrument === "bass" ? (
                        <BassPatternCard
                          chord={chord}
                          originalChord={chordShapeSteps ? originalChord : undefined}
                          skill={selectedSong.skill}
                          key={originalChord}
                        />
                      ) : (
                        <ChordDiagram
                          chord={chord}
                          originalChord={chordShapeSteps ? originalChord : undefined}
                          key={originalChord}
                        />
                      );
                    })}
                  </div>
                </section>
              )}

              <section className="sheet">
                <div className="sheet-toolbar">
                  <div>
                    <span className="eyebrow">
                      {selectedSong.instrument === "bass"
                        ? "Bass arrangement"
                        : "Chord sheet"}
                    </span>
                    <h2>
                      {editMode
                        ? "Edit lyrics & chords"
                        : displayMode === "chords"
                          ? selectedSong.instrument === "bass"
                            ? "Bass roadmap"
                            : "Chord view"
                          : selectedSong.instrument === "bass"
                            ? "Lyrics & bass cues"
                            : "Lyrics & chords"}
                    </h2>
                  </div>
                  <div className="sheet-toolbar-actions">
                    {!editMode && (
                      <div className="view-toggle" aria-label="Chord display style">
                        <button
                          className={displayMode === "inline" ? "active" : ""}
                          onClick={() => selectDisplayMode("inline")}
                          aria-pressed={displayMode === "inline"}
                        >
                          <span>[C] words</span> Inline
                        </button>
                        <button
                          className={displayMode === "stacked" ? "active" : ""}
                          onClick={() => selectDisplayMode("stacked")}
                          aria-pressed={displayMode === "stacked"}
                        >
                          <span>C&nbsp;&nbsp;&nbsp; G<br />words</span> Stacked
                        </button>
                        <button
                          className={displayMode === "chords" ? "active" : ""}
                          onClick={() => selectDisplayMode("chords")}
                          aria-pressed={displayMode === "chords"}
                        >
                          <span>A · D · E</span>{" "}
                          {selectedSong.instrument === "bass"
                            ? "Bass view"
                            : "Chord view"}
                        </button>
                      </div>
                    )}
                    {!editMode && (
                      <button className="edit-sheet-button" onClick={beginEditing}>
                        <span>✎</span> Edit
                      </button>
                    )}
                  </div>
                </div>

                {editMode ? (
                  <div className="sheet-editor">
                    <div className="edit-guidance">
                      <span>✎</span>
                      <p>
                        <strong>Edit words, lines, sections, and chords</strong>
                        Put a chord directly before the word where it changes, such as{" "}
                        <code>[C]Almost heaven</code>. When moving lyrics between
                        sections, move their bracketed chord markers with them.
                        Chords are edited in the original key; your transpose or
                        capo arrangement is applied afterward.
                      </p>
                    </div>

                    <div className="edit-sections">
                      {draftSections.map((section, index) => (
                        <article className="edit-section-card" key={section.id}>
                          <div className="edit-section-heading">
                            <label>
                              <span>Section name</span>
                              <input
                                value={section.label}
                                onChange={(event) =>
                                  updateDraftSection(section.id, {
                                    label: event.target.value,
                                  })
                                }
                                aria-label={`Section ${index + 1} name`}
                              />
                            </label>
                            <div className="edit-section-actions">
                              <button
                                onClick={() => moveDraftSection(index, -1)}
                                disabled={index === 0}
                                aria-label={`Move ${section.label} up`}
                              >
                                ↑
                              </button>
                              <button
                                onClick={() => moveDraftSection(index, 1)}
                                disabled={index === draftSections.length - 1}
                                aria-label={`Move ${section.label} down`}
                              >
                                ↓
                              </button>
                              <button
                                className="remove-edit-section"
                                onClick={() =>
                                  setDraftSections((current) =>
                                    current.filter((item) => item.id !== section.id),
                                  )
                                }
                                aria-label={`Remove ${section.label}`}
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                          <label className="section-text-editor">
                            <span>Lyrics with chord markers · one lyric line per row</span>
                            <textarea
                              value={section.text}
                              rows={Math.max(5, section.text.split("\n").length + 1)}
                              onChange={(event) =>
                                updateDraftSection(section.id, {
                                  text: event.target.value,
                                })
                              }
                              aria-label={`Edit lyrics and chords for ${section.label}`}
                              spellCheck
                            />
                          </label>
                        </article>
                      ))}
                    </div>

                    <button
                      className="add-edit-section"
                      onClick={() =>
                        setDraftSections((current) => [
                          ...current,
                          {
                            id: `new-${Date.now()}-${current.length}`,
                            label: `Part ${String.fromCharCode(65 + current.length)}`,
                            text: "",
                          },
                        ])
                      }
                    >
                      ＋ Add section
                    </button>

                    {editError && <p className="edit-error">{editError}</p>}
                    <div className="edit-save-bar">
                      <button
                        className="cancel-edit"
                        onClick={() => {
                          setEditMode(false);
                          setDraftSections([]);
                          setEditError("");
                        }}
                      >
                        Cancel
                      </button>
                      <button className="save-edits" onClick={saveEdits}>
                        Save changes
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {displayMode === "chords" ? (
                      <ChordOnlyView
                        song={selectedSong}
                        soundingSteps={transposeSteps}
                        chordSteps={chordShapeSteps}
                        capoFret={capoFret}
                      />
                    ) : (
                      <>
                        <div className={`song-sheet ${displayMode}`}>
                          {selectedSong.sections.map((section, sectionIndex) => (
                            <div
                              className="song-section"
                              key={`${section.label}-${sectionIndex}`}
                            >
                              <h3>{section.label}</h3>
                              {section.lines.map((line, index) =>
                                displayMode === "inline" ? (
                                  <InlineLine
                                    line={line}
                                    chordSteps={chordShapeSteps}
                                    instrument={selectedSong.instrument}
                                    skill={selectedSong.skill}
                                    key={index}
                                  />
                                ) : (
                                  <StackedLine
                                    line={line}
                                    chordSteps={chordShapeSteps}
                                    instrument={selectedSong.instrument}
                                    skill={selectedSong.skill}
                                    key={index}
                                  />
                                ),
                              )}
                            </div>
                          ))}
                        </div>
                        <div className="sheet-footer">
                          {selectedSong.instrument === "bass" ? (
                            <>
                              <span>𝄢 Bass pulse</span>
                              <strong>
                                {selectedSong.bassGuide?.count ??
                                  "1 — 2 — 3 — 4 —"}
                              </strong>
                              <small>
                                Follow each chord marker at {selectedSong.bpm} BPM
                              </small>
                            </>
                          ) : (
                            <>
                              <span>♩ Suggested strum</span>
                              <strong>↓ &nbsp;↓↑&nbsp; ↑↓↑</strong>
                              <small>
                                Keep it relaxed at {selectedSong.bpm} BPM
                              </small>
                            </>
                          )}
                        </div>
                      </>
                    )}
                  </>
                )}
              </section>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
