import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { camZoomFilter, isPicked, pickAll, pickedZooms, spokenIn, spansInClip, togglePick, zoomAt, zoomBox, zoomSpans } from '../server/edit/camzoom.ts';
import { renderReel } from '../server/edit/render.ts';
import { checkFfmpeg, FFMPEG, probe, runFfmpeg } from '../server/util/ffmpeg.ts';
import type { CaptionLine } from '../server/types.ts';

const rules = { minSeconds: 2.5, minWords: 6 };
const line = (start: number, end: number, words: number, extra: Partial<CaptionLine> = {}): CaptionLine => ({
  id: `l${start}`, start, end, lang: 'en', source: 'whisper',
  words: Array.from({ length: words }, (_, i) => ({ start: start + ((end - start) * i) / words, end: start + ((end - start) * (i + 1)) / words, text: `w${i}` })),
  ...extra,
} as CaptionLine);

describe('which speech zooms', () => {
  it('a transcribed sentence does; a short callout does not', () => {
    const spans = zoomSpans(null, [line(10, 11, 3), line(20, 23, 8)], rules, 1);
    expect(spans).toEqual([[20, 23.3]]); // held 0.3 s past the last word
  });

  it('a long line with too few words does not (a drawn-out callout), and removed lines never do', () => {
    expect(zoomSpans(null, [line(10, 14, 3), line(20, 24, 9, { removed: true })], rules, 1)).toEqual([]);
  });

  it('without a transcript: speech runs long enough, joined across short pauses', () => {
    const speech = { utterances: [[5, 6], [10, 11.5], [11.9, 13.2], [30, 31]] as [number, number][] };
    expect(zoomSpans(speech, null, rules, 1)).toEqual([[10, 13.5]]);
  });

  it('sentences close together zoom as one', () => {
    expect(zoomSpans(null, [line(10, 13, 8), line(13.8, 17, 8)], rules, 1)).toEqual([[10, 17.3]]);
    expect(zoomSpans(null, [line(10, 13, 8), line(20, 23, 8)], rules, 1)).toHaveLength(2);
  });
});

describe('spans in a piece', () => {
  it('in the piece’s own seconds, after its speed; ones outside it are dropped', () => {
    const spans: [number, number][] = [[5, 8], [12, 14], [40, 42]];
    expect(spansInClip(spans, { start: 10, end: 20 }, 0.5)).toEqual([[2, 4]]);
    expect(spansInClip(spans, { start: 10, end: 20, speed: 0.5 }, 0.5)).toEqual([[4, 8]]);
  });

  it('a span ending just before the piece still shrinks inside it; one cut by the piece start stays zoomed', () => {
    const [[a, b]] = spansInClip([[9, 9.8]], { start: 10, end: 20 }, 0.5);
    expect(a).toBeCloseTo(-1, 6);
    expect(b).toBeCloseTo(-0.2, 6);
    expect(spansInClip([[8, 12]], { start: 10, end: 20 }, 0.5)).toEqual([[-2, 2]]);
  });
});

describe('the transition', () => {
  const r = 0.5;
  const spans: [number, number][] = [[1, 3]];
  it('eases in from the span start and out after its end, never jumping', () => {
    expect(zoomAt(spans, 1, r)).toBe(0);
    expect(zoomAt(spans, 1.25, r)).toBeCloseTo(0.5, 5);
    expect(zoomAt(spans, 1.5, r)).toBe(1);
    expect(zoomAt(spans, 3, r)).toBe(1);
    expect(zoomAt(spans, 3.25, r)).toBeCloseTo(0.5, 5);
    expect(zoomAt(spans, 3.5, r)).toBe(0);
    let last = 0;
    for (let t = 0; t <= 4; t += 1 / 60) {
      const e = zoomAt(spans, t, r);
      expect(Math.abs(e - last)).toBeLessThan(0.06); // a 60 fps frame never moves it far
      last = e;
    }
  });

  it('a piece starting mid-sentence starts zoomed', () => {
    expect(zoomAt([[-2, 2]], 0, r)).toBe(1);
  });
});

describe('the box', () => {
  it('grows away from the corner it sits in', () => {
    expect(zoomBox({ x: 0, y: 0, w: 0.2, h: 0.2 }, 1000, 500, 2, 1)).toEqual({ x: 0, y: 0, w: 400, h: 200 });
    expect(zoomBox({ x: 0.8, y: 0, w: 0.2, h: 0.2 }, 1000, 500, 2, 1)).toEqual({ x: 600, y: 0, w: 400, h: 200 });
    expect(zoomBox({ x: 0, y: 0.8, w: 0.2, h: 0.2 }, 1000, 500, 2, 0.5)).toMatchObject({ y: 350, h: 150 });
  });

  it('never grows past the frame', () => {
    expect(zoomBox({ x: 0, y: 0, w: 0.6, h: 0.2 }, 1000, 500, 3, 1).w).toBeCloseTo(1000, 6);
  });
});

describe('the filter', () => {
  it('nothing to zoom in a piece: no filter at all', () => {
    expect(camZoomFilter({ x: 0, y: 0, w: 0.2, h: 0.2 }, 1920, 1080, 2, [], 0.5)).toBeNull();
  });

  it('top-left stays put; top-right grows to the left', () => {
    const tl = camZoomFilter({ x: 0, y: 0, w: 0.2, h: 0.2 }, 1920, 1080, 2, [[1, 3]], 0.5)!;
    expect(tl).toContain('crop=384:216:0:0');
    expect(tl).toContain("overlay=x='0':y='0'");
    const tr = camZoomFilter({ x: 0.8, y: 0, w: 0.2, h: 0.2 }, 1920, 1080, 2, [[1, 3]], 0.5)!;
    expect(tr).toContain('crop=384:216:1536:0');
    expect(tr).toContain("overlay=x='1920-overlay_w':y='0'");
  });
});

describe.skipIf(!checkFfmpeg().ok)('zooming in a render', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs2h-zoom-'));
  /** a white "webcam" of 200×120 in the top-left of a black 1280×720 frame */
  async function source() {
    const out = join(dir, 'cam.mp4');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=30:d=4,drawbox=x=0:y=0:w=200:h=120:color=white:t=fill',
      '-f', 'lavfi', '-i', 'sine=f=440:d=4:sample_rate=48000',
      '-map', '0:v', '-map', '1:a', '-ac', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out,
    ]);
    return out;
  }
  /** how wide the white box is along row 60, at time t of a video */
  function widthAt(file: string, t: number) {
    // two rows (a 4:2:0 video can't be cut to one); the first is counted
    const raw = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'crop=1280:2:0:60', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 }).stdout;
    let w = 0;
    for (const v of raw.subarray(0, 1280)) if (v > 200) w++;
    return w;
  }

  it('the camera grows over the transition, stays big, and goes back', async () => {
    const src = await source();
    const out = join(dir, 'zoomed.mp4');
    const rect = { x: 0, y: 0, w: 200 / 1280, h: 120 / 720 };
    const clip = { round: 1, start: 0, end: 4, momentIds: [], label: '' };
    await renderReel({
      videoPath: src, info: probe(src), clips: [clip], cards: new Map(), outPath: out, workDir: join(dir, 'work'),
      look: (c) => ({ before: [camZoomFilter(rect, 1280, 720, 2, spansInClip([[1, 2]], c, 0.5), 0.5)!], after: [], impact: null }),
    });
    const before = widthAt(out, 0.5);
    const growing = widthAt(out, 1.25);
    const big = widthAt(out, 1.75);
    const after = widthAt(out, 3.5);
    expect(before).toBeGreaterThan(190);
    expect(before).toBeLessThan(210);
    expect(big).toBeGreaterThan(390);
    expect(big).toBeLessThan(410);
    expect(growing).toBeGreaterThan(before + 30);
    expect(growing).toBeLessThan(big - 30);
    expect(after).toBeLessThan(210);
  }, 120_000);

  it('works in a slowed piece too (the other filter path)', async () => {
    const src = join(dir, 'cam.mp4');
    const out = join(dir, 'zoomed-slow.mp4');
    const rect = { x: 0, y: 0, w: 200 / 1280, h: 120 / 720 };
    const clip = { round: 1, start: 0, end: 2, momentIds: [], label: '', speed: 0.5 };
    await renderReel({
      videoPath: src, info: probe(src), clips: [clip], cards: new Map(), outPath: out, workDir: join(dir, 'work2'),
      look: (c) => ({ before: [camZoomFilter(rect, 1280, 720, 2, spansInClip([[0.5, 1.5]], c, 0.5), 0.5)!], after: [], impact: null }),
    });
    expect(widthAt(out, 2)).toBeGreaterThan(380); // span 1 s–3 s of output: full size by 1.5 s
  }, 120_000);
});

describe('picking which zooms play', () => {
  it('matches the same sentence even when detected a little differently', () => {
    expect(isPicked([10, 14], [[10.3, 14.2]])).toBe(true);
    expect(isPicked([10, 14], [[13.5, 18]])).toBe(false); // only a sliver overlaps
    expect(isPicked([10, 14], undefined)).toBe(false);
  });

  it('starts with none, ticks and unticks one at a time', () => {
    const spans: [number, number][] = [[10, 14], [20, 25], [30, 33]];
    expect(pickedZooms(spans, undefined)).toEqual([]);
    let on = togglePick(spans[1], []);
    on = togglePick(spans[2], on);
    expect(pickedZooms(spans, on)).toEqual([[20, 25], [30, 33]]);
    on = togglePick(spans[1], on);
    expect(pickedZooms(spans, on)).toEqual([[30, 33]]);
  });

  it('checks all', () => {
    const spans: [number, number][] = [[10, 14], [20, 25.12345]];
    expect(pickedZooms(spans, pickAll(spans))).toEqual(spans);
  });
});

describe('only your own mic zooms', () => {
  const line = (id: string, from: number, n: number): CaptionLine =>
    ({ id, start: from, end: from + n * 0.5, text: '', words: Array.from({ length: n }, (_, i) => ({ start: from + i * 0.5, end: from + i * 0.5 + 0.4, text: 'w' })) }) as unknown as CaptionLine;

  it('counts a line as yours when your mic has speech over at least half of it', () => {
    expect(spokenIn([10, 14], [[10, 12.5]])).toBe(true);
    expect(spokenIn([10, 14], [[10, 11], [13.5, 14]])).toBe(false);
  });

  it("drops a teammate's sentence from the transcript", () => {
    const lines = [line('me', 10, 8), line('friend', 30, 8)];
    const mine: [number, number][] = [[9.9, 13.9]];
    expect(zoomSpans(null, lines, { minSeconds: 2.5, minWords: 6 }, 0.6).length).toBe(2);
    const only = zoomSpans(null, lines, { minSeconds: 2.5, minWords: 6 }, 0.6, mine);
    expect(only.length).toBe(1);
    expect(only[0][0]).toBeCloseTo(10, 5);
  });
});
