import { useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtTime, locator, waitJob, type Job, type ProjectView, type Rect } from './api.ts';
import { Progress } from './ui.tsx';
import { CropBox } from './Short.tsx';
import { isPicked, pickAll, togglePick, zoomBox } from '../../server/edit/camzoom.ts';

type Settings = ProjectView['settings'];
type CamZoom = Settings['camZoom'];

/** where the webcam usually sits in a recording, until it's marked */
const DEFAULT_CAMERA: Rect = { x: 0, y: 0, w: 0.2, h: 0.24 };

/**
 * The Export step's webcam zoom: on/off, where the webcam is in the recording
 * (dragged on a frame of it), how big it grows and how fast, and what counts
 * as a sentence.
 */
export function CamZoomSection({
  p,
  setting,
  update,
  play,
}: {
  p: ProjectView;
  setting: (patch: Partial<Settings>) => void;
  update: (fn: () => Promise<ProjectView>) => Promise<void>;
  play: (from: number, to: number) => void;
}) {
  const z = p.settings.camZoom;
  const save = (patch: Partial<CamZoom>) => setting({ camZoom: { ...z, ...patch } });
  // the box while it's dragged; saved a moment after it stops moving
  const [rect, setRect] = useState<Rect>(z.camera ?? DEFAULT_CAMERA);
  useEffect(() => setRect(z.camera ?? DEFAULT_CAMERA), [JSON.stringify(z.camera)]); // eslint-disable-line react-hooks/exhaustive-deps
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const move = (r: Rect) => {
    setRect(r);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => save({ camera: r }), 400);
  };

  // a frame of the reel to mark the webcam on: a second into the first piece
  const at = (p.clips[0]?.start ?? 0) + 1;
  const where = useMemo(() => locator(p)(at), [p.id, at]); // eslint-disable-line react-hooks/exhaustive-deps
  const video = { width: p.video.width, height: p.video.height };
  const big = zoomBox(rect, 100, 100, z.scale, 1); // the size it grows to, in % of the frame

  // the sentences inside the video, each on or off (ticked off here or on the Edit timeline)
  // the ticked ones play; they all start unticked
  const [picked, setPicked] = useState(p.camZoomPicked ?? []);
  useEffect(() => setPicked(p.camZoomPicked ?? []), [JSON.stringify(p.camZoomPicked)]); // eslint-disable-line react-hooks/exhaustive-deps
  const savePicked = (next: [number, number][]) => {
    setPicked(next);
    void update(() => api.patch(p.id, { camZoomOn: next }));
  };
  const toggle = (span: [number, number]) => savePicked(togglePick(span, picked));
  const inVideo = p.camZoomList.filter((z) => z.at !== null);
  const kept = inVideo.filter((z) => isPicked(z.span, picked));
  const zoomed = kept.reduce((s, z) => s + z.dur, 0);
  const transcribed = (p.transcript ?? []).some((l) => !l.removed && l.words.length > 0);

  // the mic track's own speech, found in the background once a track is picked
  const [micJob, setMicJob] = useState<Job | null>(p.zoomSpeechJob);
  useEffect(() => setMicJob(p.zoomSpeechJob), [p.zoomSpeechJob?.id, p.zoomSpeechJob?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const follow = (j: Job) =>
    waitJob(j.id, setMicJob)
      .then(() => update(() => api.get(p.id)))
      .catch(() => {});
  useEffect(() => {
    if (p.zoomSpeechJob?.status === 'running') void follow(p.zoomSpeechJob);
  }, [p.zoomSpeechJob?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const findMic = async () => {
    const j = await api.detectZoomSpeech(p.id);
    setMicJob(j);
    await follow(j);
  };

  const num = (label: string, value: number, min: number, max: number, step: number, set: (v: number) => void, unit: string, title?: string) => (
    <label className="row small" title={title}>
      <span className="muted">{label}</span>
      <input
        className="input"
        style={{ width: 70 }}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) set(Math.min(max, Math.max(min, v)));
        }}
      />
      <span className="muted">{unit}</span>
    </label>
  );

  return (
    <section className="cam-zoom">
      <h3>Webcam zoom</h3>
      <label className="row">
        <input type="checkbox" checked={z.enabled} onChange={(e) => save({ enabled: e.target.checked, camera: z.camera ?? rect })} />
        <span>Make the webcam bigger while you speak a full sentence</span>
        <span className="muted small">it grows from its corner over the gameplay and eases back after; short callouts don't zoom</span>
      </label>
      {z.enabled && (
        <>
          <div className="cam-zoom-body">
            <div className="editor-stage cam-pick">
              <video className="on" src={where.src} muted preload="auto" onLoadedMetadata={(e) => (e.currentTarget.currentTime = Math.max(0, at - where.offset))} />
              {/* how big it gets at full zoom */}
              <div className="cam-zoom-ghost" style={{ left: `${big.x}%`, top: `${big.y}%`, width: `${big.w}%`, height: `${big.h}%` }} />
              <CropBox label="Webcam" kind="camera" rect={rect} aspect={null} video={video} onChange={move} />
            </div>
            <div className="cam-zoom-options">
              <div className="muted small">Drag the box over your webcam in the recording (its corner resizes it). The dashed box is how big it grows.</div>
              {num('Grows to', z.scale, 1.5, 3, 0.25, (v) => save({ scale: v }), '× its size')}
              {num('Transition', z.transitionS, 0.2, 1.5, 0.1, (v) => save({ transitionS: v }), 's to grow, and to shrink back')}
              {num('A sentence is at least', z.minSeconds, 1, 10, 0.5, (v) => save({ minSeconds: v }), 's of talking')}
              {transcribed
                ? num('and at least', z.minWords, 2, 20, 1, (v) => save({ minWords: v }), 'words', 'From the captions transcript: a quick callout ("two top mid") has too few words')
                : <div className="muted small">Transcribe captions to also count words (keeps a long, drawn-out callout from zooming).</div>}
              {p.video.audio.length > 1 && (
                <label className="row small" title="The track only your own mic is on: your teammates (Discord) on other tracks don't zoom the webcam">
                  <span className="muted">Zoom when this mic speaks</span>
                  <select
                    className="input"
                    value={z.micTrack ?? ''}
                    disabled={micJob?.status === 'running'}
                    onChange={(e) => save({ micTrack: e.target.value === '' ? null : Number(e.target.value) })}
                  >
                    <option value="">Any voice track</option>
                    {p.video.audio.map((a, i) => (
                      <option key={i} value={i}>
                        Track {i + 1}
                        {a.title && !/^track\s*\d+$/i.test(a.title) ? ` (${a.title})` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {p.zoomSpeechNeeded ? (
                micJob?.status === 'running' ? (
                  <div className="row small">
                    <span className="muted">Finding your speech on track {(z.micTrack ?? 0) + 1}…</span>
                    <Progress value={micJob.progress} />
                  </div>
                ) : (
                  <div className="row small">
                    {micJob?.status === 'error' ? <span className="error">{micJob.error}</span> : <span className="muted">Your speech on track {(z.micTrack ?? 0) + 1} hasn't been found yet, so nothing zooms.</span>}
                    <button className="btn btn-xs" onClick={findMic}>
                      Find it
                    </button>
                  </div>
                )
              ) : !p.speech && z.micTrack === null ? (
                <div className="muted small">Speech hasn't been detected in this recording yet, so nothing zooms.</div>
              ) : (
                <div className="small">
                  <strong>{kept.length}</strong> of {inVideo.length} {inVideo.length === 1 ? 'sentence zooms' : 'sentences zoom'} in the video
                  {kept.length > 0 && <span className="muted"> · {zoomed.toFixed(1)} s in total</span>}
                </div>
              )}
              {inVideo.length > 0 && (
                <>
                  <div className="row small">
                    <span className="muted grow">Tick the ones to zoom (or click their mark under the Edit timeline). Times are in the exported video.</span>
                    <button className="btn btn-xs" disabled={kept.length === inVideo.length} onClick={() => savePicked(pickAll(inVideo.map((z) => z.span)))}>
                      Check all
                    </button>
                    <button className="btn btn-xs" disabled={kept.length === 0} onClick={() => savePicked([])}>
                      Uncheck all
                    </button>
                  </div>
                  <ol className="cam-zoom-list">
                    {inVideo.map((z) => {
                      const on = isPicked(z.span, picked);
                      return (
                        <li key={z.span[0]} className={on ? '' : 'off'}>
                          <label className="row small grow">
                            <input type="checkbox" checked={on} onChange={() => toggle(z.span)} />
                            <span className="mono">{fmtTime(z.at!)}</span>
                            <span className="muted">
                              {z.dur.toFixed(1)} s{z.round !== null && ` · ${p.mode === 'clips' ? 'clip' : 'round'} ${z.round}`}
                            </span>
                          </label>
                          <button className="btn btn-xs" title="Play this sentence in the preview" onClick={() => play(Math.max(0, z.span[0] - 1), z.span[1] + 0.8)}>
                            ▶
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
