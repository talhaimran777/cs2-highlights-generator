// Webcam zoom for the long-form video: while the streamer speaks a full
// sentence (not a two-word callout), the webcam in the corner of the recording
// grows to about twice its size over the gameplay, then eases back. No
// server-only imports: the editor's preview uses the same spans and easing.

import type { CaptionLine, Clip, Rect } from '../types.ts';

export interface CamZoomSettings {
  enabled: boolean;
  /** the webcam in the recording, as fractions of the frame; null = not marked yet */
  camera: Rect | null;
  /** how big it grows (2 = twice the width and height) */
  scale: number;
  /** speech at least this long counts as a sentence */
  minSeconds: number;
  /** with a transcript, a sentence also needs at least this many words */
  minWords: number;
  /** how long the grow (and the shrink) takes, in seconds */
  transitionS: number;
  /**
   * the audio track (0-based) only the streamer's own mic is on: only their
   * speech zooms, not teammates on Discord. null = every voice track
   */
  micTrack: number | null;
}

/** sentences closer than this zoom as one (the camera doesn't shrink and grow again in between) */
const MERGE_GAP_S = 1.2;
/** it stays big this long after the last word, so it doesn't shrink on the last syllable */
const HOLD_S = 0.3;

/**
 * When the camera zooms, in recording seconds (timeline seconds in clips
 * mode): the transcript's lines with enough words and length, or without a
 * transcript, speech runs (joined across short pauses) that are long enough.
 * Close ones are merged; each holds a moment past its end.
 */
export function zoomSpans(
  speech: { utterances: [number, number][] } | null | undefined,
  transcript: CaptionLine[] | null | undefined,
  s: Pick<CamZoomSettings, 'minSeconds' | 'minWords'>,
  sentenceGap: number,
  /** only lines spoken here count (the streamer's own mic): a transcript of every voice track has teammates' lines too */
  ownSpeech?: [number, number][],
): [number, number][] {
  const lines = (transcript ?? []).filter((l) => !l.removed && l.words.length > 0 && (!ownSpeech || spokenIn([l.words[0].start, l.words.at(-1)!.end], ownSpeech)));
  const found: [number, number][] = lines.length
    ? lines
        .map((l): [number, number] & { n?: number } => Object.assign([l.words[0].start, l.words.at(-1)!.end] as [number, number], { n: l.words.length }))
        .filter((x) => (x.n ?? 0) >= s.minWords && x[1] - x[0] >= s.minSeconds)
        .map(([a, b]): [number, number] => [a, b])
    : joinRuns(speech?.utterances ?? [], sentenceGap).filter(([a, b]) => b - a >= s.minSeconds);
  return joinRuns(found, MERGE_GAP_S).map(([a, b]) => [a, b + HOLD_S]);
}

/** At least half of the line is speech on the own mic. */
export function spokenIn([a, b]: [number, number], speech: [number, number][]): boolean {
  let covered = 0;
  for (const [x, y] of speech) covered += Math.max(0, Math.min(b, y) - Math.max(a, x));
  return covered >= 0.5 * (b - a);
}

/** Runs closer than `gap` joined into one, sorted. */
function joinRuns(runs: [number, number][], gap: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...runs].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a - last[1] < gap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * The spans that show in a piece, in its output seconds (0 = its first frame,
 * after its speed). Not cut to the piece: a piece that starts mid-sentence
 * starts already zoomed, and the shrink after a span ending near the piece's
 * start still plays.
 */
export function spansInClip(spans: [number, number][], clip: Pick<Clip, 'start' | 'end' | 'speed'>, transitionS: number): [number, number][] {
  const speed = clip.speed ?? 1;
  const dur = (clip.end - clip.start) / speed;
  return spans
    .map(([a, b]): [number, number] => [(a - clip.start) / speed, (b - clip.start) / speed])
    .filter(([a, b]) => a < dur && b + transitionS > 0);
}

/** How far zoomed (0 = normal, 1 = full size) at time t: eased in over `r` from a span's start, out over `r` from its end. */
export function zoomAt(spans: [number, number][], t: number, r: number): number {
  let p = 0;
  for (const [a, b] of spans) p = Math.max(p, Math.min(1, Math.max(0, Math.min((t - a) / r, (b + r - t) / r))));
  return p * p * (3 - 2 * p); // smoothstep: gentle at both ends
}

/** The camera box's size and place at zoom `e` (0..1), in pixels of a `fw`×`fh` frame: it grows away from the corner it sits nearest. */
export function zoomBox(rect: Rect, fw: number, fh: number, scale: number, e: number) {
  const s = 1 + (fitScale(rect, scale) - 1) * e;
  const w = rect.w * fw * s;
  const h = rect.h * fh * s;
  const left = rect.x + rect.w / 2 <= 0.5;
  const top = rect.y + rect.h / 2 <= 0.5;
  return { x: left ? rect.x * fw : (rect.x + rect.w) * fw - w, y: top ? rect.y * fh : (rect.y + rect.h) * fh - h, w, h };
}

/** the scale, no bigger than fits the frame */
const fitScale = (rect: Rect, scale: number) => Math.max(1, Math.min(scale, 1 / Math.max(rect.w, 1e-3), 1 / Math.max(rect.h, 1e-3)));

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
const num = (n: number) => String(Math.round(n * 1000) / 1000);

/**
 * The ffmpeg sub-graph that zooms the camera over a piece (`spans` from
 * spansInClip), for a frame of `fw`×`fh`: the camera cut out, scaled each
 * frame by the eased zoom, and laid over the frame at its own corner while
 * zoomed. Null when nothing in the piece zooms.
 */
export function camZoomFilter(rect: Rect, fw: number, fh: number, scale: number, spans: [number, number][], r: number): string | null {
  if (spans.length === 0 || scale <= 1) return null;
  const W = even(rect.w * fw);
  const H = even(rect.h * fh);
  const X = Math.max(0, Math.min(fw - W, Math.round(rect.x * fw)));
  const Y = Math.max(0, Math.min(fh - H, Math.round(rect.y * fh)));
  const s = fitScale(rect, scale);
  // eased progress, the same as zoomAt: the largest of each span's ramp, then smoothstep
  // (every expression is inside single quotes, so its commas need no escaping)
  const ramp = spans.map(([a, b]) => `clip(min((t-${num(a)})/${num(r)},(${num(b + r)}-t)/${num(r)}),0,1)`);
  const p = ramp.reduce((acc, x) => `max(${acc},${x})`);
  const z = `(1+${num(s - 1)}*st(0,${p})*ld(0)*(3-2*ld(0)))`;
  const left = rect.x + rect.w / 2 <= 0.5;
  const top = rect.y + rect.h / 2 <= 0.5;
  const x = left ? String(X) : `${X + W}-overlay_w`;
  const y = top ? String(Y) : `${Y + H}-overlay_h`;
  // only while zoomed at all: at rest the recording's own camera shows, untouched
  const on = `gt(${p},0)`;
  return [
    'split[czmain][czcam]',
    `[czcam]crop=${W}:${H}:${X}:${Y},scale=w='trunc(${W}*${z}/2)*2':h='trunc(${H}*${z}/2)*2':eval=frame[czbig]`,
    `[czmain][czbig]overlay=x='${x}':y='${y}':eval=frame:enable='${on}'`,
  ].join(';');
}

/**
 * A zoom the user ticked: the same sentence as one in `picked` (spans in
 * recording seconds, saved when it was ticked). Matched by overlap, not exact
 * times, so it stays ticked when the speech is detected again a little
 * differently. Zooms start unticked.
 */
export function isPicked(span: [number, number], picked: [number, number][] | undefined): boolean {
  if (!picked?.length) return false;
  const [a, b] = span;
  return picked.some(([x, y]) => Math.min(b, y) - Math.max(a, x) >= 0.5 * Math.min(b - a, y - x));
}

/** The zooms that play: the ticked ones. */
export function pickedZooms(spans: [number, number][], picked: [number, number][] | undefined): [number, number][] {
  return spans.filter((s) => isPicked(s, picked));
}

/** `picked` with one zoom switched: ticked (saved), or unticked (whatever matched it dropped). */
export function togglePick(span: [number, number], picked: [number, number][] | undefined): [number, number][] {
  const list = picked ?? [];
  return isPicked(span, list) ? list.filter((o) => !isPicked(span, [o])) : [...list, [round3(span[0]), round3(span[1])]];
}

/** Every one of these ticked (Check all). */
export const pickAll = (spans: [number, number][]): [number, number][] => spans.map(([a, b]) => [round3(a), round3(b)]);

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Older projects' turned-off list: the same overlap match. */
export const isZoomOffLegacy = isPicked;
