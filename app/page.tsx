"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { transposeChord, transposeKey, transposeLabel } from "./music";

type SkillLevel = "Beginner" | "Intermediate" | "Expert";
type DisplayMode = "inline" | "stacked";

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
  chords: string[];
  sections: { label: string; lines: LyricLine[] }[];
  processedAt: string;
  transposeSteps?: number;
};

type AnalysisResult = Pick<Song, "bpm" | "key" | "chords" | "sections"> & {
  transcript: string;
};

const STORAGE_KEY = "fretly-song-archive-v1";
const SCROLL_SPEED_KEY = "fretly-auto-scroll-speed-v1";

const CHORD_FINGERINGS: Record<string, { frets: string[]; fingers: number[] }> = {
  C: { frets: ["x", "3", "2", "0", "1", "0"], fingers: [0, 3, 2, 0, 1, 0] },
  G: { frets: ["3", "2", "0", "0", "0", "3"], fingers: [2, 1, 0, 0, 0, 3] },
  Am: { frets: ["x", "0", "2", "2", "1", "0"], fingers: [0, 0, 2, 3, 1, 0] },
  F: { frets: ["1", "3", "3", "2", "1", "1"], fingers: [1, 3, 4, 2, 1, 1] },
  "D/F#": { frets: ["2", "0", "0", "2", "3", "2"], fingers: [1, 0, 0, 2, 4, 3] },
  Em7: { frets: ["0", "2", "2", "0", "3", "0"], fingers: [0, 1, 2, 0, 3, 0] },
  Cadd9: { frets: ["x", "3", "2", "0", "3", "3"], fingers: [0, 2, 1, 0, 3, 4] },
  Am7: { frets: ["x", "0", "2", "0", "1", "0"], fingers: [0, 0, 2, 0, 1, 0] },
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

function titleFromFile(fileName: string) {
  return fileName
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "Untitled song";
}

function resampleTo16k(buffer: AudioBuffer) {
  const sourceLength = buffer.length;
  const channels = buffer.numberOfChannels;
  const targetLength = Math.floor((sourceLength * 16000) / buffer.sampleRate);
  const mono = new Float32Array(targetLength);
  for (let index = 0; index < targetLength; index += 1) {
    const sourcePosition = (index * buffer.sampleRate) / 16000;
    const left = Math.floor(sourcePosition);
    const right = Math.min(sourceLength - 1, left + 1);
    const mix = sourcePosition - left;
    let sample = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const data = buffer.getChannelData(channel);
      sample += data[left] * (1 - mix) + data[right] * mix;
    }
    mono[index] = sample / channels;
  }
  return mono;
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
  const simpleChord = chord.replace(/(maj9|m11|add9|m7)$/, (suffix) =>
    suffix === "m11" || suffix === "m7" ? "m" : "",
  );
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

function ChordReference({
  chord,
  originalChord,
  className = "",
}: {
  chord: string;
  originalChord: string;
  className?: string;
}) {
  return (
    <span
      className={`chord-reference ${className}`}
      tabIndex={0}
      aria-label={`${chord} chord${chord !== originalChord ? `, originally ${originalChord}` : ""}`}
    >
      <span className="chord-reference-label">{chord}</span>
      <span className="chord-tooltip" role="tooltip">
        <ChordDiagram
          chord={chord}
          originalChord={chord !== originalChord ? originalChord : undefined}
          compact
        />
      </span>
    </span>
  );
}

function InlineLine({ line, transposeSteps }: { line: LyricLine; transposeSteps: number }) {
  const elements: React.ReactNode[] = [];
  let cursor = 0;
  line.chords.forEach((change, index) => {
    const at = Math.max(cursor, Math.min(change.at, line.lyric.length));
    if (at > cursor) elements.push(line.lyric.slice(cursor, at));
    elements.push(
      <ChordReference
        chord={transposeChord(change.chord, transposeSteps)}
        originalChord={change.chord}
        className="inline-chord"
        key={`${change.chord}-${index}`}
      />,
    );
    cursor = at;
  });
  elements.push(line.lyric.slice(cursor));
  return <p className="inline-line">{elements}</p>;
}

function StackedLine({ line, transposeSteps }: { line: LyricLine; transposeSteps: number }) {
  const rowLength = Math.max(line.lyric.length + 8, 48);
  return (
    <div className="stacked-line">
      <div className="chord-row" style={{ minWidth: `${rowLength}ch` }}>
        {line.chords.map((change, index) => (
          <span
            className="stacked-chord-position"
            style={{ left: `${Math.min(change.at, rowLength - 6)}ch` }}
            key={`${change.chord}-${index}`}
          >
            <ChordReference
              chord={transposeChord(change.chord, transposeSteps)}
              originalChord={change.chord}
            />
          </span>
        ))}
      </div>
      <div className="lyric-row">{line.lyric}</div>
    </div>
  );
}

export default function Home() {
  const [songs, setSongs] = useState<Song[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [skill, setSkill] = useState<SkillLevel>("Beginner");
  const [displayMode, setDisplayMode] = useState<DisplayMode>("inline");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [analysisStatus, setAnalysisStatus] = useState("");
  const [error, setError] = useState("");
  const [playerOpen, setPlayerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(true);
  const [autoScrollOn, setAutoScrollOn] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState(3);
  const scrollFrame = useRef<number | null>(null);

  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const parsed = (JSON.parse(saved) as Song[]).map((song) => ({
          ...song,
          transposeSteps: song.transposeSteps ?? 0,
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
  }, []);

  useEffect(() => {
    if (songs.length) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(songs));
  }, [songs]);

  useEffect(() => {
    window.localStorage.setItem(SCROLL_SPEED_KEY, String(autoScrollSpeed));
  }, [autoScrollSpeed]);

  useEffect(() => {
    if (!autoScrollOn || !selectedId) return;
    let previous = performance.now();
    const pixelsPerSecond = 14 + autoScrollSpeed * 18;
    const tick = (now: number) => {
      const elapsed = Math.min(50, now - previous);
      previous = now;
      window.scrollBy({ top: (pixelsPerSecond * elapsed) / 1000, behavior: "auto" });
      const atEnd =
        window.scrollY + window.innerHeight >=
        document.documentElement.scrollHeight - 4;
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
    if (!getVideoId(url)) {
      setError("Paste a valid YouTube video URL to begin.");
      return;
    }
    if (!mediaFile) {
      setError("Choose the matching audio or video file from this device.");
      return;
    }
    setIsAnalyzing(true);
    setProgress(1);
    setAnalysisStatus("Decoding the local media file");

    try {
      const context = new AudioContext();
      const decoded = await context.decodeAudioData(await mediaFile.arrayBuffer());
      await context.close();
      if (decoded.duration > 12 * 60) {
        throw new Error("Choose a song under 12 minutes for reliable browser processing.");
      }
      const audio = resampleTo16k(decoded);
      const worker = new Worker(new URL("./analysis.worker.ts", import.meta.url), {
        type: "module",
      });

      await new Promise<void>((resolve, reject) => {
        worker.onmessage = (
          message: MessageEvent<{
            type: "progress" | "complete" | "error";
            progress?: number;
            status?: string;
            result?: AnalysisResult;
            message?: string;
          }>,
        ) => {
          if (message.data.type === "progress") {
            setProgress(message.data.progress ?? 1);
            setAnalysisStatus(message.data.status ?? "Analyzing on this device");
          }
          if (message.data.type === "error") {
            worker.terminate();
            reject(new Error(message.data.message ?? "Local analysis failed."));
          }
          if (message.data.type === "complete" && message.data.result) {
            const result = message.data.result;
            const song: Song = {
              id: `${getVideoId(url)}-${skill.toLowerCase()}-${Date.now()}`,
              videoId: getVideoId(url),
              youtubeUrl: url.trim(),
              title: titleFromFile(mediaFile.name),
              artist: "Local media analysis",
              key: result.key,
              bpm: result.bpm,
              skill,
              chords: result.chords,
              sections: result.sections,
              processedAt: new Date().toISOString(),
              transposeSteps: 0,
            };
            setProgress(100);
            setAnalysisStatus("Chord sheet ready");
          setSongs((current) => [song, ...current]);
          setSelectedId(song.id);
          window.location.hash = `song=${song.id}`;
          setPlayerOpen(false);
          setUrl("");
            setMediaFile(null);
            worker.terminate();
            resolve();
          }
        };
        worker.onerror = () => {
          worker.terminate();
          reject(new Error("The local analysis worker stopped unexpectedly."));
        };
        worker.postMessage(
          {
            type: "analyze",
            audio,
            sampleRate: 16000,
            duration: decoded.duration,
            skill,
          },
          [audio.buffer],
        );
      });
    } catch (analysisError) {
      setError(
        analysisError instanceof Error
          ? analysisError.message
          : "The local analysis could not finish.",
      );
    } finally {
      setIsAnalyzing(false);
      setAnalysisStatus("");
      setProgress(0);
    }
  };

  const openSong = (id: string) => {
    setSelectedId(id);
    setPlayerOpen(false);
    setAutoScrollOn(false);
    window.location.hash = `song=${id}`;
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const newAnalysis = () => {
    setSelectedId(null);
    setPlayerOpen(false);
    setAutoScrollOn(false);
    window.history.replaceState(null, "", window.location.pathname);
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
        song.id === selectedSong.id ? { ...song, transposeSteps: clamped } : song,
      ),
    );
  };

  return (
    <main className="app-shell">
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
                        <img
                          src={`https://i.ytimg.com/vi/${song.videoId}/mqdefault.jpg`}
                          alt=""
                        />
                        <span>
                          <strong>{song.title}</strong>
                          <small>{song.artist}</small>
                          <em>
                            {song.skill} ·{" "}
                            {transposeKey(song.key, song.transposeSteps ?? 0).replace(" major", "")}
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
                  Pair a YouTube link with the song file on your device and get a
                  guitar-ready arrangement with synchronized chords and lyrics.
                </p>
              </div>

              <form className="analyze-card" onSubmit={analyze}>
                <div className="form-title">
                  <span className="youtube-mark">▶</span>
                  <div><strong>Add a YouTube song</strong><small>Your media file is never uploaded</small></div>
                </div>
                <label className="url-field">
                  <span>YouTube URL</span>
                  <div>
                    <span className="link-icon">↗</span>
                    <input
                      value={url}
                      onChange={(event) => setUrl(event.target.value)}
                      placeholder="https://youtube.com/watch?v=..."
                      aria-describedby="url-error"
                    />
                  </div>
                </label>
                <label className={`media-picker ${mediaFile ? "has-file" : ""}`}>
                  <input
                    type="file"
                    accept="audio/*,video/*"
                    onChange={(event) => setMediaFile(event.target.files?.[0] ?? null)}
                    disabled={isAnalyzing}
                  />
                  <span className="media-icon">{mediaFile ? "✓" : "♪"}</span>
                  <span>
                    <strong>{mediaFile ? mediaFile.name : "Choose the matching song file"}</strong>
                    <small>
                      {mediaFile
                        ? `${(mediaFile.size / 1024 / 1024).toFixed(1)} MB · ready for private analysis`
                        : "Audio or video · processed only in this browser"}
                    </small>
                  </span>
                  <b>{mediaFile ? "Change" : "Browse"}</b>
                </label>
                {error && <p className="field-error" id="url-error">{error}</p>}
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
                          {level === "Beginner" ? "Open chords" : level === "Intermediate" ? "Richer voicings" : "Full harmony"}
                        </small>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <button className="analyze-button" disabled={isAnalyzing}>
                  {isAnalyzing ? (
                    <><span className="spinner" /> {analysisStatus} · {progress}%</>
                  ) : (
                    <>Create my chord sheet <span>→</span></>
                  )}
                </button>
                {isAnalyzing && (
                  <div className="progress-track" aria-label={`Analysis ${progress}% complete`}>
                    <span style={{ width: `${progress}%` }} />
                  </div>
                )}
                <div className="local-assurance">
                  <span>◇</span>
                  <p><strong>Your audio stays in this browser</strong>Transcription and chord detection run on-device; the compact model is cached after its first download.</p>
                </div>
              </form>

              <div className="workflow-strip">
                <span><b>01</b><i>♪</i><strong>Listen</strong><small>Map the song structure</small></span>
                <span><b>02</b><i>≋</i><strong>Transcribe</strong><small>Align words to timing</small></span>
                <span><b>03</b><i>♮</i><strong>Arrange</strong><small>Match your skill level</small></span>
              </div>
              <p className="prototype-note">
                Why a local file? Browsers cannot read audio from an embedded YouTube
                player. Pairing the link with your copy keeps the analysis private.
              </p>
            </div>
          ) : (
            <div className="song-view">
              <div className="song-hero">
                <div className="thumbnail-wrap">
                  <img
                    src={`https://i.ytimg.com/vi/${selectedSong.videoId}/hqdefault.jpg`}
                    alt={`YouTube thumbnail for ${selectedSong.title}`}
                  />
                  <button onClick={() => setPlayerOpen((value) => !value)}>
                    <span>▶</span>{playerOpen ? "Close player" : "Play song"}
                  </button>
                </div>
                <div className="song-title-block">
                  <button className="back-link" onClick={newAnalysis}>← New analysis</button>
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
                    <span><small>TEMPO</small><strong>{selectedSong.bpm} <i>BPM</i></strong></span>
                    <span><small>LEVEL</small><strong>{selectedSong.skill}</strong></span>
                  </div>
                </div>
              </div>

              {playerOpen && (
                <div className="video-player">
                  <iframe
                    src={`https://www.youtube.com/embed/${selectedSong.videoId}?autoplay=1`}
                    title={`Play ${selectedSong.title} on YouTube`}
                    allow="autoplay; encrypted-media; picture-in-picture"
                    allowFullScreen
                  />
                </div>
              )}

              <section className="practice-controls" aria-label="Practice controls">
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
                  <strong>Print song</strong>
                  <small>Details, shapes & sheet</small>
                </button>
              </section>

              <section className="chord-overview">
                <div className="section-heading">
                  <div><span className="eyebrow">Chord shapes</span><h2>Your chord palette</h2></div>
                  <span className="chord-count">{selectedSong.chords.length} chords</span>
                </div>
                <div className="chord-grid">
                  {selectedSong.chords.map((originalChord) => {
                    const chord = transposeChord(originalChord, transposeSteps);
                    return (
                      <ChordDiagram
                        chord={chord}
                        originalChord={transposeSteps ? originalChord : undefined}
                        key={originalChord}
                      />
                    );
                  })}
                </div>
              </section>

              <section className="sheet">
                <div className="sheet-toolbar">
                  <div><span className="eyebrow">Chord sheet</span><h2>Lyrics & chords</h2></div>
                  <div className="view-toggle" aria-label="Chord display style">
                    <button
                      className={displayMode === "inline" ? "active" : ""}
                      onClick={() => setDisplayMode("inline")}
                      aria-pressed={displayMode === "inline"}
                    >
                      <span>[C] words</span> Inline
                    </button>
                    <button
                      className={displayMode === "stacked" ? "active" : ""}
                      onClick={() => setDisplayMode("stacked")}
                      aria-pressed={displayMode === "stacked"}
                    >
                      <span>C&nbsp;&nbsp;&nbsp; G<br />words</span> Stacked
                    </button>
                  </div>
                </div>
                <div className={`song-sheet ${displayMode}`}>
                  {selectedSong.sections.map((section) => (
                    <div className="song-section" key={section.label}>
                      <h3>{section.label}</h3>
                      {section.lines.map((line, index) =>
                        displayMode === "inline" ? (
                          <InlineLine line={line} transposeSteps={transposeSteps} key={index} />
                        ) : (
                          <StackedLine line={line} transposeSteps={transposeSteps} key={index} />
                        ),
                      )}
                    </div>
                  ))}
                </div>
                <div className="sheet-footer">
                  <span>♩ Suggested strum</span>
                  <strong>↓ &nbsp;↓↑&nbsp; ↑↓↑</strong>
                  <small>Keep it relaxed at {selectedSong.bpm} BPM</small>
                </div>
              </section>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
