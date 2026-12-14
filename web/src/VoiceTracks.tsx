import { useEffect, useRef, useState } from 'react';
import { api, type ProjectView } from './api.ts';

type Update = (fn: () => Promise<ProjectView>) => Promise<void>;

/** a track this quiet (bits/s) is almost certainly unused */
const SILENT_TRACK_BPS = 8000;

/**
 * Which audio tracks carry voice. Each can be heard on its own (a few seconds
 * from `at`, default the start) to find the mic. Ticking only changes the
 * choice; "Find speech" saves it and detects speech on just those tracks.
 */
export function VoiceTrackPicker({
  p,
  setting,
  update,
  at,
}: {
  p: ProjectView;
  setting: (patch: Partial<ProjectView['settings']>) => Promise<void>;
  update: Update;
  /** where to listen from (the preview's position) */
  at?: () => number;
}) {
  const saved = p.settings.voiceTracks ?? p.video.audio.map((_, i) => i);
  const [tracks, setTracks] = useState(saved);
  const savedKey = saved.join(',');
  useEffect(() => setTracks(saved), [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const changed = tracks.join(',') !== savedKey;
  // a new choice is saved (the server then detects speech on it); the same choice is detected again
  const findSpeech = () => (changed ? setting({ voiceTracks: tracks }) : update(async () => (await api.detectSpeech(p.id), api.get(p.id))));
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState<number | null>(null);
  const listen = (i: number) => {
    const a = audio.current;
    if (!a) return;
    if (playing === i) {
      a.pause();
      setPlaying(null);
      return;
    }
    a.src = `/api/projects/${p.id}/track/${i}?at=${(at?.() ?? 0).toFixed(1)}`;
    void a.play();
    setPlaying(i);
  };
  const job = p.speechJob;
  return (
    <div className="voice-tracks">
      {p.video.audio.map((t, i) => (
        <div key={i} className="row small">
          <label className="row">
            <input
              type="checkbox"
              checked={tracks.includes(i)}
              onChange={(e) => setTracks(e.target.checked ? [...tracks, i].sort() : tracks.filter((x) => x !== i))}
            />
            <strong>Track {i + 1}</strong>
            {t.title && t.title !== `Track${i + 1}` && <span className="muted">{t.title}</span>}
            {t.bitRate !== null && t.bitRate < SILENT_TRACK_BPS && <span className="muted">· nearly silent</span>}
          </label>
          <button className="btn btn-xs" onClick={() => listen(i)}>
            {playing === i ? '■ Stop' : '▶ Listen'}
          </button>
        </div>
      ))}
      <audio ref={audio} onEnded={() => setPlaying(null)} />
      <div className="row small">
        {tracks.length === 0 ? (
          <span className="muted">Tick the tracks with voice, then find speech on them</span>
        ) : (
          <button className={`btn btn-sm ${changed ? 'btn-primary' : ''}`} disabled={job?.status === 'running'} onClick={findSpeech}>
            Find speech on {tracks.length === 1 ? `track ${tracks[0] + 1}` : `tracks ${tracks.map((t) => t + 1).join(', ')}`}
          </button>
        )}
        {job?.status === 'running' ? (
          <span className="muted">Finding speech… {Math.round(job.progress * 100)}%</span>
        ) : changed ? (
          <span className="muted">Not used yet: press the button to find speech on your new choice</span>
        ) : null}
      </div>
    </div>
  );
}
