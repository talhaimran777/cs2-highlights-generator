import { describe, expect, it } from 'vitest';
import { withEncoderRetry } from '../server/edit/render.ts';

const nvencError = new Error('ffmpeg exited 2981409195: [av1_nvenc] Failed unlocking input buffer!: generic error (20) Error submitting video frame to the encoder');

describe('withEncoderRetry', () => {
  it('runs a segment again after a GPU encoder glitch', async () => {
    let n = 0;
    const r = await withEncoderRetry(async () => {
      if (++n === 1) throw nvencError;
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(n).toBe(2);
  });

  it("doesn't retry other errors", async () => {
    let n = 0;
    await expect(withEncoderRetry(async () => {
      n++;
      throw new Error('ffmpeg exited 1: No such file or directory');
    })).rejects.toThrow('No such file');
    expect(n).toBe(1);
  });

  it('gives up after three tries', async () => {
    let n = 0;
    await expect(withEncoderRetry(async () => {
      n++;
      throw nvencError;
    })).rejects.toThrow('nvenc');
    expect(n).toBe(3);
  }, 10000);
});
