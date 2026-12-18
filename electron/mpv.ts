import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  buildMpvHudReactionCommand,
  buildMpvHudStateCommand,
  buildMpvHudToastCommand,
  parseMpvHudClientMessage,
  type MpvHudReaction,
  type MpvHudToast,
  type MpvHudVoiceState,
} from '../shared/mpv-hud';
import type { MpvTrack, PlayerState } from '../shared/types';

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

export interface MpvOpenOptions {
  itemId: string;
  title: string;
  source: string; // local file path or stream URL
  sourceMode: 'local' | 'stream';
  startSec?: number;
  startPaused?: boolean;
  externalSubtitles?: string[];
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
  private expectedRemoteSeekSec: number | null = null;
  private fileLoaded = false;
  private ended = false;
  private decoding = false;
  private readyResolvers: Array<() => void> = [];
  private lastStateEmitMs = 0;

  constructor(private readonly resourcesPath?: string) {
    super();
    this.mpvPath = locateMpvBinary(resourcesPath);
    this.state = this.createIdleState();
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
    const args: string[] = [
      `--input-ipc-server=${this.ipcPath}`,
      '--idle=no',
      '--keep-open=no',
      '--osc=yes',
      '--osd-level=1',
      // Watch Together passes every subtitle explicitly; mpv's own `<stem>.*.srt` sidecar
      // auto-loading would duplicate the downloaded/linked subtitles.
      '--sub-auto=no',
      `--title=Watch Together — ${opts.title}`,
    ];

    if (headless) {
      args.push('--vo=null', '--ao=null', '--force-window=no', '--no-terminal');
    } else {
      args.push('--force-window=yes', '--hwdec=auto-safe');
    }

    if (opts.startSec && opts.startSec > 0.5) {
      args.push(`--start=${opts.startSec.toFixed(2)}`);
    }
    if (opts.startPaused) {
      args.push('--pause');
    }
    for (const sub of dedupeExternalSubtitlePaths(opts.externalSubtitles || [])) {
      args.push(`--sub-file=${sub}`);
    }
    const hudScript = locateHudScript(this.resourcesPath);
    if (hudScript) {
      args.push(`--script=${hudScript}`);
    }
    args.push(opts.source);

    this.fileLoaded = false;
    this.ended = false;
    this.decoding = true;
    this.lineBuffer = '';
    this.readyResolvers = [];
    this.remoteSuppressUntilMs = Date.now() + 2000;
    this.expectedRemotePause = Boolean(opts.startPaused);
    this.expectedRemoteSeekSec = opts.startSec ?? 0;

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

    const proc = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: headless,
    });
    this.proc = proc;

    let stderrTail = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-800);
    });

    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return;
      const { durationSec } = this.state;
      const ended = this.ended;
      const wasItemId = this.state.itemId;
      const lastPos = this.state.positionSec;
      this.cleanupIpc();
      this.proc = null;
      this.state = this.createIdleState();
      this.emitState(true);
      this.emit('exit', { itemId: wasItemId, positionSec: lastPos, durationSec, ended, code, signal, stderr: stderrTail });
    });

    await this.connectIpc(8000);
    await this.observeProperties();
  }

  async waitUntilReady(timeoutMs = 15_000): Promise<void> {
    if (this.fileLoaded) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for mpv to load media'));
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        reject(new Error('mpv exited before media loaded'));
      };
      this.once('exit', onExit);
      this.readyResolvers.push(() => {
        clearTimeout(timer);
        this.off('exit', onExit);
        resolve();
      });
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
      this.remoteSuppressUntilMs = Math.max(this.remoteSuppressUntilMs, Date.now() + 1200);
      this.expectedRemotePause = paused;
    }
    await this.sendCommand(['set_property', 'pause', paused]);
    this.state.paused = paused;
    this.emitState(true);
  }

  async seek(positionSec: number, fromRemote = false): Promise<void> {
    if (!this.socket) return;
    const clamped = Math.max(0, positionSec);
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

  async stop(): Promise<void> {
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
        sock.on('data', (chunk: string) => this.handleIpcData(chunk));
        sock.on('close', () => {
          this.socket = null;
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

      if (msg.event === 'end-file' && msg.reason === 'eof') {
        this.ended = true;
      } else if (msg.event === 'playback-restart') {
        this.decoding = false;
      } else if (msg.event === 'file-loaded') {
        this.markFileLoaded();
      } else if (msg.event === 'seek') {
        // Wait briefly for time-pos update then determine if user-initiated
        setTimeout(() => {
          if (!this.isRunning()) return;
          const now = Date.now();
          const nearExpected =
            this.expectedRemoteSeekSec !== null &&
            Math.abs(this.state.positionSec - this.expectedRemoteSeekSec) < 1.2;
          if (now < this.remoteSuppressUntilMs || nearExpected) {
            this.expectedRemoteSeekSec = null;
            return;
          }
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
    const resolvers = this.readyResolvers.splice(0);
    for (const r of resolvers) r();
    this.emit('ready');
    this.emitState(true);
  }

  private handlePropertyChange(name: string, data: unknown): void {
    if (name === 'time-pos' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.positionSec = data;
      this.emitState(false);
    } else if (name === 'eof-reached' && data === true) {
      this.ended = true;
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
        if (now < this.remoteSuppressUntilMs || this.expectedRemotePause === data) {
          this.expectedRemotePause = null;
        } else if (this.fileLoaded) {
          this.emit('user-pause', data);
        }
      }
    } else if (name === 'speed' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.speed = data;
      this.emitState(false);
    } else if (name === 'paused-for-cache' && typeof data === 'boolean') {
      this.state.buffering = data;
      this.emitState(true);
      this.emit('buffering', data);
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
        this.emit('sub-track-changed', this.state.activeSubId);
      }
    } else if (name === 'volume' && typeof data === 'number' && Number.isFinite(data)) {
      this.state.volume = data;
      this.emit('volume-changed', data);
    }
  }

  private cleanupIpc(): void {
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
