import { describe, expect, it } from 'vitest';
import { encodeArgs, exportSettings, youtubeBitrate } from '../server/edit/render.ts';
import type { VideoInfo } from '../server/util/ffmpeg.ts';

describe("YouTube's recommended bitrate", () => {
  it('is 24 Mbps for 1440p at 60 fps, 16 at 30', () => {
    expect(youtubeBitrate(2560, 1440, '60/1')).toBe(24e6);
    expect(youtubeBitrate(2560, 1440, '60000/1001')).toBe(24e6);
    expect(youtubeBitrate(2560, 1440, '30/1')).toBe(16e6);
  });

  it('follows the other sizes', () => {
    expect(youtubeBitrate(3840, 2160, '60/1')).toBe(68e6);
    expect(youtubeBitrate(1920, 1080, '60/1')).toBe(12e6);
    expect(youtubeBitrate(1280, 720, '30/1')).toBe(5e6);
  });
});

describe('long-form encode', () => {
  const info = {
    width: 2560, height: 1440, fps: '60/1', duration: 10,
    encoding: { codec: 'h264', profile: 'High', pixFmt: 'yuv420p', bitRate: 40e6 },
    audio: [{ index: 1, codec: 'aac', sampleRate: 48000, channels: 2, bitRate: 160000 }],
  } as unknown as VideoInfo;

  it("targets the given bitrate instead of the recording's, same codec", () => {
    const args = encodeArgs(info, 24e6);
    expect(args[args.indexOf('-b:v') + 1]).toBe('24000k');
    expect(exportSettings(info, 24e6)).toMatchObject({ codec: 'h264', bitRate: 24e6, bitRateFrom: 'youtube' });
  });

  it("keeps the recording's bitrate without one", () => {
    const args = encodeArgs(info);
    expect(args[args.indexOf('-b:v') + 1]).toBe('40000k');
    expect(exportSettings(info).bitRateFrom).toBe('source');
  });
});
