import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, fmtTime, locator, type Clip, type Edits, type Locate, type Moment, type ProjectView, type Rect } from './api.ts';
import { applyEdits, combineEdits, orderClips, subtractRange } from '../../server/edit/edits.ts';
import { isPicked, pickedZooms, togglePick, zoomAt, zoomBox } from '../../server/edit/camzoom.ts';
import { buildSegments, parseFps, PlayerControls, ReelStage, segIndexAt, useReelPlayer, type ReelPlayer, type Segment } from './reel.tsx';

type Update = (fn: () => Promise<ProjectView>) => Promise<void>;

const EDGE = 0.05; // splits and cuts this close to an edge are ignored
const MIN_PIECE_S = 0.1; // dragging an edge in never shrinks a piece below this
const MAX_PPS = 200; // most zoomed in, pixels per second
const PEAKS_PER_SEC = 100;
const TICK_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];

/** Focus is in a text field (a focused slider, like the volume, still lets the shortcuts work). */
const isTyping = (e: KeyboardEvent) =>
  e.target instanceof HTMLInputElement
    ? !['range', 'checkbox', 'button'].includes(e.target.type)
    : e.target instanceof HTMLElement && /^(TEXTAREA|SELECT)$/.test(e.target.tagName);

/**
 * Timeline editor: the reel plays straight from the recording (two <video>s
 * take turns so the jump over a cut doesn't stall), and Q / W / S / Delete
 * cut it like Premiere or CapCut. Nothing is rendered until Export.
 */
export function Editor({ p, update, onNext, nextLabel }: { p: ProjectView; update: Update; onNext: () => void; nextLabel: string }) {
  // the webcam zoom, previewed while it's on and the webcam is marked
  const zoom = p.settings.camZoom?.enabled ? p.settings.camZoom : null;
  // zooms clicked off on the timeline: shown at once, saved to the project
  const [zoomPicked, setZoomPicked] = useState(p.camZoomPicked ?? []);
  useEffect(() => setZoomPicked(p.camZoomPicked ?? []), [JSON.stringify(p.camZoomPicked)]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleZoom = useCallback(
    (span: [number, number]) => {
      const next = togglePick(span, zoomPicked);
      setZoomPicked(next);
      void update(() => api.patch(p.id, { camZoomOn: next }));
    },
    [p.id, update, zoomPicked],
  );
  const zoomsOnNow = useMemo(() => pickedZooms(p.camZoomSpans, zoomPicked), [p.camZoomSpans, zoomPicked]);
  const onSave = useCallback((e: Edits) => void update(() => api.patch(p.id, { edits: e })), [p.id, update]);
  // right-click a piece: a short of just that piece, in a new tab (the one already made of it, if there is one)
  const pieceMenu = (seg: Segment, flush: () => void): PieceMenuItem[] => {
    const range: [number, number] = [seg.recStart, seg.recEnd];
    const made = p.shorts?.find((s) => s.range && Math.abs(s.range[0] - range[0]) < 0.05 && Math.abs(s.range[1] - range[1]) < 0.05);
    return [
      {
        label: made ? 'Open short' : 'Create short',
        hint: 'A 9:16 short of just this piece, in a new tab',
        run: async () => {
          flush();
          // opened now, inside the click, so the browser doesn't take it for a pop-up; pointed at the short once it's made
          const tab = window.open('', '_blank');
          try {
            const v = await api.createPieceShort(p.id, seg.clip.round, range);
            const url = `${location.origin}${location.pathname}#${p.id}/short/${v.short.id}`;
            if (tab) tab.location.href = url;
            else location.hash = `${p.id}/short/${v.short.id}`;
            // the project knows its new short (the menu then says Open short)
            if (!made) void update(() => api.get(p.id));
          } catch (e: any) {
            tab?.close();
            alert(e.message);
          }
        },
      },
    ];
  };
  return (
    <TimelineEditor
      id={p.id}
      baseClips={p.baseClips}
      initialEdits={p.edits}
      onSave={onSave}
      video={p.video}
      moments={p.moments}
      locate={locator(p)}
      title="Edit"
      what="Reel"
      empty="Pick some moments in Highlights first."
      actions={(flush) => (
        <button
          className="btn btn-primary"
          onClick={() => {
            flush();
            onNext();
          }}
        >
          {nextLabel} →
        </button>
      )}
      stage={(player, badge) => (
        <ReelStage player={player}>
          {zoom?.camera && <CamZoomPreview player={player} spans={zoomsOnNow} camera={zoom.camera} scale={zoom.scale} transitionS={zoom.transitionS} />}
          {badge}
        </ReelStage>
      )}
      pieceMenu={pieceMenu}
      order={p.clipOrder}
      zoomMarks={p.camZoomSpans}
      zoomPicked={zoomPicked}
      onToggleZoom={toggleZoom}
    />
  );
}

/**
 * The webcam zoom as the export will have it: while a zooming sentence plays,
 * the webcam cut out of the playing video and drawn bigger from its corner,
 * eased in and out the same way (zoomAt).
 */
function CamZoomPreview({ player, spans, camera, scale, transitionS }: { player: ReelPlayer; spans: [number, number][]; camera: Rect; scale: number; transitionS: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvas.current;
      const v = (player.active.current === 0 ? player.vidA : player.vidB).current;
      if (!c || !v) return;
      const dpr = devicePixelRatio || 1;
      const w = Math.round(c.clientWidth * dpr);
      const h = Math.round(c.clientHeight * dpr);
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      const g = c.getContext('2d')!;
      g.clearRect(0, 0, w, h);
      const e = zoomAt(spans, player.recNow(), transitionS);
      if (e <= 0 || !v.videoWidth) return;
      const box = zoomBox(camera, w, h, scale, e);
      const vw = v.videoWidth;
      const vh = v.videoHeight;
      g.drawImage(v, camera.x * vw, camera.y * vh, camera.w * vw, camera.h * vh, box.x, box.y, box.w, box.h);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [player, spans, camera, scale, transitionS]);
  return <canvas ref={canvas} className="cam-zoom-live" />;
}

export interface TimelineEditorProps {
  /** project id, for the waveform */
  id: string;
  /** the planned pieces before the edits */
  baseClips: Clip[];
  initialEdits: Edits;
  /** called (debounced) with every change of the edits */
  onSave: (e: Edits) => void;
  video: { fps: string; duration: number };
  moments: Moment[];
  locate: Locate;
  title: string;
  /** what's being cut, for the length line ("Reel") */
  what: string;
  /** shown when there are no pieces at all */
  empty: string;
  /** buttons at the top right; `flush` saves pending edits right away */
  actions?: (flush: () => void) => ReactNode;
  /** the picture: `badge` names the piece playing */
  stage: (player: ReelPlayer, badge: ReactNode) => ReactNode;
  /** what a right-click on a piece offers (none: no menu); `flush` saves pending edits first */
  pieceMenu?: (segment: Segment, flush: () => void) => PieceMenuItem[];
  /** clips mode: the clip numbers in the order they play (see orderClips) */
  order?: number[];
  /** where the webcam zooms (recording seconds), marked under the pieces */
  zoomMarks?: [number, number][];
  /** the zooms ticked to play (see isPicked); the rest are drawn as outlines */
  zoomPicked?: [number, number][];
  /** clicking a zoom mark ticks it or unticks it */
  onToggleZoom?: (span: [number, number]) => void;
}

export interface PieceMenuItem {
  label: string;
  /** what it does, on hover */
  hint?: string;
  run: () => void;
}

/** The timeline editor, for any set of pieces (the reel, or a short). */
export function TimelineEditor({ id, baseClips, initialEdits, onSave, video, moments, locate, title, what, empty, actions, stage, pieceMenu, order, zoomMarks, zoomPicked, onToggleZoom }: TimelineEditorProps) {
  // --- edits + undo -------------------------------------------------------
  const [edits, setEdits] = useState<Edits>(initialEdits);
  const [history, setHistory] = useState<{ past: Edits[]; future: Edits[] }>({ past: [], future: [] });
  const pendingSave = useRef<Edits | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const flush = useCallback(() => {
    clearTimeout(saveTimer.current);
    const e = pendingSave.current;
    pendingSave.current = null;
    if (e) onSave(e);
  }, [onSave]);
  const save = (e: Edits) => {
    pendingSave.current = e;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flush, 500);
  };
  useEffect(() => flush, [flush]); // save what's pending when leaving the step

  const commit = (next: Edits, newTime = player.timeRef.current) => {
    setHistory((h) => ({ past: [...h.past, edits].slice(-200), future: [] }));
    player.timeRef.current = newTime;
    setEdits(next);
    save(next);
  };
  const undo = () => {
    const prev = history.past.at(-1);
    if (!prev) return;
    setHistory({ past: history.past.slice(0, -1), future: [edits, ...history.future] });
    setEdits(prev);
    save(prev);
  };
  const redo = () => {
    const next = history.future[0];
    if (!next) return;
    setHistory({ past: [...history.past, edits], future: history.future.slice(1) });
    setEdits(next);
    save(next);
  };

  // --- reel model ---------------------------------------------------------
  // keyed on the content, so a server refresh with the same clips doesn't re-seek playback
  const sig = JSON.stringify([baseClips.map((c) => [c.start, c.end, c.round]), edits, order]);
  const segments = useMemo(() => buildSegments(orderClips(applyEdits(baseClips, edits), order), edits.splits), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  // the pieces in recording order (the reel's order differs once clips are reordered)
  const byRec = useMemo(() => [...segments].sort((a, b) => a.recStart - b.recStart), [segments]);
  const baseTotal = useMemo(() => baseClips.reduce((s, c) => s + c.end - c.start, 0), [baseClips]);
  const fps = parseFps(video.fps);
  const kindOf = useMemo(() => new Map<string, Moment['kind']>(moments.map((m) => [m.id, m.kind])), [moments]);

  // --- player -------------------------------------------------------------
  const player = useReelPlayer(segments, fps, locate);
  const { time, playing, total, seekTo, togglePlay } = player;

  // --- edit operations (all in recording time) ----------------------------
  // the selection: the pieces from one to another (by recStart, so it survives re-renders); null = none
  const [sel, setSel] = useState<{ anchor: number; end: number } | null>(null);
  const setSelected = (rec: number | null) => setSel(rec === null ? null : { anchor: rec, end: rec });
  const idxOf = (rec: number) => segments.findIndex((s) => Math.abs(s.recStart - rec) < 1e-3);
  const [selFrom, selTo] = (() => {
    if (!sel) return [-1, -1];
    const a = idxOf(sel.anchor);
    const b = idxOf(sel.end);
    return a < 0 || b < 0 ? [-1, -1] : [Math.min(a, b), Math.max(a, b)];
  })();
  const selIdx = selFrom; // the first selected piece
  const isSel = (i: number) => selFrom >= 0 && i >= selFrom && i <= selTo;
  const selCount = selFrom < 0 ? 0 : selTo - selFrom + 1;
  // only pieces that follow one another in the recording (in that order) make one continuous piece
  const picked = selFrom < 0 ? [] : segments.slice(selFrom, selTo + 1);
  const recFollows = picked.length > 0 && picked.every((s, j) => byRec[byRec.indexOf(picked[0]) + j] === s);
  const canCombine = selCount >= 2 && recFollows;
  const at = () => {
    const segs = segments;
    const i = segIndexAt(segs, player.timeRef.current);
    const s = segs[i];
    return s ? { i, s, rec: s.recStart + (player.timeRef.current - s.reelStart) } : null;
  };

  const split = () => {
    const x = at();
    if (!x || x.rec - x.s.recStart < EDGE || x.s.recEnd - x.rec < EDGE) return;
    commit({ ...edits, splits: [...edits.splits, x.rec].sort((a, b) => a - b) });
  };
  /** Q: remove from the segment's start to the playhead; the playhead lands on the new join. */
  const trimLeft = () => {
    const x = at();
    if (!x || x.rec - x.s.recStart < EDGE) return;
    commit({ ...edits, cuts: [...edits.cuts, [x.s.recStart, x.rec]] }, x.s.reelStart);
  };
  /** W: remove from the playhead to the segment's end. */
  const trimRight = () => {
    const x = at();
    if (!x || x.s.recEnd - x.rec < EDGE) return;
    commit({ ...edits, cuts: [...edits.cuts, [x.rec, x.s.recEnd]] });
  };
  const deleteSelected = () => {
    const picked = segments.slice(selFrom, selTo + 1);
    if (selFrom < 0 || picked.length === 0) return;
    setSelected(null);
    commit({ ...edits, cuts: [...edits.cuts, ...picked.map((s): [number, number] => [s.recStart, s.recEnd])] }, picked[0].reelStart);
  };
  /** J: the selected pieces become one continuous piece (the footage cut between them comes back). */
  const combineSelected = () => {
    if (!canCombine) return;
    const first = segments[selFrom];
    const last = segments[selTo];
    setSelected(first.recStart);
    commit(combineEdits(edits, first.recStart, last.recEnd), first.reelStart);
  };
  const reset = () => commit({ cuts: [], splits: [], adds: [] });

  // --- dragging a piece's edge: in to trim, out to bring back cut footage ---
  const [drag, setDrag] = useState<{ i: number; side: 'start' | 'end'; x0: number; orig: number; rec: number } | null>(null);
  const edgeLimits = (i: number, side: 'start' | 'end') => {
    const s = segments[i];
    // in clips mode a piece can't grow past the end of the clip file it comes from
    const [lo, hi] = s.clip.bounds ?? [0, video.duration];
    // nor into the pieces next to it in the recording (not always its neighbours on the timeline)
    const k = byRec.indexOf(s);
    return side === 'start'
      ? { min: Math.max(lo, byRec[k - 1]?.recEnd ?? 0), max: s.recEnd - MIN_PIECE_S }
      : { min: s.recStart + MIN_PIECE_S, max: Math.min(hi, byRec[k + 1]?.recStart ?? video.duration) };
  };
  const onEdgeDown = (e: React.PointerEvent, i: number, side: 'start' | 'end') => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const orig = side === 'start' ? segments[i].recStart : segments[i].recEnd;
    setSelected(null);
    setDrag({ i, side, x0: e.clientX, orig, rec: orig });
    player.peek(orig);
  };
  const onEdgeMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const { min, max } = edgeLimits(drag.i, drag.side);
    const rec = Math.min(max, Math.max(min, drag.orig + (e.clientX - drag.x0) / zoom));
    setDrag({ ...drag, rec });
    player.peek(rec);
  };
  const onEdgeUp = () => {
    if (!drag) return;
    const { i, side, orig, rec } = drag;
    setDrag(null);
    player.peek(null);
    if (Math.abs(rec - orig) < 1 / fps / 2) return;
    const range: [number, number] = [Math.min(rec, orig), Math.max(rec, orig)];
    const outward = side === 'start' ? rec < orig : rec > orig;
    const next = outward
      ? { ...edits, cuts: subtractRange(edits.cuts, range), adds: [...(edits.adds ?? []), range] }
      : { ...edits, cuts: [...edits.cuts, range], adds: subtractRange(edits.adds ?? [], range) };
    // like Premiere, the playhead lands on the piece's new start after moving its start
    commit(next, side === 'start' ? segments[i].reelStart : player.timeRef.current);
  };

  /** Edit points on the reel: segment starts plus the end. */
  const jumpEdit = (dir: 1 | -1) => {
    const points = [...segments.map((s) => s.reelStart), total];
    const t = player.timeRef.current;
    const target = dir > 0 ? points.find((x) => x > t + 1e-3) : [...points].reverse().find((x) => x < t - 1e-3);
    if (target !== undefined) seekTo(target);
  };

  // --- timeline: zoom, scroll, waveform -----------------------------------
  const scroller = useRef<HTMLDivElement>(null);
  const [viewW, setViewW] = useState(800);
  const [scrollLeft, setScrollLeft] = useState(0);
  const fitPps = total > 0 ? Math.max(0.5, (viewW - 24) / total) : 10;
  const [pps, setPps] = useState<number | null>(null); // null = fit to width
  const zoom = Math.min(MAX_PPS, Math.max(fitPps, pps ?? fitPps));
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const pendingScroll = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (pendingScroll.current !== null && scroller.current) {
      scroller.current.scrollLeft = pendingScroll.current;
      pendingScroll.current = null;
    }
  }, [zoom]);

  // wheel: scroll sideways; Ctrl+wheel: zoom around the cursor (native listener so it can preventDefault)
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const x = e.clientX - el.getBoundingClientRect().left;
        const t = (el.scrollLeft + x) / zoomRef.current;
        const next = Math.min(MAX_PPS, zoomRef.current * (e.deltaY < 0 ? 1.25 : 0.8));
        pendingScroll.current = Math.max(0, t * next - x);
        zoomRef.current = next; // fast wheels fire again before the re-render
        setPps(next);
      } else {
        el.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // keep the playhead in view while playing
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing) return;
    const x = time * zoom;
    if (x > el.scrollLeft + el.clientWidth - 40 || x < el.scrollLeft) el.scrollLeft = Math.max(0, x - el.clientWidth * 0.15);
  }, [time, zoom, playing]);

  const [peaks, setPeaks] = useState<Uint8Array | null>(null);
  useEffect(() => {
    let stop = false;
    let started = false;
    const load = async () => {
      while (!stop) {
        const data = await api.peaks(id).catch(() => null);
        if (data) return !stop && setPeaks(data);
        if (!started) {
          started = true;
          await api.startPeaks(id).catch(() => {}); // older projects: compute it now
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    };
    void load();
    return () => {
      stop = true;
    };
  }, [id]);

  const canvas = useRef<HTMLCanvasElement>(null);
  const TRACK_H = 84;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = devicePixelRatio || 1;
    c.width = Math.round(viewW * dpr);
    c.height = Math.round(TRACK_H * dpr);
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, viewW, TRACK_H);
    if (!peaks || segments.length === 0) return;
    g.fillStyle = 'rgba(232, 235, 242, 0.55)';
    const mid = TRACK_H / 2;
    let i = 0;
    for (let x = 0; x < viewW; x++) {
      const t0 = (scrollLeft + x) / zoom;
      if (t0 >= total) break;
      while (i < segments.length - 1 && segments[i].reelEnd <= t0) i++;
      const s = segments[i];
      const r0 = s.recStart + (t0 - s.reelStart);
      const r1 = Math.min(s.recEnd, r0 + 1 / zoom);
      let max = 0;
      for (let k = Math.floor(r0 * PEAKS_PER_SEC), end = Math.max(k + 1, Math.ceil(r1 * PEAKS_PER_SEC)); k < end && k < peaks.length; k++) {
        if (peaks[k] > max) max = peaks[k];
      }
      const h = Math.max(1, Math.sqrt(max / 255) * (TRACK_H - 18));
      g.fillRect(x, mid - h / 2 + 6, 1, h);
    }
  }, [peaks, segments, scrollLeft, zoom, viewW, total]);

  // click / drag on the ruler scrubs. On the pieces: a click selects one, Shift+click
  // extends the selection, and a drag selects every piece it runs across.
  const inner = useRef<HTMLDivElement>(null);
  const pointer = useRef<'scrub' | 'select' | null>(null);
  const timeAt = (clientX: number) => (clientX - inner.current!.getBoundingClientRect().left) / zoom;
  const pieceAt = (t: number) => segments[segIndexAt(segments, Math.min(Math.max(0, t), total - 1e-6))];
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const t = timeAt(e.clientX);
    const onTrack = (e.target as HTMLElement).closest('.tl-track') && t < total && segments.length > 0;
    if (!onTrack) {
      pointer.current = 'scrub';
      seekTo(t);
      setSelected(null);
      return;
    }
    pointer.current = 'select';
    const rec = pieceAt(t).recStart;
    if (e.shiftKey && sel) setSel({ ...sel, end: rec });
    else {
      seekTo(t);
      setSelected(rec);
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (pointer.current === 'scrub') seekTo(timeAt(e.clientX));
    else if (pointer.current === 'select' && sel) {
      const rec = pieceAt(timeAt(e.clientX)).recStart;
      if (rec !== sel.end) setSel({ ...sel, end: rec });
    }
  };
  const onPointerUp = () => (pointer.current = null);

  const tickStep = TICK_STEPS.find((s) => s * zoom >= 80) ?? 3600;
  const ticks: number[] = [];
  for (let t = Math.floor(scrollLeft / zoom / tickStep) * tickStep; t <= Math.min(total, (scrollLeft + viewW) / zoom); t += tickStep) ticks.push(t);

  // --- keyboard -----------------------------------------------------------
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (isTyping(e)) return;
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    const run = (fn: () => void) => {
      e.preventDefault();
      fn();
    };
    if (ctrl && k === 'z') return run(e.shiftKey ? redo : undo);
    if (ctrl && k === 'y') return run(redo);
    if (ctrl && k === 'k') return run(split);
    if (ctrl || e.altKey) return;
    if (k === ' ') return run(togglePlay);
    if (k === 's') return run(split);
    if (k === 'm') return run(() => player.setSilent((s) => !s));
    if (e.key === '>') return run(() => player.stepSpeed(1));
    if (e.key === '<') return run(() => player.stepSpeed(-1));
    if (k === 'q') return run(trimLeft);
    if (k === 'w') return run(trimRight);
    if (k === 'delete' || k === 'backspace') return run(deleteSelected);
    if (k === 'j') return run(combineSelected);
    if (k === 'escape' && sel) return run(() => setSelected(null));
    if (k === 'arrowleft') return run(() => seekTo(player.timeRef.current - (e.shiftKey ? 1 : 1 / fps)));
    if (k === 'arrowright') return run(() => seekTo(player.timeRef.current + (e.shiftKey ? 1 : 1 / fps)));
    if (k === 'arrowup') return run(() => jumpEdit(-1));
    if (k === 'arrowdown') return run(() => jumpEdit(1));
    if (k === 'home') return run(() => seekTo(0));
    if (k === 'end') return run(() => seekTo(total));
    if (k === '\\') return run(() => setPps(null));
    if (k === '=' || k === '+') return run(() => setPps(zoom * 1.5));
    if (k === '-') return run(() => setPps(zoom / 1.5));
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  }, []);

  // --- a piece's right-click menu (only where the editor offers one) ------
  const [menu, setMenu] = useState<{ x: number; y: number; seg: Segment } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    // a click anywhere but on the menu, a key, a scroll or a zoom closes it
    const onDown = (e: PointerEvent) => !(e.target as HTMLElement).closest?.('.tl-menu') && close();
    addEventListener('pointerdown', onDown, true);
    addEventListener('keydown', onKey);
    addEventListener('wheel', close, true);
    addEventListener('resize', close);
    return () => {
      removeEventListener('pointerdown', onDown, true);
      removeEventListener('keydown', onKey);
      removeEventListener('wheel', close, true);
      removeEventListener('resize', close);
    };
  }, [menu]);
  const onSegMenu = (e: React.MouseEvent, s: Segment) => {
    if (!pieceMenu) return;
    e.preventDefault();
    setSelected(s.recStart);
    setMenu({ x: e.clientX, y: e.clientY, seg: s });
  };

  if (baseClips.length === 0) {
    return (
      <section className="card">
        <h2>Nothing to edit yet</h2>
        <p className="muted">{empty}</p>
      </section>
    );
  }

  const cur = segments[segIndexAt(segments, time)];
  const label = (c: Clip) => (c.round ? `R${c.round} · ${c.label}` : c.label);

  return (
    <section className="card editor">
      <div className="row spread wrap">
        <div>
          <h2>{title}</h2>
          <div className="muted small">
            {what} <strong className="mono">{fmtTime(total)}</strong>
            {Math.abs(baseTotal - total) > 0.05 && (
              <>
                {' '}
                (was {fmtTime(baseTotal)}, {total > baseTotal ? '+' : '−'}
                {fmtTime(Math.abs(baseTotal - total))})
              </>
            )}{' '}
            · {segments.length} pieces ·{' '}
            {edits.cuts.length} cuts
          </div>
        </div>
        <div className="row wrap">
          <button className="btn btn-sm" disabled={history.past.length === 0} onClick={undo} title="Ctrl+Z">
            ↶ Undo
          </button>
          <button className="btn btn-sm" disabled={history.future.length === 0} onClick={redo} title="Ctrl+Shift+Z">
            ↷ Redo
          </button>
          <button className="btn btn-sm" disabled={edits.cuts.length + edits.splits.length + (edits.adds?.length ?? 0) === 0} onClick={reset}>
            Reset edits
          </button>
          {actions?.(flush)}
        </div>
      </div>

      {stage(player, cur && <div className="editor-badge">{label(cur.clip)}</div>)}
      {player.videoError && (
        <div className="muted small">The browser can't play this recording (e.g. HEVC). Cuts still work and the export is unaffected.</div>
      )}

      <div className="row wrap editor-controls">
        <PlayerControls player={player} />
        <span className="grow" />
        <button className="btn btn-sm" onClick={split} title="S or Ctrl+K">
          Split
        </button>
        <button className="btn btn-sm" onClick={trimLeft} title="Q">
          Cut left
        </button>
        <button className="btn btn-sm" onClick={trimRight} title="W">
          Cut right
        </button>
        <button
          className="btn btn-sm"
          disabled={!canCombine}
          onClick={combineSelected}
          title={
            selCount >= 2 && !recFollows
              ? "These pieces don't follow one another in the recording (the clips were reordered), so they can't be one piece"
              : 'J: make the selected pieces one piece (drag across pieces to select them)'
          }
        >
          Combine
        </button>
        <button className="btn btn-sm" disabled={selIdx < 0} onClick={deleteSelected} title="Delete">
          {selCount > 1 ? `Delete ${selCount} pieces` : 'Delete piece'}
        </button>
        <button className="btn btn-sm" onClick={() => setPps(zoom / 1.5)} title="−">
          −
        </button>
        <button className="btn btn-sm" onClick={() => setPps(null)} title="\">
          Fit
        </button>
        <button className="btn btn-sm" onClick={() => setPps(zoom * 1.5)} title="+">
          +
        </button>
      </div>

      <div className="timeline" ref={scroller} onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}>
        <div
          ref={inner}
          className="tl-inner"
          style={{ width: Math.max(viewW, total * zoom + 24) }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          <div className="tl-ruler">
            {ticks.map((t) => (
              <span key={t} className="tl-tick" style={{ left: t * zoom }}>
                {fmtTime(t).replace(/\.0$/, '')}
              </span>
            ))}
          </div>
          <div className="tl-track" style={{ height: TRACK_H }}>
            {segments.map((s, i) => {
              const kind = s.clip.momentIds.map((id) => kindOf.get(id)).find(Boolean) ?? 'intro';
              // while an edge is dragged, the piece stretches or shrinks under the mouse
              const d = drag?.i === i ? drag : null;
              const left = s.reelStart + (d?.side === 'start' ? d.rec - d.orig : 0);
              const width = s.reelEnd - s.reelStart + (d ? (d.side === 'start' ? d.orig - d.rec : d.rec - d.orig) : 0);
              const edge = (side: 'start' | 'end') => (
                <i
                  className={`tl-edge ${side}`}
                  title={side === 'start' ? 'Drag to trim the start, or out to bring back cut footage' : 'Drag to trim the end, or out to bring back cut footage'}
                  onPointerDown={(e) => onEdgeDown(e, i, side)}
                  onPointerMove={onEdgeMove}
                  onPointerUp={onEdgeUp}
                  onPointerCancel={onEdgeUp}
                />
              );
              return (
                <div
                  key={`${s.recStart}`}
                  className={`tl-seg kind-${kind} ${isSel(i) ? 'selected' : ''} ${d ? 'dragging' : ''}`}
                  style={{ left: left * zoom, width: Math.max(1, width * zoom) }}
                  title={`${label(s.clip)} · ${fmtTime(s.reelEnd - s.reelStart)}${pieceMenu ? ' · right-click for more' : ''}`}
                  onContextMenu={(e) => onSegMenu(e, s)}
                >
                  <span>{label(s.clip)}</span>
                  {d && Math.abs(d.rec - d.orig) > 0.005 && (
                    <b className={`tl-delta ${d.side}`}>
                      {(d.side === 'start' ? d.orig - d.rec : d.rec - d.orig) > 0 ? '+' : '−'}
                      {Math.abs(d.rec - d.orig).toFixed(2)} s
                    </b>
                  )}
                  {edge('start')}
                  {edge('end')}
                </div>
              );
            })}
            <canvas ref={canvas} className="tl-wave" style={{ left: scrollLeft, width: viewW, height: TRACK_H }} />
            {zoomMarks && zoomMarks.length > 0 && (
              <div className="tl-zoom">
                {segments.flatMap((s) =>
                  zoomMarks
                    .filter(([a, b]) => a < s.recEnd && b > s.recStart)
                    .map((span) => {
                      const [a, b] = span;
                      const from = s.reelStart + Math.max(a, s.recStart) - s.recStart;
                      const to = s.reelStart + Math.min(b, s.recEnd) - s.recStart;
                      const off = !isPicked(span, zoomPicked);
                      return (
                        <i
                          key={`${s.recStart}-${a}`}
                          className={`${off ? 'off' : ''} ${onToggleZoom ? 'toggle' : ''}`}
                          style={{ left: from * zoom, width: Math.max(4, (to - from) * zoom) }}
                          title={`Webcam zoom · ${fmtTime(from)} · ${(b - a).toFixed(1)} s${off ? ' · not used' : ''}${onToggleZoom ? (off ? '\nClick to zoom here' : '\nClick to not zoom here') : ''}`}
                          onPointerDown={(e) => onToggleZoom && e.stopPropagation()}
                          onClick={(e) => {
                            if (!onToggleZoom) return;
                            e.stopPropagation();
                            onToggleZoom(span);
                          }}
                        />
                      );
                    }),
                )}
              </div>
            )}
          </div>
          <div className="tl-playhead" style={{ left: time * zoom }} />
        </div>
      </div>

      {menu && pieceMenu && (
        <div className="tl-menu" role="menu" style={{ left: menu.x, top: menu.y }} onContextMenu={(e) => e.preventDefault()}>
          {pieceMenu(menu.seg, flush).map((item) => (
            <button
              key={item.label}
              role="menuitem"
              title={item.hint}
              onClick={() => {
                setMenu(null);
                item.run();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      <div className="muted small shortcuts">
        {pieceMenu && (
          <>
            right-click a piece: make a short of it ·{' '}
          </>
        )}
        <kbd>Space</kbd> play · <kbd>M</kbd> mute · <kbd>Shift</kbd>+<kbd>&gt;</kbd>/<kbd>&lt;</kbd> speed ·<kbd>Q</kbd> cut left of playhead · <kbd>W</kbd> cut right · <kbd>S</kbd> split · drag across pieces (or Shift+click) to select several · <kbd>J</kbd> combine them into one ·{' '}
        <kbd>Del</kbd> delete selected · drag a piece's edge to trim it, or out to bring back cut footage
        · <kbd>Ctrl+Z</kbd> undo · <kbd>←</kbd>/<kbd>→</kbd> frame (Shift: 1 s) · <kbd>↑</kbd>/<kbd>↓</kbd> edit points · <kbd>Ctrl</kbd>+wheel zoom ·{' '}
        <kbd>\</kbd> fit
      </div>
    </section>
  );
}
