import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { findArrivals, parseDemo, scoreRounds } from './demo/parse.ts';
import { buildMoments } from './demo/moments.ts';
import { detectKillfeed } from './sync/killfeed.ts';
import { fitSync, type Anchor } from './sync/align.ts';
import { planClips, protectSpeech, roundCardText } from './edit/plan.ts';
import { applyEdits, orderClips, splitAtFiles } from './edit/edits.ts';
import { CARD_SECONDS, encodeArgs, renderReel, SOCIAL, youtubeBitrate, type Bookend, type ClipLook } from './edit/render.ts';
import { camZoomFilter, isPicked, isZoomOffLegacy, pickedZooms, spansInClip, zoomSpans } from './edit/camzoom.ts';
import { bumperFile, bumperSeconds, reelTarget, type BumperKind } from './branding/bumper.ts';
import { imageSize, probe, runFfmpeg, type VideoInfo } from './util/ffmpeg.ts';
import { detectSpeech, type Speech } from './audio/speech.ts';
import { DEFAULT_SETTINGS, NO_EDITS, type CaptionLine, type Edits, type Clip, type MatchData, type Moment, type RoundIntro, type FeedKill, type Settings, type Short, type Source, type SyncModel } from './types.ts';
import { computePeaks, PEAKS_PER_SEC, readPeaks } from './audio/peaks.ts';
import { analyzeClip } from './clips/analyze.ts';
import { clipCardText, clipMoments, planSourceClips, roundStartsFrom } from './clips/moments.ts';
import { alignLines, transcribe } from './captions/transcribe.ts';
import { cleanupCaptions, retime } from './captions/cleanup.ts';
import { buildAss } from './captions/ass.ts';
import { fontMetrics, resolveFont } from './captions/fonts.ts';
import { loopOrder, matchShortClips, matchShortKills, matchShortRounds, SHORT_GAP_S, SHORT_MIN_KILLS, sourceShortClips, sourceShortKills, sourceShortRounds } from './shorts/plan.ts';
import { FEED_FADE_S, FEED_ROW, FEED_SHIFT_S, feedGoneAt, feedImageRect, feedOnScreen, holdKills, holdsFeed, feedMargin, feedStay, feedTextSize, feedTopPct, fitFeedScale, killfeedAss, slideFrom } from './shorts/killfeed.ts';
import { placeSubtitle, placeTitle, subtitleRoom, TITLE_FONT, titleAss, titleExtent, titlePreset } from './shorts/title.ts';
import { WHOOSH_SOURCE, planTeaser, TEASER_TAG, teaserCuts, teaserLook, teaserText, type TeaserMoment } from './teaser.ts';
import { grabFeedEntries } from './shorts/feedgrab.ts';
import { buildStory, shortStoryFromClip, shortStoryFromMatch, type MatchStory, type ShortStory } from './titles/story.ts';
import { generateShortTitles, generateTitles, type TitleSet } from './titles/generate.ts';
import { lastRoundKills } from './clips/moments.ts';
import { fitLayout, gameplayTop, overlayRect, shortFrame } from './shorts/layout.ts';
import { shortGraph } from './shorts/render.ts';

/** Bump when parsing/moments change in a way saved projects should pick up. */
const PROJECT_VERSION = 16;

export const DATA_DIR = resolve(process.env.CS2H_DATA ?? 'data');
const PROJECTS_DIR = join(DATA_DIR, 'projects');
const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
/** profile picture and cached intro / outro renders */
export const BRANDING_DIR = join(DATA_DIR, 'branding');
export const BUMPER_CACHE = join(BRANDING_DIR, 'cache');

export interface Project {
  id: string;
  version?: number;
  /**
   * 'captions' / 'edit': a recording without a demo, used whole (to try captions or the editor out).
   * 'clips': OBS replay clips without a demo, back to back on one timeline (`sources`);
   * videoPath is the first clip and `video` describes the whole timeline.
   */
  mode?: 'match' | 'captions' | 'edit' | 'clips';
  /**
   * clips mode, one clip made straight into a short (from the home page): the
   * whole clip is the short (round 1), its kill feed from the clip once read
   */
  direct?: boolean;
  /** clips mode: CS2 clips whose kill feed Claude reads (see readsKillfeed); missing = read */
  readKillfeed?: boolean;
  sources?: Source[];
  /** clips mode: the order the clips play in the video (clip numbers, dragged on the Highlights step); missing = as recorded */
  clipOrder?: number[];
  /** webcam zooms ticked to play (recording seconds; see isPicked); missing = none */
  camZoomOn?: [number, number][];
  /** older projects: the zooms turned off (everything else played); read once into camZoomOn */
  camZoomOff?: [number, number][];
  name: string;
  createdAt: string;
  videoPath: string;
  demoPath: string;
  video: VideoInfo;
  settings: Settings;
  match: MatchData;
  intros?: Record<number, RoundIntro>;
  moments: Moment[];
  sync: SyncModel | null;
  killfeedEvents: number[] | null;
  /** speech in the recording's voice track(s), so cuts never land mid-sentence */
  speech?: Speech | null;
  /** speech on the webcam zoom's mic track alone (settings.camZoom.micTrack), when that isn't already `speech` */
  zoomSpeech?: Speech | null;
  /** captions for the speech inside the reel (English / Roman Urdu), editable */
  transcript?: CaptionLine[] | null;
  /** cuts made in the editor */
  edits?: Edits;
  outputPath: string | null;
  /** vertical shorts made from single rounds */
  shorts?: Short[];
  /** YouTube titles for the highlight video, written by Claude from the match story */
  titles?: (TitleSet & { generatedAt: string; direction: string }) | null;
}

export function loadSettings(): Settings {
  if (!existsSync(SETTINGS_FILE)) return { ...DEFAULT_SETTINGS };
  return withDefaults(JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')));
}

/** Settings saved before a field existed get its default (caption settings too). */
export function withDefaults(s: Partial<Settings>): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    captions: { ...DEFAULT_SETTINGS.captions, ...s.captions },
    shortCaptions: { ...DEFAULT_SETTINGS.shortCaptions, ...s.shortCaptions },
    shortKillfeed: { ...DEFAULT_SETTINGS.shortKillfeed, ...s.shortKillfeed },
    shortOverlay: { ...DEFAULT_SETTINGS.shortOverlay, ...s.shortOverlay },
    shortTitle: { ...DEFAULT_SETTINGS.shortTitle, ...s.shortTitle },
    shortSubtitle: { ...DEFAULT_SETTINGS.shortSubtitle, ...s.shortSubtitle },
    camZoom: { ...DEFAULT_SETTINGS.camZoom, ...s.camZoom },
    // the open's first defaults ("COMING *UP*", 12 s) give way to today's (the label says it was never changed)
    teaser: {
      ...DEFAULT_SETTINGS.teaser,
      ...s.teaser,
      ...(s.teaser?.label === 'COMING *UP*' ? { label: DEFAULT_SETTINGS.teaser.label, seconds: s.teaser.seconds === 12 ? DEFAULT_SETTINGS.teaser.seconds : s.teaser.seconds } : {}),
    },
    // only today's fields (an older `lead` is dropped)
    shortLoop: { enabled: s.shortLoop?.enabled ?? DEFAULT_SETTINGS.shortLoop.enabled, after: s.shortLoop?.after ?? DEFAULT_SETTINGS.shortLoop.after },
  };
}

export function saveSettings(s: Settings) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
}

export function saveProject(p: Project) {
  mkdirSync(PROJECTS_DIR, { recursive: true });
  writeFileSync(join(PROJECTS_DIR, `${p.id}.json`), JSON.stringify(p));
}

export function getProject(id: string): Project | null {
  const f = join(PROJECTS_DIR, `${basename(id)}.json`);
  if (!existsSync(f)) return null;
  const p: Project = JSON.parse(readFileSync(f, 'utf8'));
  // settings added after this project was saved get their defaults;
  // the intro / outro belong to the channel, so every project uses the current ones
  p.settings = { ...withDefaults(p.settings), branding: loadSettings().branding };
  if (p.version !== PROJECT_VERSION) {
    upgradeProject(p);
    saveProject(p);
  }
  return p;
}

/**
 * Re-reads the demo for projects saved by an older version (e.g. before
 * assists and round intros), keeping the sync, kill-feed scan and toggles.
 */
function upgradeProject(p: Project) {
  p.settings = withDefaults(p.settings);
  // newer probes read the encoding settings
  if (clipsMode(p)) {
    placeSources(p, p.sources!.map((s) => (existsSync(s.path) ? { ...s, info: probe(s.path) } : s)));
    buildClipMoments(p);
  } else if (existsSync(p.videoPath)) p.video = probe(p.videoPath);
  if (existsSync(p.demoPath)) {
    p.match = parseDemo(p.demoPath);
    if (hasPlayer(p)) analyzePlayer(p);
    if (p.sync?.method === 'auto' && p.killfeedEvents) refitSync(p);
  }
  p.version = PROJECT_VERSION;
}

/** Scores, round intros and moments for the selected player. Keeps toggles/trims of moments that still exist. */
function analyzePlayer(p: Project) {
  const me = p.settings.steamId;
  scoreRounds(p.match.rounds, me);
  p.intros = existsSync(p.demoPath) ? findArrivals(p.demoPath, me, p.match.rounds, p.match.tickrate) : (p.intros ?? {});
  const old = new Map(p.moments.map((m) => [m.id, m]));
  p.moments = buildMoments(p.match, me, p.intros).map((m) => {
    const prev = old.get(m.id);
    return prev ? { ...m, enabled: prev.enabled, trimStart: prev.trimStart, trimEnd: prev.trimEnd } : m;
  });
}

function refitSync(p: Project) {
  p.sync = fitSync(syncAnchors(p), p.killfeedEvents!, p.match.tickrate, p.match.rounds.map((r) => r.num));
}

export function listProjects(): Pick<Project, 'id' | 'name' | 'createdAt'>[] {
  if (!existsSync(PROJECTS_DIR)) return [];
  return readdirSync(PROJECTS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const p = JSON.parse(readFileSync(join(PROJECTS_DIR, f), 'utf8')) as Project;
      return { id: p.id, name: p.name, createdAt: p.createdAt };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** A captions or editing test: a recording without a demo, used whole. */
export const recordingOnly = (p: Pick<Project, 'mode'>) => p.mode === 'captions' || p.mode === 'edit';

/** A recording on its own (no demo): the whole video is the reel, so captions or the editor can be tried on any clip. */
export function createRecordingTest(videoPath: string, mode: 'captions' | 'edit'): Project {
  if (!existsSync(videoPath)) throw new Error(`File not found: ${videoPath}`);
  const settings = loadSettings();
  const p: Project = {
    id: randomUUID().slice(0, 8),
    version: PROJECT_VERSION,
    mode,
    name: `${mode === 'edit' ? 'Editing' : 'Captions'} test · ${basename(videoPath, extname(videoPath))}`,
    createdAt: new Date().toISOString(),
    videoPath,
    demoPath: '',
    video: probe(videoPath),
    settings: { ...settings, steamId: '', voiceTracks: null },
    match: { demoPath: '', map: '', tickrate: 64, players: [], rounds: [], kills: [], bombs: [], combat: [] },
    moments: [],
    sync: null,
    killfeedEvents: null,
    outputPath: null,
  };
  saveProject(p);
  return p;
}

export const clipsMode = (p: Pick<Project, 'mode'>) => p.mode === 'clips';

/**
 * A clips project reads its clips' kill feed (CS2): what's kept, the kill feed on its
 * shorts, their titles. Off (any game), every clip is used whole. Older clips projects all read it.
 */
export const readsKillfeed = (p: Pick<Project, 'mode' | 'readKillfeed'>) => p.mode === 'clips' && p.readKillfeed !== false;

/** Lays the clips back to back: offsets, and `video` as the whole timeline (the first clip's format). */
function placeSources(p: Project, sources: Source[]) {
  let offset = 0;
  p.sources = sources.map((s) => {
    const placed = { ...s, offset };
    offset += s.info.duration;
    return placed;
  });
  p.video = { ...p.sources[0].info, duration: offset };
}

/** Clips as the export reads them: in clips mode, a piece combined across clip files cut back into one part per file. */
export const forRender = (p: Project, clips: Clip[]): Clip[] =>
  clipsMode(p) ? splitAtFiles(clips, (p.sources ?? []).map((s) => s.offset)) : clips;

/** The clip playing at a timeline time. */
export function sourceAt(p: Project, t: number): Source {
  const all = p.sources ?? [];
  return all.filter((s) => s.offset <= t + 1e-6).at(-1) ?? all[0];
}

/** OBS replay clips without a demo, in the order given (oldest first); `readKillfeed`: CS2 clips whose kill feed Claude reads (see readsKillfeed). */
export function createClipsProject(paths: string[], readKillfeed = true): Project {
  if (paths.length === 0) throw new Error('Pick at least one clip');
  for (const f of paths) if (!existsSync(f)) throw new Error(`File not found: ${f}`);
  const settings = loadSettings();
  const p: Project = {
    id: randomUUID().slice(0, 8),
    version: PROJECT_VERSION,
    mode: 'clips',
    readKillfeed,
    name: `Clips · ${basename(dirname(paths[0]))} (${paths.length})`,
    createdAt: new Date().toISOString(),
    videoPath: paths[0],
    demoPath: '',
    video: probe(paths[0]),
    settings: { ...settings, steamId: '', voiceTracks: null },
    match: { demoPath: '', map: '', tickrate: 64, players: [], rounds: [], kills: [], bombs: [], combat: [] },
    moments: [],
    sync: null,
    killfeedEvents: null,
    outputPath: null,
  };
  placeSources(
    p,
    paths.map((path) => ({ id: randomUUID().slice(0, 6), path, name: basename(path, extname(path)), info: probe(path), offset: 0, analysis: null })),
  );
  // several audio tracks (mic, Discord, game…): the voice tracks are ticked by hand, none to begin with
  if (Math.max(p.video.audio.length, ...(p.sources ?? []).map((s) => s.info.audio.length)) > 1) p.settings = { ...p.settings, voiceTracks: [] };
  // nothing to read: every clip, whole, at once
  if (!readKillfeed) buildClipMoments(p);
  saveProject(p);
  return p;
}

/** Moments from every analysed clip. Keeps toggles/trims of moments that still exist. */
export function buildClipMoments(p: Project) {
  // round starts come from the saved HUD readings, so a better rule needs no new reading
  for (const s of p.sources ?? []) if (s.analysis) s.analysis.roundStarts = roundStartsFrom(s.analysis.hud);
  const old = new Map(p.moments.map((m) => [m.id, m]));
  p.moments = (p.sources ?? []).flatMap((s, i) =>
    clipMoments(s, i, p.settings, readsKillfeed(p)).map((m) => {
      const prev = old.get(m.id);
      return prev ? { ...m, enabled: prev.enabled, trimStart: prev.trimStart, trimEnd: prev.trimEnd } : m;
    }),
  );
}

/**
 * Reads every clip that hasn't been read yet, all of them again (`'all'`), or
 * just the clips with the given ids. Each clip's result is saved as soon as
 * it's done, so a cancelled run keeps what it paid for. `save` gets each finished clip.
 */
export async function analyzeClips(
  p: Project,
  which: 'unread' | 'all' | string[],
  save: (src: Source) => void,
  onProgress?: (f: number) => void,
  signal?: AbortSignal,
) {
  const todo = (p.sources ?? []).filter((s) => (which === 'all' ? true : which === 'unread' ? !s.analysis : which.includes(s.id)));
  for (const [i, s] of todo.entries()) {
    const step = (f: number) => onProgress?.((i + f) / todo.length);
    try {
      s.analysis = await analyzeClip(s.path, s.info, p.settings, join(DATA_DIR, 'work', p.id, 'read'), step, signal);
      s.error = undefined;
      const u = s.analysis.usage;
      if (u.input) console.log(`read ${s.name}: ${u.input} input + ${u.output} output tokens`);
    } catch (e: any) {
      if (signal?.aborted) throw e;
      s.error = String(e?.message ?? e);
    }
    save(s);
  }
  return todo.length;
}

/** The editor's waveform for clips: each clip's peaks placed at its offset. */
export async function clipsPeaks(p: Project, outFile: string, onProgress?: (f: number) => void, signal?: AbortSignal) {
  const all = new Uint8Array(Math.ceil(p.video.duration * PEAKS_PER_SEC));
  const sources = p.sources ?? [];
  for (const [i, s] of sources.entries()) {
    const tmp = `${outFile}.${i}`;
    await computePeaks(s.path, s.info, tmp, (f) => onProgress?.((i + f) / sources.length), signal);
    const part = readPeaks(tmp)!;
    all.set(part.subarray(0, all.length - Math.round(s.offset * PEAKS_PER_SEC)), Math.round(s.offset * PEAKS_PER_SEC));
    rmSync(tmp, { force: true });
  }
  writeFileSync(outFile, all);
  return all.length;
}

export function createProject(videoPath: string, demoPath: string): Project {
  for (const f of [videoPath, demoPath]) if (!existsSync(f)) throw new Error(`File not found: ${f}`);
  const settings = loadSettings();
  const match = parseDemo(demoPath);
  // The remembered player only carries over if they're actually in this match.
  if (!match.players.some((pl) => pl.steamId === settings.steamId)) settings.steamId = '';
  const p: Project = {
    id: randomUUID().slice(0, 8),
    version: PROJECT_VERSION,
    name: `${match.map} · ${basename(videoPath, extname(videoPath))}`,
    createdAt: new Date().toISOString(),
    videoPath,
    demoPath,
    video: probe(videoPath),
    settings,
    match,
    moments: [],
    sync: null,
    killfeedEvents: null,
    outputPath: null,
  };
  // several audio tracks: the voice tracks are ticked in Sync, none to begin with
  if (p.video.audio.length > 1) p.settings = { ...p.settings, voiceTracks: [] };
  if (settings.steamId) analyzePlayer(p);
  saveProject(p);
  return p;
}

export const hasPlayer = (p: Project) => p.match.players.some((pl) => pl.steamId === p.settings.steamId);

/**
 * Changing who "me" rebuilds scores, intros and moments. An auto sync is
 * re-fitted from the cached kill-feed scan, since its anchors were the old
 * player's kills; a manual sync doesn't depend on the player.
 */
export function setPlayer(p: Project, steamId: string) {
  p.settings.steamId = steamId;
  analyzePlayer(p);
  if (p.sync?.method === 'auto') {
    if (p.killfeedEvents) refitSync(p);
    else p.sync = null;
  }
  saveSettings({ ...loadSettings(), steamId });
}

/** My kills, deaths and assists: exactly the kill-feed entries that get the red outline. */
export function syncAnchors(p: Project): Anchor[] {
  const me = p.settings.steamId;
  return p.match.kills
    .filter((k) => k.attacker === me || k.victim === me || k.assister === me)
    .map((k) => ({ tick: k.tick, round: k.round }));
}

export async function autoSync(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<SyncModel> {
  if (!hasPlayer(p)) throw new Error('Pick your player first');
  if (syncAnchors(p).length === 0) throw new Error('No kills or deaths for the selected player in this demo');
  const { events } = await detectKillfeed(p.videoPath, p.video, p.settings.killfeed, onProgress, signal);
  p.killfeedEvents = events;
  p.sync = fitSync(syncAnchors(p), events, p.match.tickrate, p.match.rounds.map((r) => r.num));
  return p.sync;
}

/** The clips before the editor's cuts. */
export function baseClipsFor(p: Project): Clip[] {
  if (recordingOnly(p)) {
    return [{ round: 0, start: 0, end: p.video.duration, momentIds: [], label: 'Full recording' }];
  }
  if (clipsMode(p)) {
    const clips = planSourceClips(p.moments, p.sources ?? [], p.settings);
    return p.speech && p.settings.protectSpeech ? protectSpeech(clips, p.speech, p.settings, p.video.duration) : clips;
  }
  if (!p.sync) return [];
  return planClips(p.moments, p.sync, p.settings, p.video.duration, p.speech);
}

/** What gets rendered: the planned clips minus the editor's cuts, in the order they play. */
export const clipsFor = (p: Project): Clip[] => orderClips(applyEdits(baseClipsFor(p), p.edits), p.clipOrder);

export const editsOf = (p: Project): Edits => p.edits ?? NO_EDITS;

/** Cached waveform of the whole recording, for the editor's timeline. */
// not under work/<id>: rendering clears that folder.
// v2: older waveforms of 6-track recordings went flat after ~12 min (see audioTracksArgs); the new name redraws them
export const peaksFile = (p: Project) => join(DATA_DIR, 'peaks', `${p.id}.v2.u8`);

export const voiceTracks =(p: Project) => p.settings.voiceTracks ?? p.video.audio.map((_, i) => i);

/** Speech in every clip, placed on the timeline at the clip's offset. */
async function clipsSpeech(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal, tracks = voiceTracks(p)): Promise<Speech> {
  const sources = p.sources ?? [];
  const out: Speech = { tracks, raw: [], utterances: [] };
  for (const [i, s] of sources.entries()) {
    const own = tracks.filter((t) => t < s.info.audio.length);
    const sp = await detectSpeech(s.path, s.info, own, (f) => onProgress?.((i + f) / sources.length), signal);
    const shift = ([a, b]: [number, number]): [number, number] => [a + s.offset, b + s.offset];
    out.raw.push(...sp.raw.map(shift));
    out.utterances.push(...sp.utterances.map(shift));
  }
  return out;
}

export async function analyzeSpeech(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<Speech> {
  if (voiceTracks(p).length === 0) throw new Error(clipsMode(p) ? 'Tick your voice tracks first' : 'Tick your voice tracks in the Sync step first');
  p.speech = clipsMode(p) ? await clipsSpeech(p, onProgress, signal) : await detectSpeech(p.videoPath, p.video, voiceTracks(p), onProgress, signal);
  return p.speech;
}

const onlyTrack = (s: Speech | null | undefined, track: number) => !!s && s.tracks.length === 1 && s.tracks[0] === track;

/**
 * The speech the webcam zoom follows: the streamer's own mic track when one is
 * chosen (found on its own, so teammates on Discord don't zoom the camera),
 * otherwise the project's speech. null while the mic track's isn't found yet.
 */
export function zoomSpeechOf(p: Project): Speech | null {
  const mic = p.settings.camZoom.micTrack;
  if (mic === null || mic === undefined) return p.speech ?? null;
  if (onlyTrack(p.speech, mic)) return p.speech!;
  return onlyTrack(p.zoomSpeech, mic) ? p.zoomSpeech! : null;
}

/** The zoom is on with a mic track whose speech hasn't been found yet. */
export const needsZoomSpeech = (p: Project) => {
  const z = p.settings.camZoom;
  return z.enabled && z.micTrack !== null && z.micTrack !== undefined && z.micTrack < p.video.audio.length && !zoomSpeechOf(p);
};

/** Finds speech on the webcam zoom's mic track only. */
export async function analyzeZoomSpeech(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<Speech> {
  const mic = p.settings.camZoom.micTrack;
  if (mic === null || mic === undefined) throw new Error('Pick your mic track first');
  p.zoomSpeech = clipsMode(p) ? await clipsSpeech(p, onProgress, signal, [mic]) : await detectSpeech(p.videoPath, p.video, [mic], onProgress, signal);
  return p.zoomSpeech;
}

const overlaps = (a: [number, number], clips: Clip[]) => clips.some((c) => a[1] > c.start && a[0] < c.end);

/** Caption lines for speech that's in the reel right now (removed lines left out). */
export function reelCaptions(p: Project, clips = clipsFor(p)): CaptionLine[] {
  return (p.transcript ?? []).filter((l) => !l.removed && overlaps([l.start, l.end], clips));
}

/**
 * Transcribes the speech inside the reel from scratch: every earlier line
 * (edited and removed ones too) is replaced.
 */
export async function transcribeProject(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal) {
  if (!p.speech) throw new Error('Speech detection has to finish first');
  if (!p.sync && !recordingOnly(p)) throw new Error('Sync the recording first');
  const clips = clipsFor(p);
  const wanted = p.speech.utterances.filter((u) => overlaps(u, clips));
  const fresh = await transcribe(p.videoPath, wanted, voiceTracks(p), join(DATA_DIR, 'work', p.id, 'whisper'), onProgress, signal);
  p.transcript = fresh.sort((a, b) => a.start - b.start);
  return p.transcript;
}

/** Snaps the word timing of the reel's caption lines that predate alignment to the voice audio. */
export async function alignProject(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal) {
  const todo = reelCaptions(p).filter((l) => !l.aligned);
  const aligned = new Map((await alignLines(p.videoPath, todo, voiceTracks(p), join(DATA_DIR, 'work', p.id, 'align'), onProgress, signal)).map((l) => [l.id, l]));
  p.transcript = (p.transcript ?? []).map((l) => aligned.get(l.id) ?? l);
  return aligned.size;
}

/** Rewrites the reel's caption lines with Claude (hand edits and already-cleaned lines are kept). */
export async function cleanupProject(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal) {
  const inReel = new Set(reelCaptions(p).map((l) => l.id));
  const cleaned = await cleanupCaptions((p.transcript ?? []).filter((l) => inReel.has(l.id)), onProgress, signal);
  const byId = new Map(cleaned.map((l) => [l.id, l]));
  p.transcript = (p.transcript ?? []).map((l) => byId.get(l.id) ?? l);
  return p.transcript;
}

/** Replaces a caption's text; the new words keep the old words' timing (see retime). */
export function editCaption(p: Project, id: string, text: string) {
  const line = p.transcript?.find((l) => l.id === id);
  if (!line) return;
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  line.words = retime(line.words, tokens, line);
  line.edited = true;
}

/** ASS subtitles for one clip of the render, or null when captions are off or nothing is said. */
export function clipCaptions(p: Project) {
  const caps = p.settings.captions;
  if (!caps.enabled || !p.transcript?.length) return () => null;
  const font = resolveFont(caps.font);
  const lines = p.transcript.filter((l) => !l.removed);
  return (clip: Clip) => buildAss(lines, clip, p.video, caps, font);
}

export function defaultOutputPath(p: Project) {
  if (clipsMode(p)) return join(dirname(p.videoPath), `${basename(dirname(p.videoPath))}_highlights.mp4`);
  const suffix = p.mode === 'captions' ? '_captions' : p.mode === 'edit' ? '_edited' : '_highlights';
  return join(dirname(p.videoPath), `${basename(p.videoPath, extname(p.videoPath))}${suffix}.mp4`);
}

// --- shorts -----------------------------------------------------------------

/** Rounds with enough of my kills for a short (clip numbers in clips mode). */
export function shortRounds(p: Project): number[] {
  // a clip made straight into a short is one, kills found or not
  if (p.direct) return [1];
  // kill feed not read (any game): every clip can be a short
  if (clipsMode(p) && !readsKillfeed(p)) return (p.sources ?? []).map((_, i) => i + 1);
  if (clipsMode(p)) return sourceShortRounds(p.sources ?? []);
  if (recordingOnly(p) || !p.sync || !hasPlayer(p)) return [];
  return matchShortRounds(p.match, p.settings.steamId);
}

/** A short's round cut to its fights, before the short's own edits. */
export function baseShortClips(p: Project, round: number): Clip[] {
  const clips = p.direct || (clipsMode(p) && !readsKillfeed(p))
    ? wholeClipShort(p, round)
    : clipsMode(p)
    ? (p.sources?.[round - 1] ? sourceShortClips(p.sources[round - 1], round) : [])
    : p.sync
      ? matchShortClips(p.match, p.settings.steamId, p.sync, round, p.video.duration)
      : [];
  // a sentence isn't cut in half here either; pieces it joins up merge
  return p.speech && p.settings.protectSpeech ? protectSpeech(clips, p.speech, { ...p.settings, mergeGap: SHORT_GAP_S }, p.video.duration) : clips;
}

/**
 * A short's footage before its own edits: a short made from a piece of the
 * reel (right-click → Create short) is exactly that piece (in clips mode it may
 * be brought back out to its clip's ends); a round's short, its round.
 */
export function shortBaseClips(p: Project, s: Short): Clip[] {
  if (!s.range) return baseShortClips(p, s.round);
  const [start, end] = s.range;
  // clips mode: the clip files it covers (a piece combined across clips covers more than one)
  const src = clipsMode(p) ? sourceAt(p, start) : null;
  const last = clipsMode(p) ? sourceAt(p, Math.max(start, end - 1e-3)) : null;
  const bounds: [number, number] | undefined = src && last ? [src.offset, last.offset + last.info.duration] : undefined;
  return [{ round: s.round, start, end, momentIds: [], label: 'Piece', ...(bounds ? { bounds } : {}) }];
}

export const shortClipsFor = (p: Project, s: Short): Clip[] => applyEdits(shortBaseClips(p, s), s.edits);

/** a piece short's kills: those in it, and those this close past its end (a kill's feed entry shows just after it) */
const PIECE_KILL_MARGIN_S = 1;

/** My kills for a short's kill feed (and its loop): its round's, or (a piece short) those inside its piece. */
export function shortKillsFor(p: Project, s: Short): FeedKill[] {
  const kills = shortKills(p, s.round);
  if (!s.range) return kills;
  const [start, end] = s.range;
  return kills.filter((k) => k.at >= start - PIECE_KILL_MARGIN_S && k.at <= end + PIECE_KILL_MARGIN_S);
}

/** two pieces this close at both ends are the same piece */
const SAME_PIECE_S = 0.05;

/** The short of a piece of the reel (`range`, in the recording's / timeline's seconds), made on first use; no kill minimum. */
export function createPieceShort(p: Project, round: number, range: [number, number]): Short {
  const [start, end] = range;
  if (!(end - start > 0.1)) throw new Error('That piece is too short for a short');
  const existing = p.shorts?.find((s) => s.range && Math.abs(s.range[0] - start) < SAME_PIECE_S && Math.abs(s.range[1] - end) < SAME_PIECE_S);
  if (existing) return existing;
  const n = 1 + Math.max(0, ...(p.shorts ?? []).map((s) => Number(/^p(\d+)$/.exec(s.id)?.[1] ?? 0)));
  const s: Short = { id: `p${n}`, round, range: [start, end], layout: fitLayout(loadSettings().shortLayout, p.video), edits: { ...NO_EDITS }, outputPath: null };
  p.shorts = [...(p.shorts ?? []), s];
  return s;
}

/** A clip made straight into a short, or one whose kill feed isn't read: all of it, one piece (cut it down in the short's editor). */
function wholeClipShort(p: Project, round: number): Clip[] {
  const src = p.sources?.[round - 1];
  if (!src) return [];
  const range: [number, number] = [src.offset, src.offset + src.info.duration];
  return [{ round, start: range[0], end: range[1], momentIds: [], label: src.name, bounds: range }];
}

/**
 * One clip made straight into a short: a clips project of just that clip, its
 * short made at once (the whole clip, see directShortClips). Reading the clip
 * (analyzeClips) adds its kill feed and what the titles are written from.
 */
export function createDirectShort(path: string, readKillfeed = true): { project: Project; short: Short } {
  const p = createClipsProject([path], readKillfeed);
  p.direct = true;
  p.name = `Short · ${basename(path, extname(path))}`;
  const short = createShort(p, 1);
  saveProject(p);
  return { project: p, short };
}

/** Cut-out kill-feed entries, cached per project. */
export const feedImagesDir = (p: Project) => join(DATA_DIR, 'killfeed', p.id);

/** The game's own kill-feed entry for each kill (sorted by time), or null where it wasn't found. */
export function shortFeedImages(p: Project, kills: FeedKill[], signal?: AbortSignal) {
  const sourceOf = (t: number) => (clipsMode(p) ? sourceAt(p, t) : { path: p.videoPath, info: p.video, offset: 0 });
  return grabFeedEntries(kills, sourceOf, p.settings.killfeed, feedImagesDir(p), signal);
}

/** My kills in a short's round, for its kill feed. */
export function shortKills(p: Project, round: number): FeedKill[] {
  if (clipsMode(p) && !readsKillfeed(p)) return [];
  if (p.direct) return p.sources?.[0] ? sourceShortKills(p.sources[0]) : [];
  if (clipsMode(p)) return p.sources?.[round - 1] ? sourceShortKills(p.sources[round - 1]) : [];
  return p.sync ? matchShortKills(p.match, p.settings.steamId, p.sync, round) : [];
}

export const findShort = (p: Project, id: string) => p.shorts?.find((s) => s.id === id) ?? null;

/** The round's short, made on first use from the last layout used. */
export function createShort(p: Project, round: number): Short {
  // the round's own short (not one made from a piece of it)
  const existing = p.shorts?.find((s) => s.round === round && !s.range);
  if (existing) return existing;
  if (!shortRounds(p).includes(round)) throw new Error(`Round ${round} has fewer than ${SHORT_MIN_KILLS} kills`);
  const s: Short = { id: `r${round}`, round, layout: fitLayout(loadSettings().shortLayout, p.video), edits: { ...NO_EDITS }, outputPath: null };
  p.shorts = [...(p.shorts ?? []), s];
  return s;
}

export function defaultShortPath(p: Project, s: Short, social = false) {
  // a piece's short by its own id (several can come from one round)
  const name = s.range ? s.id : `r${s.round}`;
  return defaultOutputPath(p).replace(/(_highlights|_captions|_edited)?\.mp4$/, `_short_${name}${social ? '_social' : ''}.mp4`);
}

/** Where a short goes: its YouTube export (the recording's own quality), or its 1080p one for Instagram, TikTok and Facebook. */
export const shortOutputPath = (p: Project, s: Short, social = false) => (social ? s.socialOutputPath : s.outputPath) ?? defaultShortPath(p, s, social);

/** A short's frame for social media: 1080 wide (see SOCIAL), the same 9:16 shape. */
export const socialFrame = (frame: { width: number; height: number }) => ({ width: SOCIAL.width, height: Math.round((SOCIAL.width * frame.height) / frame.width / 2) * 2 });

/**
 * Renders a short at 9:16, captions placed for the vertical frame, no cards or
 * bumpers: for YouTube, the source's codec, bitrate and frame rate at the
 * recording's own size; `social`, 1080 wide and made for Instagram, TikTok
 * and Facebook (see SOCIAL). Everything on it is laid out for the size it's made at.
 */
export async function renderShort(p: Project, s: Short, onProgress?: (f: number) => void, signal?: AbortSignal, social = false): Promise<string> {
  const edited = shortClipsFor(p, s);
  if (edited.length === 0) throw new Error('Nothing left in this short');
  // a looping short opens on the reaction after its final kill and ends on that kill (pieces reordered)
  const looped = shortLoopOrder(p, s, edited);
  const clips = forRender(p, looped ?? edited);
  // the opening reaction (from the loop's cut on) shows every kill of the round, held up
  const loopCut = looped?.[0].start ?? null;
  const frame = social ? socialFrame(shortFrame(p.video)) : shortFrame(p.video);
  const caps = { ...p.settings.captions, ...p.settings.shortCaptions };
  const lines = (p.transcript ?? []).filter((l) => !l.removed);
  const font = caps.enabled && lines.length ? resolveFont(caps.font) : '';
  const feed = p.settings.shortKillfeed;
  const kills = feed.enabled ? shortKillsFor(p, s) : [];
  const sortedKills = [...kills].sort((a, b) => a.at - b.at); // the order rows (and images) are in
  const shortLayout = fitLayout(s.layout, p.video);
  // where the gameplay starts: under the camera, or under the top safe band with no camera
  const seam = gameplayTop(frame, shortLayout);
  const feedTop = feedTopPct(feed.positionPct, seam);
  // the game's own entries where they can be found; the others are drawn
  const images = kills.length ? await shortFeedImages(p, kills, signal) : [];
  const feedSide = feedMargin(feed.sidePct);
  const feedScale = fitFeedScale(images, frame, feed.scale, feed.align, feedSide);
  const stay = feedStay(feed.stay);
  const rowStep = feedTextSize(frame, feedScale) * FEED_ROW;
  // the feed runs on the short's own clock: a row is up for `stay` seconds of what's watched, cuts or not
  // (except the looping short's opening reaction: every kill of the round stays up there, see holdKills)
  const onScreen = (c: Clip) => {
    const on = feedOnScreen(sortedKills, clips, Math.max(0, clips.indexOf(c)));
    return holdsFeed(c.start, loopCut) ? { kills: holdKills(sortedKills, c.end, on.clip.start - 1), clip: on.clip, stay: 0 } : { ...on, stay };
  };
  const over = p.settings.shortOverlay;
  const badge = over.enabled && over.path && existsSync(over.path) ? imageSize(over.path) : null;
  const titleFont = titlePreset(p.settings.shortTitle.preset).font;
  // where the title goes: kept above the gameplay, that's where this short's gameplay starts
  // the subtitle: kept under the title, that's where the title ends (and a title kept above the gameplay leaves it room)
  const subFont = titlePreset(p.settings.shortSubtitle.preset).font;
  const room = subtitleRoom(s.subtitle ?? '', p.settings.shortSubtitle, frame, fontMetrics(subFont));
  const titleStyle = placeTitle(s.title ?? '', p.settings.shortTitle, frame, fontMetrics(titleFont), seam, room);
  const titleBottom = titleExtent(s.title ?? '', titleStyle, frame, fontMetrics(titleFont))?.bottom ?? null;
  const subtitleStyle = placeSubtitle(s.subtitle ?? '', p.settings.shortSubtitle, frame, fontMetrics(subFont), titleBottom);
  const outPath = shortOutputPath(p, s, social);
  await renderReel(
    {
      videoPath: p.videoPath, info: p.video, clips, cards: new Map(), outPath,
      // its own folder: rendering clears it, and the reel (or the short's other export) may be rendering at the same time
      workDir: join(DATA_DIR, 'work', `${p.id}-short-${s.id}${social ? '-social' : ''}`),
      social,
      // the kill feed under the captions, should they meet
      captions: (c) => [
        kills.length ? killfeedAss(onScreen(c).kills, onScreen(c).clip, frame, feedTop, (i) => !images[i], feedScale, feed.align, feedSide, onScreen(c).stay) : null,
        font ? buildAss(lines, c, frame, caps, font) : null,
        // the title and its subtitle over everything
        s.title?.trim() ? titleAss(s.title, titleStyle, c.end - c.start, frame, resolveFont(titleFont), fontMetrics(titleFont)) : null,
        s.subtitle?.trim() ? titleAss(s.subtitle, subtitleStyle, c.end - c.start, frame, resolveFont(subFont), fontMetrics(subFont)) : null,
      ],
      sourceOf: clipsMode(p) ? (c) => sourceAt(p, c.start) : undefined,
      frame: {
        ...frame,
        // an older short (no bottom band yet) gets it, its gameplay box reshaped to fit
        graph: (src) => shortGraph(shortLayout, src, frame),
        overlays: (piece) => {
          const { kills: shown, clip: c, stay } = onScreen(piece);
          return [
          ...images.flatMap((img, i) => {
            const at = shown[i].at;
            const gone = feedGoneAt(shown[i], stay);
            if (!img || at >= c.end || gone <= c.start) return [];
            // gone (faded out) inside this piece; the rows above it going move it up
            const until = gone < c.end ? { until: gone - c.start, fadeOut: FEED_FADE_S } : {};
            const above = shown.slice(0, i).map((k) => feedGoneAt(k, stay) - c.start).filter((t) => t < c.end - c.start);
            const up = above.length ? { up: { at: above, by: rowStep, over: FEED_SHIFT_S } } : {};
            return [{ file: img.file, from: at - c.start, slide: slideFrom(feed.align), ...until, ...up, ...feedImageRect(img, i, frame, feedTop, feedScale, feed.align, feedSide) }];
          }),
          // the badge / logo, up the whole time, over the kill feed
          ...(badge ? [{ file: over.path, from: 0, opacity: over.opacity, ...overlayRect(over, badge, frame) }] : []),
          ];
        },
      },
    },
    onProgress,
    signal,
  );
  return outPath;
}

/** The short's pieces in loop order (see loopOrder), or null when it doesn't loop (off, or no kill left to cut after). */
export function shortLoopOrder(p: Project, s: Short, clips = shortClipsFor(p, s)): Clip[] | null {
  const l = p.settings.shortLoop;
  return l.enabled ? loopOrder(clips, shortKillsFor(p, s), l.after) : null;
}

/** Where an opening-only test render goes (next to the highlight video). */
export const openingPath = (p: Project) => (p.outputPath ?? defaultOutputPath(p)).replace(/\.mp4$/, '_coming-up.mp4');

/** When the long-form video's webcam zooms (recording seconds): none while it's off or the webcam isn't marked. */
export function camZoomSpans(p: Project): [number, number][] {
  const z = p.settings.camZoom;
  if (!z.enabled || !z.camera) return [];
  const speech = zoomSpeechOf(p);
  // a mic track chosen but its speech not found yet: no zoom, rather than zooming on teammates
  if (!speech) return [];
  const mic = z.micTrack !== null && z.micTrack !== undefined;
  // the transcript covers every voice track: only lines spoken on the mic count
  return zoomSpans(speech, p.transcript, z, p.settings.sentenceGap, mic ? speech.utterances : undefined);
}

/** The webcam zoom as each piece's look (null for a piece where nobody speaks a full sentence). */
export function camZoomFor(p: Project): (c: Clip) => ClipLook | null {
  const z = p.settings.camZoom;
  // only the zooms left on (the Edit timeline and the Export list turn them off)
  const spans = pickedZooms(camZoomSpans(p), zoomPicks(p));
  if (!z.camera || spans.length === 0) return () => null;
  const rect = z.camera;
  return (c) => {
    const filter = camZoomFilter(rect, p.video.width, p.video.height, z.scale, spansInClip(spans, c, z.transitionS), z.transitionS);
    return filter ? { before: [filter], after: [], impact: null } : null;
  };
}

/**
 * The ticked zooms. Projects from before zooms started unticked saved the ones
 * turned off instead: everything else detected counts as ticked.
 */
export function zoomPicks(p: Project): [number, number][] {
  if (p.camZoomOn) return p.camZoomOn;
  if (p.camZoomOff) return camZoomSpans(p).filter((s) => !isZoomOffLegacy(s, p.camZoomOff));
  return [];
}

/** One detected zoom: on or off, and where it plays in the exported video. */
export interface CamZoomItem {
  /** recording seconds */
  span: [number, number];
  on: boolean;
  /** seconds into the exported video it starts growing; null: it isn't in the video (cut out) */
  at: number | null;
  /** how long it shows in the video */
  dur: number;
  round: number | null;
}

/**
 * Every detected zoom with its time in the exported video, laid out the way
 * renderProject lays the video out (cold open, intro, round cards, pieces).
 */
export function camZoomList(p: Project): CamZoomItem[] {
  const spans = camZoomSpans(p);
  if (spans.length === 0) return [];
  const picks = zoomPicks(p);
  const z = p.settings.camZoom;
  const clips = forRender(p, clipsFor(p));
  const b = p.settings.branding;
  let t = teaserCuts(projectTeaser(p, false)).reduce((s, c) => s + (c.end - c.start) / (c.speed ?? 1), 0);
  if (p.mode !== 'captions' && b.name.trim() && b.intro) t += bumperSeconds('intro');
  const cards = p.settings.titleCards && !recordingOnly(p);
  const seen = new Set<number>();
  const found = new Map<number, { at: number; dur: number; round: number }>();
  let prevDur = 0;
  for (const c of clips) {
    if (cards && !seen.has(c.round)) {
      seen.add(c.round);
      t += CARD_SECONDS;
      prevDur = CARD_SECONDS;
    }
    const dur = (c.end - c.start) / (c.speed ?? 1);
    const at = t - (c.blend ? Math.min(c.blend, prevDur / 2, dur / 2) : 0);
    spans.forEach((s, i) => {
      for (const [a, e] of spansInClip([s], c, z.transitionS)) {
        const from = Math.max(0, a);
        const to = Math.min(dur, e + z.transitionS);
        if (to <= from) continue;
        const prev = found.get(i);
        if (prev) prev.dur += to - from;
        else found.set(i, { at: at + from, dur: to - from, round: c.round });
      }
    });
    t = at + dur;
    prevDur = dur;
  }
  return spans.map((span, i) => {
    const f = found.get(i);
    return { span, on: isPicked(span, picks), at: f?.at ?? null, dur: f?.dur ?? 0, round: f?.round ?? null };
  });
}

/** The long-form video's bitrate: YouTube's recommendation for the recording's size and frame rate; null = the recording's own. */
export function longFormBitrate(p: Project): number | null {
  return p.settings.exportBitrate === 'source' ? null : youtubeBitrate(p.video.width, p.video.height, p.video.fps);
}

/**
 * Renders the highlight video: the cold open, the intro, the clips (round
 * cards between them), the outro. `onlyOpening`: just the cold open and the
 * intro after it, to try its look out quickly (made even while it's off).
 */
export async function renderProject(p: Project, onProgress?: (f: number) => void, signal?: AbortSignal, onlyOpening = false): Promise<string> {
  if (!p.sync && !recordingOnly(p) && !clipsMode(p)) throw new Error('Sync the recording first');
  const clips = onlyOpening ? [] : forRender(p, clipsFor(p));
  if (clips.length === 0 && !onlyOpening) throw new Error('No clips enabled');
  const cards = new Map<number, { title: string; subtitle: string }>();
  if (p.settings.titleCards && !recordingOnly(p)) {
    // clips mode, reordered: a clip without a score on screen is numbered by where it plays
    const played = [...new Set(clips.map((c) => c.round))];
    const shownAs = (round: number) => (p.clipOrder ? played.indexOf(round) + 1 : undefined);
    for (const c of clips) {
      cards.set(c.round, clipsMode(p) ? clipCardText(p.sources![c.round - 1], c.round - 1, p.moments, shownAs(c.round)) : roundCardText(p.match, c.round, p.moments));
    }
  }
  // the cold open: the best shots, cut hard, under "COMING UP" (a demo match only: it knows every kill)
  const cuts = teaserCuts(projectTeaser(p, onlyOpening));
  if (onlyOpening && cuts.length === 0) throw new Error('Not enough kills in the video’s rounds for an opening');
  const teaser: Clip[] = cuts.map((c, i) => ({
    round: c.round, start: c.start, end: c.end, momentIds: [], label: c.tag || 'Shot', speed: c.speed,
    teaser: { tag: c.tag, first: c.first, kicker: c.kicker, pop: c.pop, flashIn: c.flashIn, flashOut: c.flashOut },
    // a speed ramp's two halves are the same footage running on: no sound fade where they meet
    ...(cuts[i + 1] && Math.abs(cuts[i + 1].start - c.end) < 1e-6 ? { seamless: 'end' as const } : {}),
    ...(cuts[i - 1] && Math.abs(cuts[i - 1].end - c.start) < 1e-6 ? { seamless: 'start' as const } : {}),
  }));
  // the whoosh as each moment starts, when it's on
  const impact = cuts.length && p.settings.teaser.whoosh ? await whooshFile(signal) : null;
  const titleFont = resolveFont(TITLE_FONT);
  const teaserTitle = (text: string, style: typeof TEASER_TAG, dur: number) => titleAss(text, style, dur, p.video, titleFont, fontMetrics(TITLE_FONT));
  const reelCaptionsOf = clipCaptions(p);
  const camZoomLook = camZoomFor(p);
  const outPath = onlyOpening ? openingPath(p) : (p.outputPath ?? defaultOutputPath(p));
  const b = p.settings.branding;
  // a captions test is only for checking captions; everything else gets the channel's intro / outro
  const branded = p.mode !== 'captions' && !!b.name.trim();
  const bitRate = longFormBitrate(p);
  const target = reelTarget(p.video, encodeArgs(p.video, bitRate));
  const bookend = (kind: BumperKind): Bookend => ({ dur: bumperSeconds(kind), file: (signal) => bumperFile(kind, b, target, BUMPER_CACHE, signal) });
  await renderReel(
    {
      videoPath: p.videoPath, info: p.video, clips, cards, outPath, bitRate,
      // its own folder: the full render may run at the same time
      workDir: join(DATA_DIR, 'work', onlyOpening ? `${p.id}-opening` : p.id),
      teaser,
      // the open's text over the time it plays (a slowed cut plays longer)
      captions: (c) => (c.teaser ? teaserText(c.teaser, p.settings.teaser.label, (c.end - c.start) / (c.speed ?? 1), teaserTitle, p.video) : reelCaptionsOf(c)),
      // the cold open's grade; elsewhere, the webcam zooming while a sentence is spoken
      look: (c, dur) => (c.teaser ? teaserLook(c.teaser, dur, impact) : camZoomLook(c)),
      sourceOf: clipsMode(p) ? (c) => sourceAt(p, c.start) : undefined,
      intro: branded && b.intro ? bookend('intro') : undefined,
      outro: branded && b.outro && !onlyOpening ? bookend('outro') : undefined,
    },
    onProgress,
    signal,
  );
  if (!onlyOpening) p.outputPath = outPath;
  return outPath;
}

/** The cold open's whoosh (see WHOOSH_SOURCE), made once and kept. */
async function whooshFile(signal?: AbortSignal): Promise<string> {
  const file = join(DATA_DIR, 'cache', 'whoosh.wav');
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', WHOOSH_SOURCE, '-c:a', 'pcm_s16le', file], undefined, signal);
  }
  return file;
}

/** The highlight video's cold open: a demo match's best shots from rounds in the video (none when it's off, unless `evenOff`: to show what it would be). */
export function projectTeaser(p: Project, evenOff = false): TeaserMoment[] {
  if ((!p.settings.teaser.enabled && !evenOff) || clipsMode(p) || recordingOnly(p)) return [];
  return planTeaser(p.match, p.settings.steamId, p.sync, new Set(clipsFor(p).map((c) => c.round)), p.video.duration, p.settings.teaser.seconds);
}

/** Titles can be written for a match with a demo and the player picked (not clips or a bare recording). */
export const titlesPossible = (p: Project) => !clipsMode(p) && !recordingOnly(p) && !!p.settings.steamId && p.match.rounds.length > 0;

/** The match as a story for Claude: the demo's facts, what I said, and which rounds are in the video. */
export function projectStory(p: Project): MatchStory {
  return buildStory({
    match: p.match,
    me: p.settings.steamId,
    channel: loadSettings().branding.name,
    sync: p.sync,
    moments: p.moments,
    intros: p.intros,
    transcript: p.transcript,
    featured: new Set(clipsFor(p).map((c) => c.round)),
  });
}

/** Claude's YouTube titles for the highlight video, from the match story and the creator's profile. */
export async function writeTitles(p: Project, direction: string, signal?: AbortSignal) {
  if (!titlesPossible(p)) throw new Error('Titles need a match with a demo and your player picked');
  const set = await generateTitles(projectStory(p), loadSettings().creatorProfile, direction, signal);
  return { arc: set.arc, ideas: set.ideas, best: set.best, generatedAt: new Date().toISOString(), direction: direction.trim() };
}

/** A short's round as a story for Claude: from the match (demo), or from the clip's kill feed and HUD (clips). */
export function projectShortStory(p: Project, s: Short): ShortStory {
  if (clipsMode(p)) {
    const src = p.sources?.[s.round - 1];
    if (!src) throw new Error(`Clip ${s.round} not found`);
    const round = src.analysis ? lastRoundKills(src.analysis) : null;
    // the score on the HUD during the round (before it ends)
    const hud = src.analysis?.hud.find((h) => round && h.t >= round.start && h.left !== null && h.right !== null);
    return shortStoryFromClip({
      name: p.settings.playerName,
      channel: loadSettings().branding.name,
      round: s.round,
      kills: sourceShortKills(src),
      died: !!round?.death,
      scoreOnScreen: hud ? `${hud.left}-${hud.right}` : null,
    });
  }
  if (!titlesPossible(p)) throw new Error('Titles need a match with a demo and your player picked');
  return shortStoryFromMatch(projectStory(p), s.round);
}

/** Claude's YouTube Shorts titles and thumbnail text for a short. */
export async function writeShortTitles(p: Project, s: Short, direction: string, signal?: AbortSignal) {
  const set = await generateShortTitles(projectShortStory(p, s), loadSettings().creatorProfile, direction, signal);
  return { arc: set.arc, ideas: set.ideas, best: set.best, generatedAt: new Date().toISOString(), direction: direction.trim() };
}
