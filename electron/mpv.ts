import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  buildMpvHudChatCommand,
  buildMpvHudReactionCommand,
  buildMpvHudStateCommand,
  buildMpvHudToastCommand,
  parseMpvHudClientMessage,
  type MpvHudChat,
  type MpvHudReaction,
  type MpvHudToast,
  type MpvHudVoiceState,
} from '../shared/mpv-hud';
import type { MpvTrack, PlayerState } from '../shared/types';
import type { MpvHealthSnapshot, TelemetryLogger } from './telemetry';

interface MpvIpcMessage {
  event?: string;
  reason?: string;
  id?: number;
  name?: string;
  data?: unknown;
  args?: unknown;
  request_id?: number;
  error?: string;
}

interface RawMpvTrack {
  id: number;
  type: 'video' | 'audio' | 'sub';
  title?: string;
  lang?: string;
  codec?: string;
  selected?: boolean;
  external?: boolean;
  forced?: boolean;
  'external-filename'?: string;
}

export interface MpvSubtitleLabels {
  /** Track title shown in mpv and the SyncPlayBar (e.g. "English · External"). */
  title?: string;
  /** Track language tag (e.g. "eng"). */
  lang?: string;
}

/**
 * Resolve, existence-check and de-duplicate external subtitle paths for `--sub-file=`.
 * Case-insensitive on Windows/macOS, whose default filesystems are case-insensitive.
 */
export function dedupeExternalSubtitlePaths(
  paths: string[],
  exists: (p: string) => boolean = fs.existsSync,
  caseInsensitive = process.platform === 'win32' || process.platform === 'darwin',
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    const key = caseInsensitive ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !exists(resolved)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/**
 * Why an mpv process exited:
 * - `internal`: Watch Together asked mpv to stop (item switch, source switch, Stop command, app quit).
 * - `eof`: playback reached the end of the file (`--keep-open=no` auto-close).
 * - `user-quit`: the user closed mpv directly (`q` / `Q` / window close button) — clean exit code 0.
 * - `error`: mpv failed to load/play media, crashed, or was killed by a signal.
 */
export type MpvExitReason = 'internal' | 'eof' | 'user-quit' | 'error';

export interface MpvExitInfo {
  itemId: string | null;
  positionSec: number;
  durationSec: number;
  ended: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  reason: MpvExitReason;
}

export function classifyMpvExit(input: {
  intentional: boolean;
  ended: boolean;
  code: number | null;
  signal: NodeJS.Signals | string | null;
}): MpvExitReason {
  if (input.intentional) return 'internal';
  if (input.ended) return 'eof';
  // mpv exits with 0 for `quit` (q), `quit-watch-later` (Q) and closing the window.
  // Codes 1–3 mean init/playback failures and 4 means it was interrupted by a signal.
  if (input.code === 0 && !input.signal) return 'user-quit';
  return 'error';
}

export interface MpvOpenOptions {
  itemId: string;
  title: string;
  source: string; // local file path or stream URL
  sourceMode: 'local' | 'stream';
  startSec?: number;
  startPaused?: boolean;
  externalSubtitles?: string[];
}

/**
 * Locate a MoltenVK Vulkan ICD JSON on macOS (preferring the one bundled inside
 * `mpv.app/Contents/Resources/vulkan/`, then Homebrew / local installs).
 * Without a Vulkan ICD, stolendata's macOS mpv falls back to Apple's deprecated
 * OpenGL emulation layer (`AppleMetalOpenGLRenderer`), causing severe UI/OSC lag.
 */
export function locateMacVulkanIcd(
  resourcesPath?: string,
  mpvBin?: string | null,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  const candidates: string[] = [];
  if (mpvBin) {
    // <...>/mpv.app/Contents/MacOS/mpv -> <...>/mpv.app/Contents/Resources/vulkan/MoltenVK_icd.json
    candidates.push(path.resolve(path.dirname(mpvBin), '..', 'Resources', 'vulkan', 'MoltenVK_icd.json'));
  }
  if (resourcesPath) {
    candidates.push(
      path.join(resourcesPath, 'mpv', 'mpv.app', 'Contents', 'Resources', 'vulkan', 'MoltenVK_icd.json'),
    );
  }
  candidates.push(
    '/opt/homebrew/etc/vulkan/icd.d/MoltenVK_icd.json',
    '/usr/local/etc/vulkan/icd.d/MoltenVK_icd.json',
  );
  for (const c of candidates) {
    if (c && exists(c)) return path.resolve(c);
  }
  return null;
}

/**
 * Build mpv CLI arguments for `MpvController.open()`.
 * Exported for unit tests so stream cache tuning, macOS GPU backend, and HUD options stay verified.
 */
export function buildMpvOpenArgs(
  opts: MpvOpenOptions,
  extra: {
    ipcPath: string;
    headless?: boolean;
    hudScript?: string | null;
    platform?: NodeJS.Platform;
    macVulkanIcd?: string | null;
    exists?: (p: string) => boolean;
  },
): { args: string[]; externalSubs: string[] } {
  const platform = extra.platform ?? process.platform;
  const args: string[] = [
    `--input-ipc-server=${extra.ipcPath}`,
    '--idle=no',
    '--keep-open=no',
    '--osc=yes',
    '--osd-level=1',
    // Watch Together passes every subtitle explicitly; mpv's own `<stem>.*.srt` sidecar
    // auto-loading would duplicate the downloaded/linked subtitles.
    '--sub-auto=no',
    `--title=Watch Together — ${opts.title}`,
  ];

  if (extra.headless) {
    args.push('--vo=null', '--ao=null', '--force-window=no', '--no-terminal');
  } else {
    args.push('--force-window=yes', '--hwdec=auto-safe');
    if (platform === 'darwin') {
      args.push('--macos-title-bar-appearance=darkAqua');
      if (extra.macVulkanIcd) {
        // Use Metal via Vulkan/MoltenVK + libplacebo instead of deprecated OpenGL emulation.
        args.push('--vo=gpu-next,gpu', '--gpu-api=vulkan');
      }
    }
    // Sleek, unobtrusive OSC matching Watch Together's OLED + mint theme
    args.push(
      '--script-opts-append=osc-layout=bottombar,osc-seekbarstyle=bar,osc-seekbarhandlesize=0.55,osc-deadzonesize=0.8,osc-hidetimeout=1500,osc-vidscale=no,osc-boxalpha=110,osc-background_color=#0E0E0E,osc-timecode_color=#3DDC97,osc-timetotal=yes',
    );
  }

  if (opts.sourceMode === 'stream') {
    // Tune mpv's HTTP demuxer cache for WAN/Tailscale streaming:
    // - Wait for 3s of buffer before exiting paused-for-cache (default 1s resumes at 0.4–0.9s
    //   and immediately re-stalls on tiny jitter or sync adjustments).
    // - Cap forward readahead to 120s / 64MiB (default 1000h / 150MiB blasts 18+ minutes at
    //   wire speed after any seek, saturating Tailscale and spiking WS RTT to ~200ms).
    // - Keep 32MiB backward cache so small backward SyncPlay seeks stay in RAM without an
    //   HTTP range reset.
    args.push(
      '--cache=yes',
      '--cache-pause-wait=3',
      '--cache-secs=120',
      '--demuxer-max-bytes=64MiB',
      '--demuxer-max-back-bytes=32MiB',
    );
  }

  if (opts.startSec && opts.startSec > 0.5) {
    args.push(`--start=${opts.startSec.toFixed(2)}`);
  }
  if (opts.startPaused) {
    args.push('--pause');
  }
  const externalSubs = dedupeExternalSubtitlePaths(opts.externalSubtitles || [], extra.exists);
  for (const sub of externalSubs) {
    args.push(`--sub-file=${sub}`);
  }
  if (extra.hudScript) {
    args.push(`--script=${extra.hudScript}`);
    if (opts.sourceMode === 'stream') {
      // Tell watch-together-hud.lua AND mpv's OSC subtitle button to route subtitle cycling
      // through Watch Together so embedded text tracks load externally without flushing cache.
      args.push('--script-opts-append=wt-stream=1');
      if (!extra.headless) {
        args.push(
          '--script-opts-append=osc-sub_track_mbtn_left_command=script-message wt-hud-action sub-cycle next',
          '--script-opts-append=osc-sub_track_mbtn_mid_command=script-message wt-hud-action sub-cycle prev',
        );
      }
    }
  }
  args.push(opts.source);
  return { args, externalSubs };
}

export function locateMpvBinary(resourcesPath?: string): string | null {
  const candidates: string[] = [];

  if (process.env.WT_MPV_PATH) {
    candidates.push(process.env.WT_MPV_PATH);
  }

  if (resourcesPath) {
    if (process.platform === 'win32') {
      candidates.push(path.join(resourcesPath, 'mpv', 'mpv.exe'));
    } else if (process.platform === 'darwin') {
      candidates.push(
        path.join(resourcesPath, 'mpv', 'mpv.app', 'Contents', 'MacOS', 'mpv'),
        path.join(resourcesPath, 'mpv', 'mpv'),
      );
    } else {
      candidates.push(path.join(resourcesPath, 'mpv', 'mpv'));
    }
  }

  // Dev tree local resources fallback
  const localDevBin =
    process.platform === 'win32'
      ? path.join(process.cwd(), 'resources', 'mpv', 'mpv.exe')
      : path.join(process.cwd(), 'resources', 'mpv', 'mpv');
  candidates.push(localDevBin);

  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/mpv', '/usr/local/bin/mpv');
  } else if (process.platform === 'linux') {
    candidates.push('/home/ayushlive/tools/mpv/mpv', '/usr/bin/mpv', '/usr/local/bin/mpv');
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return c;
    }
  }

  // Fallback to PATH lookup
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['mpv'], { encoding: 'utf-8', timeout: 3000 }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // not in PATH
  }

  return null;
}

export function locateHudScript(
  resourcesPath?: string,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  const candidates: string[] = [];

  if (process.env.WT_MPV_HUD_SCRIPT) {
    candidates.push(process.env.WT_MPV_HUD_SCRIPT);
  }
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'mpv-scripts', 'watch-together-hud.lua'));
  }
  candidates.push(
    path.join(__dirname, '..', '..', 'resources', 'scripts', 'watch-together-hud.lua'),
    path.join(__dirname, '..', 'resources', 'scripts', 'watch-together-hud.lua'),
    path.join(process.cwd(), 'resources', 'scripts', 'watch-together-hud.lua'),
  );

  for (const c of candidates) {
    if (c && exists(c)) {
      return path.resolve(c);
    }
  }
  return null;
}

export class MpvController extends EventEmitter {
  private proc: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private ipcPath = '';
  private seq = 0;
  private reqId = 1;
  private pendingRequests = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private lineBuffer = '';
  private state: PlayerState;
  private mpvPath: string | null;
  private remoteSuppressUntilMs = 0;
  private expectedRemotePause: boolean | null = null;
  private pauseEchoUntilMs = 0;
  private seekTimer: NodeJS.Timeout | null = null;
  private expectedRemoteSeekSec: number | null = null;
  private pendingLocalSeekUntilMs = 0;
  private fileLoaded = false;
  private ended = false;
  private decoding = false;
  private lastStateEmitMs = 0;
  private telemetry: TelemetryLogger | null = null;
  private openStartMs = 0;
  private cacheBufferingState: number | null = null;
  private demuxerCacheDuration: number | null = null;
  private frameDropCount = 0;
  private voDelayedFrameCount = 0;
  private lastLoggedFrameDropCount = 0;
  private lastLoggedVoDelayedCount = 0;
  private lastFrameDropLogMs = 0;
  private lastCacheBufLogMs = 0;
  private lastCacheLowLogMs = 0;
  private lastStderrLogMs = 0;
  private eofLogged = false;
  /** mpv processes Watch Together itself asked to quit (restart, item/source switch, Stop). */
  private readonly intentionalStopProcs = new WeakSet<ChildProcess>();

  constructor(private readonly resourcesPath?: string) {
    super();
    this.mpvPath = locateMpvBinary(resourcesPath);
    this.state = this.createIdleState();
  }

  setTelemetry(telemetry: TelemetryLogger | null): void {
    this.telemetry = telemetry;
  }

  getHealthSnapshot(): MpvHealthSnapshot | null {
    if (!this.isRunning()) return null;
    return {
      posSec: this.state.positionSec,
      paused: this.state.paused,
      buffering: this.state.buffering,
      sourceMode: this.state.sourceMode,
      demuxerCacheSec: this.demuxerCacheDuration,
      cacheBufferingPct: this.cacheBufferingState,
      frameDropCount: this.frameDropCount,
      voDelayedFrameCount: this.voDelayedFrameCount,
    };
  }

  private createIdleState(): PlayerState {
    return {
      running: false,
      itemId: null,
      itemTitle: null,
      sourceMode: null,
      filePath: null,
      paused: true,
      positionSec: 0,
      durationSec: 0,
      speed: 1.0,
      buffering: false,
      tracks: [],
      activeAudioId: null,
      activeSubId: null,
      volume: 100,
      mpvAvailable: Boolean(this.mpvPath),
      mpvPath: this.mpvPath,
    };
  }

  refreshBinary(): { available: boolean; path: string | null } {
    this.mpvPath = locateMpvBinary(this.resourcesPath);
    this.state.mpvAvailable = Boolean(this.mpvPath);
    this.state.mpvPath = this.mpvPath;
    return { available: this.state.mpvAvailable, path: this.mpvPath };
  }

  getState(): PlayerState {
    return { ...this.state, tracks: [...this.state.tracks] };
  }

  isRunning(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.state.running);
  }

  hasPendingLocalSeek(): boolean {
    return Date.now() < this.pendingLocalSeekUntilMs;
  }

  async open(opts: MpvOpenOptions): Promise<void> {
    await this.stop();

    const bin = this.refreshBinary().path;
    if (!bin) {
      throw new Error(
        process.platform === 'darwin'
          ? 'mpv is not installed. Run "brew install mpv" or reinstall Watch Together.'
          : 'mpv player binary was not found.',
      );
    }

    this.seq++;
    this.ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\watch-together-mpv-${process.pid}-${this.seq}`
        : path.join(os.tmpdir(), `wt-mpv-${process.pid}-${this.seq}.sock`);

    if (process.platform !== 'win32') {
      try {
        fs.rmSync(this.ipcPath, { force: true });
      } catch {
        // ignore
      }
    }

    const headless = process.env.WT_MPV_HEADLESS === '1';
    const hudScript = locateHudScript(this.resourcesPath);
    const macVulkanIcd =
      process.platform === 'darwin' && !headless
        ? locateMacVulkanIcd(this.resourcesPath, bin)
        : null;
    const { args, externalSubs } = buildMpvOpenArgs(opts, {
      ipcPath: this.ipcPath,
      headless,
      hudScript,
      platform: process.platform,
      macVulkanIcd,
    });

    this.fileLoaded = false;
    this.ended = false;
    this.decoding = true;
    this.lineBuffer = '';
    this.openStartMs = performance.now();
    this.cacheBufferingState = null;
    this.demuxerCacheDuration = null;
    this.frameDropCount = 0;
    this.voDelayedFrameCount = 0;
    this.lastLoggedFrameDropCount = 0;
    this.lastLoggedVoDelayedCount = 0;
    this.lastFrameDropLogMs = 0;
    this.lastCacheBufLogMs = 0;
    this.lastCacheLowLogMs = 0;
    this.lastStderrLogMs = 0;
    this.eofLogged = false;
    this.remoteSuppressUntilMs = Date.now() + 2000;
    this.pauseEchoUntilMs = this.remoteSuppressUntilMs;
    this.expectedRemotePause = Boolean(opts.startPaused);
    this.expectedRemoteSeekSec = opts.startSec ?? 0;
    this.pendingLocalSeekUntilMs = 0;

    this.state = {
      ...this.createIdleState(),
      running: true,
      itemId: opts.itemId,
      itemTitle: opts.title,
      sourceMode: opts.sourceMode,
      filePath: opts.source,
      paused: Boolean(opts.startPaused),
      positionSec: opts.startSec ?? 0,
      buffering: true,
    };
    this.emitState(true);

    this.telemetry?.log('mpv', 'mpv.spawn', {
      itemId: opts.itemId,
      title: opts.title,
      sourceMode: opts.sourceMode,
      startSec: Math.round((opts.startSec ?? 0) * 10) / 10,
      startPaused: Boolean(opts.startPaused),
      subCount: externalSubs.length,
      hasHud: Boolean(hudScript),
    });

    const spawnEnv = macVulkanIcd
      ? {
          ...process.env,
          VK_DRIVER_FILES: macVulkanIcd,
          VK_ICD_FILENAMES: macVulkanIcd,
        }
      : process.env;

    const proc = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: headless,
      env: spawnEnv,
    });
    this.proc = proc;

    let stderrTail = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      stderrTail = (stderrTail + text).slice(-800);
      const now = Date.now();
      if (
        this.telemetry &&
        now - this.lastStderrLogMs >= 2000 &&
        /(error|warn|fail|cache|drop|timeout|reset|eof|broken|demux|ffmpeg|audio|vo)/i.test(text)
      ) {
        const cleaned = text.replace(/\s+/g, ' ').trim();
        if (cleaned) {
          this.lastStderrLogMs = now;
          this.telemetry.log('mpv', 'mpv.stderr', {
            itemId: this.state.itemId,
            text: cleaned.slice(0, 240),
          });
        }
      }
    });

    proc.on('error', (err: Error) => {
      this.telemetry?.log('mpv', 'mpv.error', {
        itemId: this.state.itemId,
        stage: 'spawn',
        error: err.message,
      });
    });

    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return;
      const { durationSec } = this.state;
      const ended = this.ended;
      const wasItemId = this.state.itemId;
      const lastPos = this.state.positionSec;
      const frameDrops = this.frameDropCount;
      const voDelayed = this.voDelayedFrameCount;
      const reason = classifyMpvExit({
        intentional: this.intentionalStopProcs.has(proc),
        ended,
        code,
        signal,
      });
      this.cleanupIpc();
      this.proc = null;
      this.pendingLocalSeekUntilMs = 0;
      this.state = this.createIdleState();
      this.emitState(true);
      this.telemetry?.log('mpv', 'mpv.exit', {
        reason,
        itemId: wasItemId,
        posSec: Math.round(lastPos * 10) / 10,
        durationSec: Math.round(durationSec * 10) / 10,
        ended,
        code,
        signal,
        frameDrops,
        voDelayed,
        stderr: code && code !== 0 && stderrTail.trim() ? stderrTail.trim().slice(-240) : undefined,
      });
      const info: MpvExitInfo = {
        itemId: wasItemId,
        positionSec: lastPos,
        durationSec,
        ended,
        code,
        signal,
        stderr: stderrTail,
        reason,
      };
      this.emit('exit', info);
    });

    try {
      await this.connectIpc(8000);
      await this.observeProperties();
    } catch (err) {
      this.telemetry?.log('mpv', 'mpv.error', {
        itemId: opts.itemId,
        stage: 'ipc_init',
        error: err instanceof Error ? err.message : String(err),
      });
      if (this.proc === proc) await this.stop();
      throw err;
    }
  }

  async waitUntilReady(timeoutMs = 15_000): Promise<void> {
    if (this.fileLoaded) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off('ready', onReady);
        this.off('exit', onExit);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onExit = () => {
        cleanup();
        reject(new Error('mpv exited before media loaded'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for mpv to load media'));
      }, timeoutMs);
      this.once('exit', onExit);
      this.once('ready', onReady);
    });
  }

  async waitForDecode(timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.decoding || this.state.buffering) {
      if (!this.isRunning() || Date.now() >= deadline) throw new Error('mpv did not finish decoding');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async setPause(paused: boolean, fromRemote = false): Promise<void> {
    if (!this.socket) return;
    if (fromRemote) {
      this.pauseEchoUntilMs = Date.now() + 1200;
      this.expectedRemotePause = paused;
    }
    await this.sendCommand(['set_property', 'pause', paused]);
    this.state.paused = paused;
    this.telemetry?.log('mpv', 'mpv.pause', {
      paused,
      fromRemote,
      posSec: Math.round(this.state.positionSec * 10) / 10,
    });
    this.emitState(true);
  }

  async seek(positionSec: number, fromRemote = false): Promise<void> {
    if (!this.socket) return;
    const clamped = Math.max(0, positionSec);
    const prevSec = this.state.positionSec;
    if (fromRemote) {
      this.remoteSuppressUntilMs = Math.max(this.remoteSuppressUntilMs, Date.now() + 1400);
      this.expectedRemoteSeekSec = clamped;
    }
    this.decoding = true;
    try {
      await this.sendCommand(['seek', clamped, 'absolute', 'exact']);
    } catch (error) {
      this.decoding = false;
      throw error;
    }
    this.state.positionSec = clamped;
    this.telemetry?.log('mpv', 'mpv.seek', {
      targetSec: Math.round(clamped * 10) / 10,
      prevSec: Math.round(prevSec * 10) / 10,
      fromRemote,
    });
    this.emitState(true);
  }

  async setSpeed(speed: number): Promise<void> {
    if (!this.socket) return;
    const clamped = Math.max(0.5, Math.min(2.0, speed));
    if (Math.abs(this.state.speed - clamped) < 0.002) return;
    await this.sendCommand(['set_property', 'speed', clamped]);
    this.state.speed = clamped;
    this.emitState(false);
  }

  async setAudioTrack(trackId: number): Promise<void> {
    if (!this.socket) return;
    await this.sendCommand(['set_property', 'aid', trackId]);
  }

  async setSubTrack(trackId: number | 'no'): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    await this.sendCommand(['set_property', 'sid', trackId]);
  }

  async addSubtitle(filePath: string, select = true, labels?: MpvSubtitleLabels): Promise<void> {
    if (!filePath || !this.socket || this.socket.destroyed) return;
    const command: unknown[] = ['sub-add', filePath, select ? 'select' : 'auto'];
    if (labels?.title || labels?.lang) {
      command.push(labels.title || path.basename(filePath));
      if (labels.lang) command.push(labels.lang);
    }
    await this.sendCommand(command);
  }

  /**
   * Re-read a modified external subtitle file. mpv's `sub-reload` drops the custom title,
   * so remove the old track and add the file again with its labels.
   */
  async reloadSubtitle(
    trackId: number,
    filePath: string,
    select = true,
    labels?: MpvSubtitleLabels,
  ): Promise<void> {
    if (!filePath || !this.socket || this.socket.destroyed) return;
    try {
      await this.sendCommand(['sub-remove', trackId]);
    } catch {
      // Track already gone; adding the file again is still correct
    }
    await this.addSubtitle(filePath, select, labels);
  }

  async disableSubtitles(): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    await this.sendCommand(['set_property', 'sid', 'no']);
  }

  async showOsd(text: string, durationMs = 2400): Promise<void> {
    if (!this.socket) return;
    try {
      await this.sendCommand(['show-text', text, durationMs]);
    } catch {
      // ignore OSD failure
    }
  }

  async setVolume(volume: number): Promise<void> {
    if (!this.socket || this.socket.destroyed || !Number.isFinite(volume)) return;
    const clamped = Math.max(0, Math.min(130, Math.round(volume * 10) / 10));
    await this.sendCommand(['set_property', 'volume', clamped]);
    this.state.volume = clamped;
  }

  async sendHudVoiceState(state: MpvHudVoiceState): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    try {
      await this.sendCommand(buildMpvHudStateCommand(state));
    } catch {
      // ignore transient HUD errors
    }
  }

  async sendHudToast(toast: MpvHudToast): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    try {
      await this.sendCommand(buildMpvHudToastCommand(toast));
    } catch {
      // ignore transient HUD errors
    }
  }

  async sendHudReaction(reaction: MpvHudReaction): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    try {
      await this.sendCommand(buildMpvHudReactionCommand(reaction));
    } catch {
      // ignore transient HUD errors
    }
  }

  async sendHudChat(chat: MpvHudChat): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    const cmd = buildMpvHudChatCommand(chat);
    if (!cmd) return;
    try {
      await this.sendCommand(cmd);
    } catch {
      // ignore transient HUD errors
    }
  }

  async stop(): Promise<void> {
    if (this.proc) {
      // Mark before sending `quit` so the exit handler never mistakes this for the user closing mpv.
      this.intentionalStopProcs.add(this.proc);
    }
    if (this.socket) {
      try {
        const pos = await this.sendCommand(['get_property', 'time-pos']).catch(() => null);
        if (typeof pos === 'number' && Number.isFinite(pos)) this.state.positionSec = pos;
        if (this.state.durationSec <= 0) {
          const dur = await this.sendCommand(['get_property', 'duration']).catch(() => null);
          if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) {
            this.state.durationSec = dur;
          }
        }
        await this.sendCommand(['quit']);
      } catch {
        // ignore
      }
    }
    const proc = this.proc;
    this.cleanupIpc();
    if (proc && !proc.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 1200);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    this.proc = null;
    this.pendingLocalSeekUntilMs = 0;
    this.state = this.createIdleState();
    this.emitState(true);
  }

  private async connectIpc(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.proc || this.proc.killed) {
        throw new Error('mpv process exited before IPC socket opened');
      }
      try {
        const sock = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.createConnection(this.ipcPath);
          s.once('connect', () => {
            s.removeAllListeners('error');
            resolve(s);
          });
          s.once('error', (err) => {
            s.destroy();
            reject(err);
          });
        });

        this.socket = sock;
        this.lineBuffer = '';
        sock.setEncoding('utf-8');
        sock.on('data', (chunk: string) => {
          if (this.socket === sock) this.handleIpcData(chunk);
        });
        sock.on('close', () => {
          if (this.socket === sock) this.cleanupIpc();
        });
        sock.on('error', () => {
          // handled by close/exit
        });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    throw new Error('Timed out connecting to mpv JSON IPC');
  }

  private async observeProperties(): Promise<void> {
    const props = [
      'time-pos',
      'pause',
      'duration',
      'track-list',
      'aid',
      'sid',
      'speed',
      'paused-for-cache',
      'seeking',
      'eof-reached',
      'volume',
      'cache-buffering-state',
      'demuxer-cache-duration',
      'frame-drop-count',
      'vo-delayed-frame-count',
    ];
    for (let i = 0; i < props.length; i++) {
      await this.sendCommand(['observe_property', i + 1, props[i]]);
    }
  }

  private sendCommand(command: unknown[]): Promise<unknown> {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('mpv IPC not connected'));
    }
    const id = this.reqId++;
    const payload = JSON.stringify({ command, request_id: id }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`mpv IPC timeout for ${String(command[0])}`));
      }, 5000);
      this.pendingRequests.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.socket!.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  private handleIpcData(chunk: string): void {
    this.lineBuffer += chunk;
    const lines = this.lineBuffer.split('\n');
    this.lineBuffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      let msg: MpvIpcMessage;
      try {
        msg = JSON.parse(line) as MpvIpcMessage;
      } catch {
        continue;
      }

      if (typeof msg.request_id === 'number') {
        const pending = this.pendingRequests.get(msg.request_id);
        if (pending) {
          this.pendingRequests.delete(msg.request_id);
          if (msg.error && msg.error !== 'success') {
            pending.reject(new Error(msg.error));
          } else {
            pending.resolve(msg.data);
          }
        }
        continue;
      }

      if (msg.event === 'end-file') {
        if (msg.reason === 'eof') {
          this.ended = true;
          this.eofLogged = true;
        }
        this.telemetry?.log('mpv', msg.reason === 'eof' ? 'mpv.eof' : 'mpv.end_file', {
          itemId: this.state.itemId,
          reason: msg.reason || 'unknown',
          posSec: Math.round(this.state.positionSec * 10) / 10,
          durationSec: Math.round(this.state.durationSec * 10) / 10,
        });
      } else if (msg.event === 'playback-restart') {
        this.decoding = false;
      } else if (msg.event === 'file-loaded') {
        this.markFileLoaded();
      } else if (msg.event === 'seek') {
        // If this seek wasn't triggered by a recent remote command, immediately guard against
        // SyncPlay's 500ms drift check snapping the player back before our 120ms debounce emits user-seek.
        const seekReceivedMs = Date.now();
        const likelyRemote = seekReceivedMs < this.remoteSuppressUntilMs;
        if (!likelyRemote) {
          this.pendingLocalSeekUntilMs = Math.max(
            this.pendingLocalSeekUntilMs,
            seekReceivedMs + 500,
          );
          this.emit('local-seek-start');
        }
        // A burst of key repeats should produce one room seek at the final time-pos.
        if (this.seekTimer) clearTimeout(this.seekTimer);
        this.seekTimer = setTimeout(() => {
          this.seekTimer = null;
          if (!this.isRunning()) return;
          const nearExpected = this.expectedRemoteSeekSec !== null &&
            Math.abs(this.state.positionSec - this.expectedRemoteSeekSec) < 1.2;
          this.pendingLocalSeekUntilMs = 0;
          this.expectedRemoteSeekSec = null;
          this.remoteSuppressUntilMs = 0;
          if (likelyRemote && (nearExpected || !this.fileLoaded)) return;
          this.telemetry?.log('mpv', 'mpv.seek', {
            targetSec: Math.round(this.state.positionSec * 10) / 10,
            fromRemote: false,
            source: 'mpv_ui',
          });
          this.emit('user-seek', this.state.positionSec);
        }, 120);
      } else if (msg.event === 'property-change') {
        this.handlePropertyChange(msg.name || '', msg.data);
      } else if (msg.event === 'client-message') {
        const action = parseMpvHudClientMessage(msg.args);
        if (action) {
          this.emit('hud-action', action);
        }
      }
    }
  }

  private markFileLoaded(): void {
    if (this.fileLoaded) return;
    this.fileLoaded = true;
    this.decoding = false;
    this.state.buffering = false;
    this.telemetry?.log('mpv', 'mpv.file_loaded', {
      itemId: this.state.itemId,
      sourceMode: this.state.sourceMode,
      durationSec: Math.round(this.state.durationSec * 10) / 10,
      loadMs: this.openStartMs > 0 ? Math.round(performance.now() - this.openStartMs) : undefined,
    });
    this.emit('ready');
    this.emitState(true);
  }

  private handlePropertyChange(name: string, data: unknown): void {
    if (name === 'time-pos' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.positionSec = data;
      this.emitState(false);
    } else if (name === 'eof-reached' && data === true) {
      this.ended = true;
      if (!this.eofLogged) {
        this.eofLogged = true;
        this.telemetry?.log('mpv', 'mpv.eof', {
          itemId: this.state.itemId,
          source: 'eof-reached',
          posSec: Math.round(this.state.positionSec * 10) / 10,
          durationSec: Math.round(this.state.durationSec * 10) / 10,
        });
      }
    } else if (name === 'seeking' && data === false) {
      this.decoding = false;
    } else if (name === 'duration' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.durationSec = data;
      if (data > 0) this.markFileLoaded();
      this.emitState(true);
    } else if (name === 'pause' && typeof data === 'boolean') {
      const prev = this.state.paused;
      this.state.paused = data;
      this.emitState(true);

      if (prev !== data) {
        const now = Date.now();
        if (now < this.pauseEchoUntilMs && this.expectedRemotePause === data) {
          this.expectedRemotePause = null;
        } else if (this.fileLoaded) {
          this.telemetry?.log('mpv', 'mpv.pause', {
            paused: data,
            fromRemote: false,
            source: 'mpv_ui',
            posSec: Math.round(this.state.positionSec * 10) / 10,
          });
          this.emit('user-pause', data);
        }
      }
    } else if (name === 'speed' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.speed = data;
      this.emitState(false);
    } else if (name === 'paused-for-cache' && typeof data === 'boolean') {
      if (this.state.buffering === data) return;
      this.state.buffering = data;
      this.telemetry?.log('mpv', 'mpv.paused_for_cache', {
        buffering: data,
        cacheBufPct: this.cacheBufferingState ?? undefined,
        cacheSec:
          this.demuxerCacheDuration !== null
            ? Math.round(this.demuxerCacheDuration * 10) / 10
            : undefined,
        posSec: Math.round(this.state.positionSec * 10) / 10,
        sourceMode: this.state.sourceMode,
      });
      this.emitState(true);
      this.emit('buffering', data);
    } else if (name === 'cache-buffering-state' && typeof data === 'number' && Number.isFinite(data)) {
      this.cacheBufferingState = Math.round(data);
      const now = Date.now();
      if ((this.state.buffering || data < 100) && now - this.lastCacheBufLogMs >= 1000) {
        this.lastCacheBufLogMs = now;
        this.telemetry?.log('mpv', 'mpv.cache_buffering', {
          pct: this.cacheBufferingState,
          cacheSec:
            this.demuxerCacheDuration !== null
              ? Math.round(this.demuxerCacheDuration * 10) / 10
              : undefined,
          posSec: Math.round(this.state.positionSec * 10) / 10,
        });
      }
    } else if (name === 'demuxer-cache-duration' && typeof data === 'number' && Number.isFinite(data)) {
      this.demuxerCacheDuration = data;
      const now = Date.now();
      if (
        this.fileLoaded &&
        !this.state.paused &&
        this.state.sourceMode === 'stream' &&
        data < 2.0 &&
        now - this.lastCacheLowLogMs >= 5000
      ) {
        this.lastCacheLowLogMs = now;
        this.telemetry?.log('mpv', 'mpv.cache_low', {
          cacheSec: Math.round(data * 100) / 100,
          buffering: this.state.buffering,
          posSec: Math.round(this.state.positionSec * 10) / 10,
        });
      }
    } else if (name === 'frame-drop-count' && typeof data === 'number' && Number.isFinite(data)) {
      this.frameDropCount = Math.max(0, Math.round(data));
      this.maybeLogFrameDrops();
    } else if (
      name === 'vo-delayed-frame-count' &&
      typeof data === 'number' &&
      Number.isFinite(data)
    ) {
      this.voDelayedFrameCount = Math.max(0, Math.round(data));
      this.maybeLogFrameDrops();
    } else if (name === 'track-list' && Array.isArray(data)) {
      this.state.tracks = (data as RawMpvTrack[])
        .filter((t) => t.type === 'video' || t.type === 'audio' || t.type === 'sub')
        .map<MpvTrack>((t) => ({
          id: t.id,
          type: t.type,
          title: t.title,
          lang: t.lang,
          codec: t.codec,
          selected: Boolean(t.selected),
          external: Boolean(t.external),
          forced: Boolean(t.forced),
          externalFilename: typeof t['external-filename'] === 'string' ? t['external-filename'] : undefined,
        }));
      this.emitState(true);
    } else if (name === 'aid') {
      const prev = this.state.activeAudioId;
      this.state.activeAudioId = typeof data === 'number' ? data : null;
      this.emitState(true);
      if (prev !== this.state.activeAudioId) {
        this.emit('audio-track-changed', this.state.activeAudioId);
      }
    } else if (name === 'sid') {
      const prev = this.state.activeSubId;
      this.state.activeSubId = typeof data === 'number' ? data : null;
      this.emitState(true);
      // Fires for SyncPlayBar picks, mpv's `j` key and our own remote switches alike
      if (prev !== this.state.activeSubId) {
        const track =
          this.state.activeSubId !== null
            ? this.state.tracks.find((t) => t.type === 'sub' && t.id === this.state.activeSubId)
            : undefined;
        this.telemetry?.log('mpv', 'mpv.sub_change', {
          sid: this.state.activeSubId,
          prevSid: prev,
          external: track ? Boolean(track.external) : undefined,
          codec: track?.codec,
          lang: track?.lang,
          sourceMode: this.state.sourceMode,
          cacheSec:
            this.demuxerCacheDuration !== null
              ? Math.round(this.demuxerCacheDuration * 10) / 10
              : undefined,
        });
        this.emit('sub-track-changed', this.state.activeSubId);
      }
    } else if (name === 'volume' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.volume = data;
      this.emit('volume-changed', data);
    }
  }

  private maybeLogFrameDrops(): void {
    if (!this.telemetry || !this.fileLoaded) return;
    const now = Date.now();
    if (now - this.lastFrameDropLogMs < 5000) return;
    const dropDelta = this.frameDropCount - this.lastLoggedFrameDropCount;
    const delayedDelta = this.voDelayedFrameCount - this.lastLoggedVoDelayedCount;
    if (dropDelta >= 5 || delayedDelta >= 10) {
      this.lastFrameDropLogMs = now;
      this.lastLoggedFrameDropCount = this.frameDropCount;
      this.lastLoggedVoDelayedCount = this.voDelayedFrameCount;
      this.telemetry.log('mpv', 'mpv.frame_drops', {
        frameDrops: this.frameDropCount,
        dropDelta,
        voDelayed: this.voDelayedFrameCount,
        delayedDelta,
        posSec: Math.round(this.state.positionSec * 10) / 10,
        speed: this.state.speed,
      });
    }
  }

  private cleanupIpc(): void {
    if (this.seekTimer) clearTimeout(this.seekTimer);
    this.seekTimer = null;
    this.pendingLocalSeekUntilMs = 0;
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error('mpv closed'));
    }
    this.pendingRequests.clear();
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (process.platform !== 'win32' && this.ipcPath) {
      try {
        fs.rmSync(this.ipcPath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  private emitState(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastStateEmitMs < 250) return;
    this.lastStateEmitMs = now;
    this.emit('state', this.getState());
  }
}
