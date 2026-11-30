import { describe, expect, it } from 'vitest';
import { applyEdits, combineEdits, normalizeCuts, orderClips, splitAtFiles, subtractRange } from '../server/edit/edits.ts';
import type { Clip } from '../server/types.ts';

const clip = (round: number, start: number, end: number, extra: Partial<Clip> = {}): Clip => ({
  round, start, end, momentIds: [`m${round}`], label: `R${round}`, ...extra,
});
const ranges = (clips: Clip[]) => clips.map((c) => [c.start, c.end]);

describe('added footage', () => {
  it('extends the clip it touches, before cuts are applied', () => {
    const out = applyEdits([clip(1, 10, 20)], { cuts: [[6, 7]], splits: [], adds: [[5, 10], [20, 22]] });
    expect(ranges(out)).toEqual([[5, 6], [7, 22]]);
  });

  it('never grows into the neighbouring clip, and ignores adds touching no clip', () => {
    const out = applyEdits([clip(1, 10, 20), clip(2, 25, 30)], { cuts: [], splits: [], adds: [[18, 28], [40, 50]] });
    expect(ranges(out)).toEqual([[10, 25], [25, 30]]);
  });

  it('subtractRange takes a range out of cuts', () => {
    expect(subtractRange([[0, 5], [10, 20]], [3, 12])).toEqual([[0, 3], [12, 20]]);
    expect(subtractRange([[10, 20]], [5, 25])).toEqual([]);
  });
});

describe('combining pieces (J)', () => {
  const NONE = { cuts: [], splits: [], adds: [] };

  it('two pieces of one clip: the split goes, and the cut between them comes back', () => {
    const edits = { cuts: [[14, 16]] as [number, number][], splits: [12], adds: [] };
    const combined = combineEdits(edits, 12, 20); // pieces 12–14 and 16–20
    expect(combined.splits).toEqual([12]); // the outer edge stays
    expect(ranges(applyEdits([clip(1, 10, 20)], combined))).toEqual([[10, 20]]);
  });

  it('pieces of different clips become one clip, with the gap between them', () => {
    const out = applyEdits([clip(1, 10, 20), clip(2, 25, 30), clip(3, 40, 50)], combineEdits(NONE, 10, 30));
    expect(ranges(out)).toEqual([[10, 30], [40, 50]]);
    expect(out[0].momentIds).toEqual(['m1', 'm2']);
    expect(out[0].label).toBe('R1 + R2');
    expect(out[0].round).toBe(1);
  });

  it('keeps the outer speech holds of the clips it joins', () => {
    const a = clip(1, 10, 20, { speech: { start: 1, end: 2 } });
    const b = clip(2, 25, 30, { speech: { start: 3, end: 4 } });
    expect(applyEdits([a, b], combineEdits(NONE, 10, 30))[0].speech).toEqual({ start: 1, end: 4 });
  });

  it('footage merely brought back across a join does not combine the clips', () => {
    const out = applyEdits([clip(1, 10, 20), clip(2, 25, 30)], { ...NONE, adds: [[18, 28]] });
    expect(ranges(out)).toEqual([[10, 25], [25, 30]]);
  });

  it('combines clips from different files (clips mode), their bounds covering both', () => {
    const a = clip(1, 2, 10, { bounds: [0, 10] });
    const b = clip(2, 10, 18, { bounds: [10, 20] });
    const out = applyEdits([a, b], combineEdits(NONE, 2, 18));
    expect(ranges(out)).toEqual([[2, 18]]);
    expect(out[0].bounds).toEqual([0, 20]);
  });

  it('splitAtFiles: a piece across clip files renders as one part per file', () => {
    const c = clip(1, 2, 25, { bounds: [0, 30], speech: { start: 1, end: 2 }, blend: 0.3 });
    const parts = splitAtFiles([c, clip(3, 40, 45)], [0, 10, 20, 30]);
    expect(ranges(parts)).toEqual([[2, 10], [10, 20], [20, 25], [40, 45]]);
    expect(parts.map((x) => x.round)).toEqual([1, 1, 1, 3]);
    expect(parts.map((x) => x.speech)).toEqual([{ start: 1, end: 0 }, { start: 0, end: 0 }, { start: 0, end: 2 }, undefined]);
    expect(parts.map((x) => x.blend)).toEqual([0.3, undefined, undefined, undefined]);
  });

  it('a later cut inside the combined piece still splits it', () => {
    const combined = combineEdits(NONE, 10, 30);
    const out = applyEdits([clip(1, 10, 20), clip(2, 25, 30)], { ...combined, cuts: [[22, 23]] });
    expect(ranges(out)).toEqual([[10, 22], [23, 30]]);
  });
});

describe('orderClips', () => {
  const clips = [clip(1, 0, 5), clip(2, 10, 12), clip(2, 14, 16), clip(3, 20, 25)];
  it('plays the clips in the given order, a clip’s pieces still in recording order', () => {
    expect(orderClips(clips, [3, 2, 1]).map((c) => [c.round, c.start])).toEqual([[3, 20], [2, 10], [2, 14], [1, 0]]);
  });
  it('clips the order leaves out keep their place after it; no order changes nothing', () => {
    expect(orderClips(clips, [3]).map((c) => c.round)).toEqual([3, 1, 2, 2]);
    expect(orderClips(clips, undefined)).toBe(clips);
  });
});

describe('applyEdits', () => {
  it('leaves clips alone without cuts', () => {
    const clips = [clip(1, 10, 20)];
    expect(applyEdits(clips, undefined)).toBe(clips);
    expect(applyEdits(clips, { cuts: [], splits: [5] })).toBe(clips);
  });

  it('splits a clip around a cut in the middle', () => {
    const out = applyEdits([clip(1, 10, 20)], { cuts: [[12, 15]], splits: [] });
    expect(ranges(out)).toEqual([[10, 12], [15, 20]]);
    expect(out.every((c) => c.round === 1 && c.momentIds[0] === 'm1')).toBe(true);
  });

  it('trims the edges of clips a cut overlaps', () => {
    const out = applyEdits([clip(1, 10, 20), clip(2, 30, 40)], { cuts: [[18, 33]], splits: [] });
    expect(ranges(out)).toEqual([[10, 18], [33, 40]]);
  });

  it('drops a clip that is cut whole, and ignores cuts outside every clip', () => {
    const out = applyEdits([clip(1, 10, 20), clip(2, 30, 40)], { cuts: [[9, 21], [50, 60]], splits: [] });
    expect(ranges(out)).toEqual([[30, 40]]);
  });

  it('drops leftover slivers', () => {
    const out = applyEdits([clip(1, 10, 20)], { cuts: [[10.05, 19.95]], splits: [] });
    expect(out).toEqual([]);
  });

  it('keeps the speech hold only on the outer edges', () => {
    const out = applyEdits([clip(1, 10, 20, { speech: { start: 1, end: 2 } })], { cuts: [[14, 16]], splits: [] });
    expect(out.map((c) => c.speech)).toEqual([{ start: 1, end: 0 }, { start: 0, end: 2 }]);
  });

  it('still applies after the clips are re-planned longer', () => {
    const edits = { cuts: [[14, 16]] as [number, number][], splits: [] };
    expect(ranges(applyEdits([clip(1, 12, 20)], edits))).toEqual([[12, 14], [16, 20]]);
    expect(ranges(applyEdits([clip(1, 8, 22)], edits))).toEqual([[8, 14], [16, 22]]);
  });
});

describe('normalizeCuts', () => {
  it('sorts, orients and merges overlapping cuts', () => {
    expect(normalizeCuts([[20, 15], [1, 3], [2, 5], [16, 18], [7, 7]])).toEqual([[1, 5], [15, 20]]);
  });
});
