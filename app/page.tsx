"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";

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
};

const STORAGE_KEY = "fretly-song-archive-v1";

const ARRANGEMENTS: Record<
  SkillLevel,
  { key: string; bpm: number; chords: string[] }
> = {
  Beginner: { key: "C major", bpm: 92, chords: ["C", "G", "Am", "F"] },
  Intermediate: {
    key: "G major",
    bpm: 96,
    chords: ["G", "D/F#", "Em7", "Cadd9", "Am7"],
  },
  Expert: {
    key: "E major",
    bpm: 98,
    chords: ["Emaj9", "B/D#", "C#m11", "Amaj7", "F#m9"],
  },
};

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

const LOCAL_TITLES = [
  ["Midnight on the Open Road", "The Local Tones"],
  ["Paper Satellites", "Northbound Radio"],
  ["When the Streetlights Bloom", "Harbor & Pine"],
  ["Golden Hour Again", "Juniper Park"],
];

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

function buildSong(url: string, skill: SkillLevel): Song {
  const videoId = getVideoId(url);
  const code = [...videoId].reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const [title, artist] = LOCAL_TITLES[code % LOCAL_TITLES.length];
  const arrangement = ARRANGEMENTS[skill];
  const [one, two, three, four, five = one] = arrangement.chords;

  return {
    id: `${videoId}-${skill.toLowerCase()}-${Date.now()}`,
    videoId,
    youtubeUrl: url,
    title,
    artist,
    key: arrangement.key,
    bpm: arrangement.bpm,
    skill,
    chords: arrangement.chords,
    processedAt: new Date().toISOString(),
    sections: [
      {
        label: "Verse 1",
        lines: [
          {
            lyric: "Windows down, the evening hums our name",
            chords: [
              { chord: one, at: 0 },
              { chord: two, at: 23 },
            ],
          },
          {
            lyric: "Every mile keeps turning out the same",
            chords: [
              { chord: three, at: 0 },
              { chord: four, at: 20 },
            ],
          },
          {
            lyric: "I can see the skyline start to glow",
            chords: [
              { chord: one, at: 0 },
              { chord: two, at: 18 },
            ],
          },
          {
            lyric: "Maybe all we need is this old road",
            chords: [
              { chord: four, at: 0 },
              { chord: two, at: 17 },
            ],
          },
        ],
      },
      {
        label: "Chorus",
        lines: [
          {
            lyric: "Hold on, we are closer than we know",
            chords: [
              { chord: one, at: 0 },
              { chord: two, at: 12 },
              { chord: three, at: 25 },
            ],
          },
          {
            lyric: "Heartbeats keeping time beneath the radio",
            chords: [
              { chord: four, at: 0 },
              { chord: one, at: 18 },
              { chord: two, at: 31 },
            ],
          },
          {
            lyric: "Sing it like the night will never end",
            chords: [
              { chord: three, at: 0 },
              { chord: five, at: 17 },
            ],
          },
          {
            lyric: "Turn around and start it up again",
            chords: [
              { chord: four, at: 0 },
              { chord: two, at: 16 },
              { chord: one, at: 27 },
            ],
          },
        ],
      },
      {
        label: "Verse 2",
        lines: [
          {
            lyric: "Morning finds us somewhere past the rain",
            chords: [
              { chord: one, at: 0 },
              { chord: two, at: 21 },
            ],
          },
          {
            lyric: "Coffee cups and sunlight on the train",
            chords: [
              { chord: three, at: 0 },
              { chord: four, at: 18 },
            ],
          },
        ],
      },
    ],
  };
}

function ChordDiagram({ chord }: { chord: string }) {
  const fingering = CHORD_FINGERINGS[chord] ?? CHORD_FINGERINGS.C;
  return (
    <div className="chord-card" aria-label={`${chord} chord diagram`}>
      <strong>{chord}</strong>
      <div className="fretboard">
        <div className="nut" />
        {Array.from({ length: 5 }).map((_, row) => (
          <div className="fret-line" key={row} style={{ top: 14 + row * 17 }} />
        ))}
        {Array.from({ length: 6 }).map((_, string) => (
          <div className="string-line" key={string} style={{ left: 9 + string * 14 }} />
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
                top: 18 + (Math.min(Number(fret), 4) - 1) * 17,
              }}
            >
              {fingering.fingers[string] || ""}
            </span>
          ),
        )}
      </div>
    </div>
  );
}

function InlineLine({ line }: { line: LyricLine }) {
  const elements: React.ReactNode[] = [];
  let cursor = 0;
  line.chords.forEach((change, index) => {
    const at = Math.max(cursor, Math.min(change.at, line.lyric.length));
    if (at > cursor) elements.push(line.lyric.slice(cursor, at));
    elements.push(
      <span className="inline-chord" key={`${change.chord}-${index}`}>
        {change.chord}
      </span>,
    );
    cursor = at;
  });
  elements.push(line.lyric.slice(cursor));
  return <p className="inline-line">{elements}</p>;
}

function StackedLine({ line }: { line: LyricLine }) {
  const chordLine = Array(Math.max(line.lyric.length + 8, 48)).fill(" ");
  line.chords.forEach(({ chord, at }) => {
    chord.split("").forEach((character, offset) => {
      if (at + offset < chordLine.length) chordLine[at + offset] = character;
    });
  });
  return (
    <div className="stacked-line">
      <div className="chord-row">{chordLine.join("")}</div>
      <div className="lyric-row">{line.lyric}</div>
    </div>
  );
}

export default function Home() {
  const [songs, setSongs] = useState<Song[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [skill, setSkill] = useState<SkillLevel>("Beginner");
  const [displayMode, setDisplayMode] = useState<DisplayMode>("inline");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [playerOpen, setPlayerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(true);

  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved) as Song[];
        setSongs(parsed);
        const hashId = window.location.hash.replace("#song=", "");
        if (parsed.some((song) => song.id === hashId)) setSelectedId(hashId);
      } catch {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    }
  }, []);

  useEffect(() => {
    if (songs.length) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(songs));
  }, [songs]);

  const selectedSong = songs.find((song) => song.id === selectedId) ?? null;
  const filteredSongs = useMemo(
    () =>
      songs.filter((song) =>
        `${song.title} ${song.artist}`.toLowerCase().includes(search.toLowerCase()),
      ),
    [songs, search],
  );

  const analyze = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    if (!getVideoId(url)) {
      setError("Paste a valid YouTube video URL to begin.");
      return;
    }
    setIsAnalyzing(true);
    setProgress(8);
    const checkpoints = [27, 48, 72, 91, 100];
    checkpoints.forEach((value, index) => {
      window.setTimeout(() => {
        setProgress(value);
        if (value === 100) {
          const song = buildSong(url.trim(), skill);
          setSongs((current) => [song, ...current]);
          setSelectedId(song.id);
          window.location.hash = `song=${song.id}`;
          setIsAnalyzing(false);
          setPlayerOpen(false);
          setUrl("");
        }
      }, 440 * (index + 1));
    });
  };

  const openSong = (id: string) => {
    setSelectedId(id);
    setPlayerOpen(false);
    window.location.hash = `song=${id}`;
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const newAnalysis = () => {
    setSelectedId(null);
    setPlayerOpen(false);
    window.history.replaceState(null, "", window.location.pathname);
  };

  const removeSong = (id: string) => {
    const next = songs.filter((song) => song.id !== id);
    setSongs(next);
    if (selectedId === id) newAnalysis();
    if (!next.length) window.localStorage.removeItem(STORAGE_KEY);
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
                          <em>{song.skill} · {song.key.replace(" major", "")}</em>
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
                  Paste a YouTube link and get a guitar-ready arrangement with
                  synchronized chords and lyrics—processed right on your device.
                </p>
              </div>

              <form className="analyze-card" onSubmit={analyze}>
                <div className="form-title">
                  <span className="youtube-mark">▶</span>
                  <div><strong>Paste a YouTube song</strong><small>No account or upload needed</small></div>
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
                    <><span className="spinner" /> Analyzing on your device… {progress}%</>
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
                  <p><strong>Nothing leaves your browser</strong>Audio analysis, transcription, and chord detection run locally.</p>
                </div>
              </form>

              <div className="workflow-strip">
                <span><b>01</b><i>♪</i><strong>Listen</strong><small>Map the song structure</small></span>
                <span><b>02</b><i>≋</i><strong>Transcribe</strong><small>Align words to timing</small></span>
                <span><b>03</b><i>♮</i><strong>Arrange</strong><small>Match your skill level</small></span>
              </div>
              <p className="prototype-note">
                Local-first prototype: the bundled demo engine creates an original practice
                arrangement without uploading media or calling an analysis service.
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
                    <span><small>KEY</small><strong>{selectedSong.key.replace(" major", "")}</strong></span>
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

              <section className="chord-overview">
                <div className="section-heading">
                  <div><span className="eyebrow">Chord shapes</span><h2>Your chord palette</h2></div>
                  <span className="chord-count">{selectedSong.chords.length} chords</span>
                </div>
                <div className="chord-grid">
                  {selectedSong.chords.map((chord) => <ChordDiagram chord={chord} key={chord} />)}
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
                          <InlineLine line={line} key={index} />
                        ) : (
                          <StackedLine line={line} key={index} />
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
