// Editor cuts. No server-only imports: the web editor uses this too.
import type { Clip, Edits } from '../types.ts';

const MIN_PIECE_S = 0.1;

/**
 * Applies the editor's edits to the clips. Added footage first extends the clip
 * it touches (never into a neighbouring clip); then cuts are removed. A cut
 * inside a clip splits it in two; pieces keep the clip's round, moments and
 * label. Edits are in recording time, so ones that no longer touch any clip
 * simply do nothing.
 */
export function applyEdits(clips: Clip[], edits: Edits | null | undefined): Clip[] {
  const cuts = normalizeCuts(edits?.cuts ?? []);
  const extended = joinBridged(extendClips(clips, normalizeCuts(edits?.adds ?? [])), normalizeCuts(edits?.joins ?? []));
  if (cuts.length === 0) return extended;
  return extended.flatMap((c) => {
    const pieces: Clip[] = [];
    let from = c.start;
    for (const [a, b] of cuts) {
      if (b <= from || a >= c.end) continue;
      if (a > from) pieces.push({ ...c, momentIds: [...c.momentIds], start: from, end: a });
      from = Math.max(from, b);
    }
    if (from < c.end) pieces.push({ ...c, momentIds: [...c.momentIds], start: from, end: c.end });
    const kept = pieces.filter((x) => x.end - x.start >= MIN_PIECE_S);
    // the speech hold only applies to the clip's outer edges
    return kept.map((x, i) =>
      x.speech
        ? { ...x, speech: { start: i === 0 && x.start === c.start ? x.speech.start : 0, end: i === kept.length - 1 && x.end === c.end ? x.speech.end : 0 } }
        : x,
    );
  });
}

const TOUCH_S = 1e-3;

/** Grows each clip over the added ranges touching its edges, up to the neighbouring clips (and its source clip's ends). */
function extendClips(clips: Clip[], adds: [number, number][]): Clip[] {
  if (adds.length === 0) return clips;
  const out: Clip[] = [];
  clips.forEach((c, i) => {
    const lo = Math.max(out.at(-1)?.end ?? 0, c.bounds?.[0] ?? 0); // the previous clip, as extended
    const hi = Math.min(clips[i + 1]?.start ?? Infinity, c.bounds?.[1] ?? Infinity);
    let { start, end } = c;
    for (const [a, b] of adds) {
      if (a < start && b >= start - TOUCH_S) start = Math.max(lo, a);
      if (b > end && a <= end + TOUCH_S) end = Math.min(hi, b);
    }
    out.push(start === c.start && end === c.end ? c : { ...c, start, end });
  });
  return out;
}

/**
 * Clips that touch inside a combined range (the editor's Combine, J) become one
 * clip: one piece on the timeline. Other touching clips stay apart. In clips
 * mode a combined piece may run from one clip file into the next; playback and
 * the export split it there again (splitAtFiles).
 */
function joinBridged(clips: Clip[], joins: [number, number][]): Clip[] {
  if (joins.length === 0) return clips;
  const out: Clip[] = [];
  for (const c of clips) {
    const prev = out.at(-1);
    const bridged = prev && c.start - prev.end <= TOUCH_S && joins.some(([a, b]) => a < prev.end && b > c.start);
    const alike = (prev?.speed ?? 1) === (c.speed ?? 1) && !prev?.teaser && !c.teaser;
    if (prev && bridged && alike) {
      const { seamless: _s, speech: _sp, bounds: _b, ...rest } = prev;
      const seamless = prev.seamless === 'start' ? 'start' : c.seamless === 'end' ? 'end' : undefined;
      // clips mode: the piece now runs from the first clip file into the next (see splitAtFiles)
      const bounds: [number, number] | undefined = prev.bounds && c.bounds ? [Math.min(prev.bounds[0], c.bounds[0]), Math.max(prev.bounds[1], c.bounds[1])] : prev.bounds ?? c.bounds;
      out[out.length - 1] = {
        ...rest,
        ...(bounds ? { bounds } : {}),
        end: c.end,
        momentIds: [...new Set([...prev.momentIds, ...c.momentIds])],
        label: prev.label === c.label ? prev.label : `${prev.label} + ${c.label}`,
        ...(prev.speech || c.speech ? { speech: { start: prev.speech?.start ?? 0, end: c.speech?.end ?? 0 } } : {}),
        ...(seamless ? { seamless } : {}),
      };
    } else out.push(c);
  }
  return out;
}

/**
 * The editor's Combine: the pieces from `from` to `to` (recording seconds: the
 * first piece's start, the last one's end) made one continuous piece. The
 * splits between them go, the footage cut between them comes back, and the
 * added range joins the clips they belong to (see joinBridged).
 */
export function combineEdits(edits: Edits, from: number, to: number): Edits {
  return {
    cuts: subtractRange(edits.cuts, [from, to]),
    splits: edits.splits.filter((s) => s <= from + TOUCH_S || s >= to - TOUCH_S),
    adds: normalizeCuts([...(edits.adds ?? []), [from, to]]),
    joins: normalizeCuts([...(edits.joins ?? []), [from, to]]),
  };
}

/**
 * Clips mode: each clip cut where one clip file ends and the next starts
 * (`starts`: each file's start on the timeline), so every part plays from a
 * single file. A clip combined across files is one piece in the editor but
 * renders as its parts; only the first keeps the crossfade in and the start's
 * speech hold and seam, only the last the end's.
 */
export function splitAtFiles(clips: Clip[], starts: number[]): Clip[] {
  return clips.flatMap((c) => {
    const at = starts.filter((s) => s > c.start + TOUCH_S && s < c.end - TOUCH_S).sort((a, b) => a - b);
    if (at.length === 0) return [c];
    const points = [c.start, ...at, c.end];
    return points.slice(0, -1).map((from, i): Clip => {
      const first = i === 0;
      const last = i === points.length - 2;
      const { blend, speech, seamless, ...rest } = c;
      const part: Clip = { ...rest, momentIds: [...c.momentIds], start: from, end: points[i + 1] };
      if (first && blend) part.blend = blend;
      if (speech) part.speech = { start: first ? speech.start : 0, end: last ? speech.end : 0 };
      if ((first && seamless === 'start') || (last && seamless === 'end')) part.seamless = seamless;
      return part;
    });
  });
}

/**
 * The clips in the order they play: grouped by round (clip number in clips
 * mode) as `order` lists them, each round's pieces still in recording order.
 * Rounds `order` doesn't list keep their place after the listed ones. No
 * order, or the recording's own: unchanged.
 */
export function orderClips(clips: Clip[], order: number[] | null | undefined): Clip[] {
  if (!order?.length) return clips;
  const rank = (round: number) => {
    const i = order.indexOf(round);
    return i >= 0 ? i : order.length + round;
  };
  // stable: pieces of one round keep their order
  return clips.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c.round) - rank(b.c.round) || a.i - b.i).map((x) => x.c);
}

/** The ranges with [a, b] taken out of them. */
export function subtractRange(ranges: [number, number][], [a, b]: [number, number]): [number, number][] {
  return ranges.flatMap(([x, y]): [number, number][] =>
    y <= a || x >= b ? [[x, y]] : [...(x < a ? [[x, a] as [number, number]] : []), ...(y > b ? [[b, y] as [number, number]] : [])],
  );
}

/** Sorted, non-overlapping cuts with start < end. */
export function normalizeCuts(cuts: [number, number][]): [number, number][] {
  const sorted = cuts
    .map(([a, b]): [number, number] => [Math.min(a, b), Math.max(a, b)])
    .filter(([a, b]) => b - a > 0.001)
    .sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const c of sorted) {
    const last = out.at(-1);
    if (last && c[0] <= last[1]) last[1] = Math.max(last[1], c[1]);
    else out.push([...c]);
  }
  return out;
}
