import type { TelemetryCategory } from '../../shared/telemetry';
import {
  buildVoiceRoomsUrl,
  buildVoiceWsUrl,
  getVoiceReactionById,
  getVoiceReactionBySlot,
  PeerIceCandidateQueue,
  resolveVoiceReaction,
  shouldInitiateWebRtcOffer,
  VOICE_ICE_SERVERS,
  type VoiceClientMessage,
  type VoicePeerInfo,
  type VoiceReactionEvent,
  type VoiceReactionId,
  type VoiceReactionPreset,
  type VoiceRoomsResponse,
  type VoiceServerMessage,
} from '../../shared/voice';

export type VoiceConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error';

export interface VoicePeerView extends VoicePeerInfo {
  connectionState: RTCPeerConnectionState | 'new';
}

export interface VoiceClientState {
  status: VoiceConnectionStatus;
  roomId: string | null;
  selfPeerId: string | null;
  muted: boolean;
  speaking: boolean;
  pttActive: boolean;
  peers: VoicePeerView[];
  volume: number; // 0.0 to 2.0 (0% to 200%)
  inputDeviceId: string;
  outputDeviceId: string;
  error: string | null;
}

export interface PartnerAudioSample {
  rms: number;
  speaking: boolean;
}

export interface VoiceJoinOptions {
  transcoderUrl: string;
  token: string;
  roomId: string;
  deviceName: string;
  /** Per-app id shared with the room channel so reactions are delivered once per app. */
  clientId?: string;
}

export interface AudioDeviceList {
  inputs: MediaDeviceInfo[];
  outputs: MediaDeviceInfo[];
}

interface RemotePeerRuntime {
  info: VoicePeerInfo;
  serverSpeaking: boolean;
  localAudioSpeaking: boolean;
  lastSpeechAt: number;
  pc: RTCPeerConnection;
  connectionState: RTCPeerConnectionState | 'new';
  remoteStream: MediaStream | null;
  keeperAudio: HTMLAudioElement | null;
  audioSource: MediaStreamAudioSourceNode | null;
  audioAnalyser: AnalyserNode | null;
}

interface SavedVoicePrefs {
  volume?: number;
  inputDeviceId?: string;
  outputDeviceId?: string;
}

const VOICE_PREFS_STORAGE_KEY = 'wt_voice_prefs_v1';
const SPEAKING_RMS_THRESHOLD = 0.02;
const SPEAKING_HANGOVER_MS = 350;
const SPEAKING_POLL_MS = 80;
const PARTNER_AUDIO_SILENCE_FLOOR = 0.005;
const STATE_SEND_MIN_INTERVAL_MS = 220;
const WS_PING_INTERVAL_MS = 25_000;

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(2, value));
}

function loadVoicePrefs(): { volume: number; inputDeviceId: string; outputDeviceId: string } {
  try {
    const raw = window.localStorage.getItem(VOICE_PREFS_STORAGE_KEY);
    if (!raw) return { volume: 1, inputDeviceId: '', outputDeviceId: '' };
    const parsed = JSON.parse(raw) as SavedVoicePrefs;
    return {
      volume: clampVolume(typeof parsed.volume === 'number' ? parsed.volume : 1),
      inputDeviceId: typeof parsed.inputDeviceId === 'string' ? parsed.inputDeviceId : '',
      outputDeviceId: typeof parsed.outputDeviceId === 'string' ? parsed.outputDeviceId : '',
    };
  } catch {
    return { volume: 1, inputDeviceId: '', outputDeviceId: '' };
  }
}

function saveVoicePrefs(prefs: SavedVoicePrefs): void {
  try {
    window.localStorage.setItem(VOICE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function computeAnalyserRms(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let sumSq = 0;
  for (let i = 0; i < buffer.length; i++) {
    const sample = buffer[i];
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / buffer.length);
}

export async function fetchVoiceRoomPeers(
  transcoderUrl: string,
  token: string,
  roomId: string,
): Promise<VoicePeerInfo[] | null> {
  try {
    const res = await fetch(buildVoiceRoomsUrl(transcoderUrl), {
      headers: {
        'X-Emby-Token': token,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as VoiceRoomsResponse;
    return data.rooms?.[roomId] ?? [];
  } catch {
    return null;
  }
}

function logVoiceTelemetry(
  ev: string,
  data?: Record<string, unknown>,
  cat: TelemetryCategory = 'voice',
): void {
  if (typeof window === 'undefined') return;
  const api = (window as unknown as {
    watchTogether?: {
      telemetry?: { log: (c: TelemetryCategory, e: string, d?: Record<string, unknown>) => void };
    };
  }).watchTogether;
  api?.telemetry?.log(cat, ev, data);
}

export class VoiceChatClient {
  private readonly listeners = new Set<(state: VoiceClientState) => void>();
  private readonly reactionListeners = new Set<(event: VoiceReactionEvent) => void>();
  private readonly partnerAudioListeners = new Set<(sample: PartnerAudioSample) => void>();
  private readonly peers = new Map<string, RemotePeerRuntime>();
  private readonly iceQueue = new PeerIceCandidateQueue();
  private readonly sampleBuffer: Float32Array<ArrayBuffer> = new Float32Array(512);

  private status: VoiceConnectionStatus = 'idle';
  private roomId: string | null = null;
  private selfPeerId: string | null = null;
  private muted = false;
  private speaking = false;
  private pttActive = false;
  private volume: number;
  private inputDeviceId: string;
  private outputDeviceId: string;
  private error: string | null = null;
  private lastPartnerAudioActive = false;

  private ws: WebSocket | null = null;
  private localStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private localSource: MediaStreamAudioSourceNode | null = null;
  private localAnalyser: AnalyserNode | null = null;
  private masterGain: GainNode | null = null;
  private outputLimiter: DynamicsCompressorNode | null = null;
  private outputAudio: HTMLAudioElement | null = null;

  private speakingTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private stateSendTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStateSentAt = 0;
  private lastLocalSpeechAt = 0;
  private generation = 0;

  constructor() {
    const prefs = loadVoicePrefs();
    this.volume = prefs.volume;
    this.inputDeviceId = prefs.inputDeviceId;
    this.outputDeviceId = prefs.outputDeviceId;
  }

  static async listAudioDevices(): Promise<AudioDeviceList> {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return { inputs: [], outputs: [] };
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      inputs: devices.filter((d) => d.kind === 'audioinput'),
      outputs: devices.filter((d) => d.kind === 'audiooutput'),
    };
  }

  subscribe(listener: (state: VoiceClientState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeReactions(listener: (event: VoiceReactionEvent) => void): () => void {
    this.reactionListeners.add(listener);
    return () => {
      this.reactionListeners.delete(listener);
    };
  }

  subscribePartnerAudio(listener: (sample: PartnerAudioSample) => void): () => void {
    this.partnerAudioListeners.add(listener);
    return () => {
      this.partnerAudioListeners.delete(listener);
    };
  }

  getState(): VoiceClientState {
    const peers: VoicePeerView[] = Array.from(this.peers.values()).map((entry) => ({
      ...entry.info,
      speaking: !entry.info.muted && (entry.serverSpeaking || entry.localAudioSpeaking),
      connectionState: entry.connectionState,
    }));

    return {
      status: this.status,
      roomId: this.roomId,
      selfPeerId: this.selfPeerId,
      muted: this.muted,
      speaking: this.muted ? false : this.speaking,
      pttActive: this.pttActive,
      peers,
      volume: this.volume,
      inputDeviceId: this.inputDeviceId,
      outputDeviceId: this.outputDeviceId,
      error: this.error,
    };
  }

  async join(opts: VoiceJoinOptions): Promise<void> {
    if (this.status === 'connecting' || this.status === 'connected') {
      if (this.roomId === opts.roomId) return;
      this.leave();
    }

    const gen = ++this.generation;
    this.status = 'connecting';
    this.roomId = opts.roomId;
    this.selfPeerId = null;
    this.muted = false;
    this.speaking = false;
    this.pttActive = false;
    this.error = null;
    logVoiceTelemetry('voice.join', { roomId: opts.roomId });
    this.emit();

    try {
      const stream = await this.captureMicrophone(this.inputDeviceId);
      if (gen !== this.generation) {
        this.stopMediaStream(stream);
        return;
      }
      this.localStream = stream;
      this.setupAudioGraph(stream);

      const wsUrl = buildVoiceWsUrl(
        opts.transcoderUrl,
        opts.roomId,
        opts.token,
        opts.deviceName,
        opts.clientId,
      );
      await this.connectWebSocket(wsUrl, gen);
    } catch (err) {
      if (gen !== this.generation) return;
      const msg =
        err instanceof Error ? err.message : 'Could not start voice chat';
      this.teardownResources();
      this.status = 'error';
      this.roomId = null;
      this.selfPeerId = null;
      this.speaking = false;
      this.error = msg;
      logVoiceTelemetry('voice.join_error', { roomId: opts.roomId, error: msg });
      this.emit();
      throw err;
    }
  }

  leave(errorMessage: string | null = null): void {
    const prevStatus = this.status;
    const prevRoomId = this.roomId;
    this.generation++;
    this.teardownResources();
    this.status = errorMessage ? 'error' : 'idle';
    this.roomId = null;
    this.selfPeerId = null;
    this.muted = false;
    this.speaking = false;
    this.pttActive = false;
    this.error = errorMessage;
    if (prevStatus === 'connected' || prevStatus === 'connecting') {
      logVoiceTelemetry('voice.leave', {
        roomId: prevRoomId,
        reason: errorMessage || 'user_or_cleanup',
      });
    }
    this.emit();
  }

  setMuted(muted: boolean): void {
    const prevMuted = this.muted;
    this.pttActive = false;
    this.muted = muted;
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    if (muted) {
      this.speaking = false;
      this.lastLocalSpeechAt = 0;
    }
    if (prevMuted !== muted && this.status === 'connected') {
      logVoiceTelemetry('voice.mute', { muted, roomId: this.roomId });
    }
    this.sendLocalState(true);
    this.emit();
  }

  toggleMuted(): void {
    this.setMuted(!this.muted);
  }

  startPushToTalk(): boolean {
    if (this.status !== 'connected' || this.pttActive) return false;
    this.pttActive = true;
    this.muted = false;
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = true;
      }
    }
    this.sendLocalState(true);
    this.emit();
    return true;
  }

  endPushToTalk(): boolean {
    if (!this.pttActive) return false;
    this.setMuted(true);
    return true;
  }

  sendReaction(slotOrId: number | VoiceReactionId): VoiceReactionPreset | null {
    const preset =
      typeof slotOrId === 'number'
        ? getVoiceReactionBySlot(slotOrId)
        : getVoiceReactionById(slotOrId);
    if (!preset) return null;
    if (this.status === 'connected') {
      this.sendWsMessage({
        type: 'reaction',
        reactionId: preset.id,
        emoji: preset.emoji,
      });
    }
    return preset;
  }

  setVolume(volume: number): void {
    const clamped = clampVolume(volume);
    this.volume = clamped;
    this.persistPrefs();
    if (this.masterGain && this.audioCtx) {
      this.masterGain.gain.setTargetAtTime(clamped, this.audioCtx.currentTime, 0.015);
    }
    this.emit();
  }

  async setInputDevice(deviceId: string): Promise<void> {
    this.inputDeviceId = deviceId;
    this.persistPrefs();

    if (this.status !== 'connected' && this.status !== 'connecting') {
      this.emit();
      return;
    }

    const gen = this.generation;
    const newStream = await this.captureMicrophone(deviceId);
    if (gen !== this.generation) {
      this.stopMediaStream(newStream);
      return;
    }

    const newTrack = newStream.getAudioTracks()[0];
    if (!newTrack) {
      this.stopMediaStream(newStream);
      return;
    }
    newTrack.enabled = !this.muted;

    const oldStream = this.localStream;
    this.localStream = newStream;

    // Hot-swap track on every active RTCPeerConnection
    const replaceTasks: Array<Promise<void>> = [];
    for (const peer of this.peers.values()) {
      const audioSender = peer.pc
        .getSenders()
        .find((sender) => sender.track?.kind === 'audio');
      if (audioSender) {
        replaceTasks.push(audioSender.replaceTrack(newTrack).catch(() => {}));
      } else {
        peer.pc.addTrack(newTrack, newStream);
      }
    }
    await Promise.all(replaceTasks);

    this.attachLocalAnalyser(newStream);
    this.stopMediaStream(oldStream);
    this.emit();
  }

  async setOutputDevice(deviceId: string): Promise<void> {
    this.outputDeviceId = deviceId;
    this.persistPrefs();
    if (this.outputAudio && typeof this.outputAudio.setSinkId === 'function') {
      try {
        await this.outputAudio.setSinkId(deviceId);
      } catch {
        // Fallback to default sink if device was unplugged
        if (deviceId) {
          this.outputDeviceId = '';
          this.persistPrefs();
          await this.outputAudio.setSinkId('').catch(() => {});
        }
      }
    }
    this.emit();
  }

  private persistPrefs(): void {
    saveVoicePrefs({
      volume: this.volume,
      inputDeviceId: this.inputDeviceId,
      outputDeviceId: this.outputDeviceId,
    });
  }

  private async captureMicrophone(deviceId: string): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access is unavailable in this environment');
    }

    const baseAudioConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: deviceId
          ? { ...baseAudioConstraints, deviceId: { exact: deviceId } }
          : baseAudioConstraints,
        video: false,
      });
    } catch (err) {
      // If a saved deviceId was unplugged, fall back cleanly to default microphone
      if (
        deviceId &&
        err instanceof DOMException &&
        (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')
      ) {
        this.inputDeviceId = '';
        this.persistPrefs();
        return navigator.mediaDevices.getUserMedia({
          audio: baseAudioConstraints,
          video: false,
        });
      }
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        throw new Error('Microphone permission was denied');
      }
      throw err;
    }
  }

  private setupAudioGraph(localStream: MediaStream): void {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    this.audioCtx = ctx;

    // Master remote playback chain:
    // remoteStream -> [muted keeper <audio>] + MediaStreamSource -> remoteAnalyser -> masterGain (0-200%)
    // -> DynamicsCompressor (gentle limiter for boost) -> MediaStreamAudioDestination -> outputAudio (setSinkId)
    const masterGain = ctx.createGain();
    masterGain.gain.value = this.volume;

    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.15;

    const outputDest = ctx.createMediaStreamDestination();
    masterGain.connect(limiter);
    limiter.connect(outputDest);

    const outputAudio = document.createElement('audio');
    outputAudio.srcObject = outputDest.stream;
    outputAudio.autoplay = true;
    outputAudio.muted = false;
    outputAudio.volume = 1.0;

    if (this.outputDeviceId && typeof outputAudio.setSinkId === 'function') {
      void outputAudio.setSinkId(this.outputDeviceId).catch(() => {
        this.outputDeviceId = '';
        this.persistPrefs();
      });
    }
    void outputAudio.play().catch(() => {});

    this.masterGain = masterGain;
    this.outputLimiter = limiter;
    this.outputAudio = outputAudio;

    this.attachLocalAnalyser(localStream);
    this.startSpeakingDetection();
  }

  private attachLocalAnalyser(stream: MediaStream): void {
    if (!this.audioCtx) return;
    if (this.localSource) {
      try {
        this.localSource.disconnect();
      } catch {
        // ignore
      }
    }
    if (this.localAnalyser) {
      try {
        this.localAnalyser.disconnect();
      } catch {
        // ignore
      }
    }
    const source = this.audioCtx.createMediaStreamSource(stream);
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    // Do NOT connect localSource to destination — avoids mic sidetone/echo
    source.connect(analyser);
    this.localSource = source;
    this.localAnalyser = analyser;
  }

  private startSpeakingDetection(): void {
    if (this.speakingTimer) {
      clearInterval(this.speakingTimer);
    }
    this.speakingTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;

      if (this.localAnalyser) {
        let nextSpeaking = false;
        if (!this.muted) {
          const rms = computeAnalyserRms(this.localAnalyser, this.sampleBuffer);
          if (rms >= SPEAKING_RMS_THRESHOLD) {
            this.lastLocalSpeechAt = now;
          }
          nextSpeaking = now - this.lastLocalSpeechAt < SPEAKING_HANGOVER_MS;
        }
        if (nextSpeaking !== this.speaking) {
          this.speaking = nextSpeaking;
          this.sendLocalState(false);
          changed = true;
        }
      }

      let maxRemoteRms = 0;
      let hasRemoteAnalyser = false;
      let anyServerFallbackSpeaking = false;

      for (const peer of this.peers.values()) {
        if (peer.info.muted) {
          if (peer.localAudioSpeaking) {
            peer.localAudioSpeaking = false;
            peer.lastSpeechAt = 0;
            changed = true;
          }
          continue;
        }
        if (peer.audioAnalyser) {
          hasRemoteAnalyser = true;
          const rms = computeAnalyserRms(peer.audioAnalyser, this.sampleBuffer);
          if (rms > maxRemoteRms) maxRemoteRms = rms;
          if (rms >= SPEAKING_RMS_THRESHOLD) {
            peer.lastSpeechAt = now;
          }
          const nextRemoteSpeaking = now - peer.lastSpeechAt < SPEAKING_HANGOVER_MS;
          if (nextRemoteSpeaking !== peer.localAudioSpeaking) {
            peer.localAudioSpeaking = nextRemoteSpeaking;
            changed = true;
          }
        } else if (peer.serverSpeaking) {
          anyServerFallbackSpeaking = true;
        }
      }

      const fallbackSpeaking = !hasRemoteAnalyser && anyServerFallbackSpeaking;
      const partnerAudioActive =
        maxRemoteRms >= PARTNER_AUDIO_SILENCE_FLOOR || fallbackSpeaking;
      if (partnerAudioActive || this.lastPartnerAudioActive) {
        this.lastPartnerAudioActive = partnerAudioActive;
        const sample: PartnerAudioSample = {
          rms: partnerAudioActive ? maxRemoteRms : 0,
          speaking: fallbackSpeaking,
        };
        for (const listener of this.partnerAudioListeners) {
          listener(sample);
        }
      }

      if (changed) {
        this.emit();
      }
    }, SPEAKING_POLL_MS);
  }

  private connectWebSocket(wsUrl: string, gen: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      const failInitial = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.onopen = () => {
        if (gen !== this.generation) {
          ws.close();
          return;
        }
        this.startPingLoop();
      };

      ws.onmessage = (event) => {
        if (gen !== this.generation) return;
        let msg: VoiceServerMessage;
        try {
          msg = JSON.parse(String(event.data)) as VoiceServerMessage;
        } catch {
          return;
        }

        if (msg.type === 'welcome' && !settled) {
          settled = true;
          resolve();
        }
        void this.handleServerMessage(msg, gen);
      };

      ws.onerror = () => {
        if (gen !== this.generation) return;
        logVoiceTelemetry('voice.ws_error', { roomId: this.roomId, settled });
        failInitial(new Error('Could not connect to voice server'));
      };

      ws.onclose = (event) => {
        if (gen !== this.generation) return;
        logVoiceTelemetry('voice.ws_close', {
          roomId: this.roomId,
          code: event.code,
          reason: event.reason || undefined,
          wasConnected: settled,
        });
        if (!settled) {
          const reason = event.reason || `Voice server closed connection (${event.code})`;
          failInitial(new Error(reason));
          return;
        }
        // Unexpected drop after being connected
        this.leave('Disconnected from voice chat');
      };
    });
  }

  private startPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    this.pingTimer = setInterval(() => {
      this.sendWsMessage({ type: 'ping' });
    }, WS_PING_INTERVAL_MS);
  }

  private async handleServerMessage(msg: VoiceServerMessage, gen: number): Promise<void> {
    if (gen !== this.generation) return;

    switch (msg.type) {
      case 'welcome': {
        this.selfPeerId = msg.peerId;
        this.roomId = msg.roomId;
        this.status = 'connected';
        this.error = null;
        logVoiceTelemetry('voice.connected', {
          roomId: msg.roomId,
          peerCount: msg.peers.length,
        });
        this.emit();

        if (this.muted) {
          this.sendLocalState(true);
        }

        for (const peerInfo of msg.peers) {
          this.ensurePeerConnection(peerInfo, gen);
          if (shouldInitiateWebRtcOffer(msg.peerId, peerInfo.peerId)) {
            void this.initiateOffer(peerInfo.peerId, gen);
          }
        }
        this.emit();
        break;
      }

      case 'peer-joined': {
        this.ensurePeerConnection(msg.peer, gen);
        if (this.selfPeerId && shouldInitiateWebRtcOffer(this.selfPeerId, msg.peer.peerId)) {
          void this.initiateOffer(msg.peer.peerId, gen);
        }
        this.emit();
        break;
      }

      case 'peer-left': {
        this.removePeer(msg.peerId);
        this.emit();
        break;
      }

      case 'peer-state': {
        const peer = this.peers.get(msg.peerId);
        if (!peer) return;
        peer.info.muted = msg.muted;
        peer.serverSpeaking = msg.speaking;
        if (msg.muted) {
          peer.localAudioSpeaking = false;
          peer.lastSpeechAt = 0;
        }
        this.emit();
        break;
      }

      case 'reaction': {
        const resolved = resolveVoiceReaction({
          reactionId: msg.reactionId,
          emoji: msg.emoji,
        });
        if (!resolved) return;
        const evt: VoiceReactionEvent = {
          peerId: msg.peerId,
          userId: msg.userId,
          userName: msg.userName,
          ...(resolved.reactionId ? { reactionId: resolved.reactionId } : {}),
          emoji: resolved.emoji,
          label: resolved.label,
          sentAt: msg.sentAt,
        };
        for (const listener of this.reactionListeners) {
          listener(evt);
        }
        break;
      }

      case 'signal': {
        await this.handleRemoteSignal(msg, gen);
        break;
      }

      case 'error': {
        this.error = msg.message;
        this.emit();
        break;
      }

      case 'pong':
        break;
    }
  }

  private ensurePeerConnection(peerInfo: VoicePeerInfo, gen: number): RemotePeerRuntime {
    const existing = this.peers.get(peerInfo.peerId);
    if (existing) {
      existing.info = { ...peerInfo };
      return existing;
    }

    const pc = new RTCPeerConnection({
      iceServers: VOICE_ICE_SERVERS.map((s) => ({ ...s })),
    });

    const runtime: RemotePeerRuntime = {
      info: { ...peerInfo },
      serverSpeaking: peerInfo.speaking,
      localAudioSpeaking: false,
      lastSpeechAt: 0,
      pc,
      connectionState: pc.connectionState || 'new',
      remoteStream: null,
      keeperAudio: null,
      audioSource: null,
      audioAnalyser: null,
    };

    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (gen !== this.generation) return;
      if (!event.candidate || !event.candidate.candidate) return;
      this.sendWsMessage({
        type: 'signal',
        toPeerId: peerInfo.peerId,
        signalType: 'ice-candidate',
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    pc.ontrack = (event) => {
      if (gen !== this.generation) return;
      const remoteStream = event.streams[0] ?? new MediaStream([event.track]);
      this.attachRemoteAudio(runtime, remoteStream);
    };

    pc.onconnectionstatechange = () => {
      if (gen !== this.generation) return;
      runtime.connectionState = pc.connectionState;
      logVoiceTelemetry('voice.conn_state', {
        peerId: peerInfo.peerId,
        peerUser: peerInfo.userName,
        state: pc.connectionState,
        iceState: pc.iceConnectionState,
      });
      this.emit();
    };

    pc.oniceconnectionstatechange = () => {
      if (gen !== this.generation) return;
      logVoiceTelemetry('voice.ice_state', {
        peerId: peerInfo.peerId,
        peerUser: peerInfo.userName,
        iceState: pc.iceConnectionState,
        connState: pc.connectionState,
      });
    };

    this.peers.set(peerInfo.peerId, runtime);
    return runtime;
  }

  private attachRemoteAudio(peer: RemotePeerRuntime, remoteStream: MediaStream): void {
    if (peer.remoteStream === remoteStream) return;
    this.detachRemoteAudio(peer);
    peer.remoteStream = remoteStream;

    // Chromium workaround (crbug.com/933677): a remote WebRTC MediaStream must be attached to
    // a muted HTMLAudioElement for Chromium to decode packets and feed AudioContext.
    const keeper = document.createElement('audio');
    keeper.srcObject = remoteStream;
    keeper.muted = true;
    keeper.autoplay = true;
    void keeper.play().catch(() => {});
    peer.keeperAudio = keeper;

    if (this.audioCtx && this.masterGain) {
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume().catch(() => {});
      }
      const source = this.audioCtx.createMediaStreamSource(remoteStream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      analyser.connect(this.masterGain);
      peer.audioSource = source;
      peer.audioAnalyser = analyser;
    }
  }

  private detachRemoteAudio(peer: RemotePeerRuntime): void {
    if (peer.audioSource) {
      try {
        peer.audioSource.disconnect();
      } catch {
        // ignore
      }
      peer.audioSource = null;
    }
    if (peer.audioAnalyser) {
      try {
        peer.audioAnalyser.disconnect();
      } catch {
        // ignore
      }
      peer.audioAnalyser = null;
    }
    if (peer.keeperAudio) {
      try {
        peer.keeperAudio.pause();
        peer.keeperAudio.srcObject = null;
      } catch {
        // ignore
      }
      peer.keeperAudio = null;
    }
    peer.remoteStream = null;
  }

  private async initiateOffer(remotePeerId: string, gen: number): Promise<void> {
    const peer = this.peers.get(remotePeerId);
    if (!peer || gen !== this.generation) return;

    try {
      const offer = await peer.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      });
      if (gen !== this.generation || !this.peers.has(remotePeerId)) return;
      await peer.pc.setLocalDescription(offer);
      if (gen !== this.generation || !offer.sdp) return;

      this.sendWsMessage({
        type: 'signal',
        toPeerId: remotePeerId,
        signalType: 'offer',
        sdp: offer.sdp,
      });
    } catch {
      // Ignore transient teardown errors
    }
  }

  private async handleRemoteSignal(
    msg: Extract<VoiceServerMessage, { type: 'signal' }>,
    gen: number,
  ): Promise<void> {
    const peer = this.peers.get(msg.fromPeerId);
    if (!peer || gen !== this.generation) return;

    try {
      if (msg.signalType === 'offer' && msg.sdp) {
        await peer.pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        if (gen !== this.generation) return;
        await this.drainQueuedCandidates(msg.fromPeerId, peer.pc, gen);

        const answer = await peer.pc.createAnswer();
        if (gen !== this.generation) return;
        await peer.pc.setLocalDescription(answer);
        if (gen !== this.generation || !answer.sdp) return;

        this.sendWsMessage({
          type: 'signal',
          toPeerId: msg.fromPeerId,
          signalType: 'answer',
          sdp: answer.sdp,
        });
        return;
      }

      if (msg.signalType === 'answer' && msg.sdp) {
        if (peer.pc.signalingState !== 'have-local-offer') return;
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        if (gen !== this.generation) return;
        await this.drainQueuedCandidates(msg.fromPeerId, peer.pc, gen);
        return;
      }

      if (msg.signalType === 'ice-candidate' && msg.candidate) {
        if (!peer.pc.remoteDescription || !this.iceQueue.isRemoteDescriptionReady(msg.fromPeerId)) {
          this.iceQueue.enqueue(msg.fromPeerId, msg.candidate);
          return;
        }
        await peer.pc.addIceCandidate(msg.candidate);
      }
    } catch {
      // Ignore out-of-order or teardown signaling errors
    }
  }

  private async drainQueuedCandidates(
    peerId: string,
    pc: RTCPeerConnection,
    gen: number,
  ): Promise<void> {
    const queued = this.iceQueue.markRemoteDescriptionReady(peerId);
    for (const candidate of queued) {
      if (gen !== this.generation) return;
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale candidate
      }
    }
  }

  private removePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.peers.delete(peerId);
    this.iceQueue.clearPeer(peerId);
    this.detachRemoteAudio(peer);
    peer.pc.onicecandidate = null;
    peer.pc.ontrack = null;
    peer.pc.onconnectionstatechange = null;
    try {
      peer.pc.close();
    } catch {
      // ignore
    }
  }

  private sendLocalState(immediate: boolean): void {
    const payload: VoiceClientMessage = {
      type: 'state',
      muted: this.muted,
      speaking: this.muted ? false : this.speaking,
    };

    const now = Date.now();
    const elapsed = now - this.lastStateSentAt;

    if (immediate || elapsed >= STATE_SEND_MIN_INTERVAL_MS) {
      if (this.stateSendTimer) {
        clearTimeout(this.stateSendTimer);
        this.stateSendTimer = null;
      }
      this.lastStateSentAt = now;
      this.sendWsMessage(payload);
      return;
    }

    if (!this.stateSendTimer) {
      this.stateSendTimer = setTimeout(() => {
        this.stateSendTimer = null;
        this.lastStateSentAt = Date.now();
        this.sendWsMessage({
          type: 'state',
          muted: this.muted,
          speaking: this.muted ? false : this.speaking,
        });
      }, STATE_SEND_MIN_INTERVAL_MS - elapsed);
    }
  }

  private sendWsMessage(message: VoiceClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  private stopMediaStream(stream: MediaStream | null): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  }

  private teardownResources(): void {
    if (this.speakingTimer) {
      clearInterval(this.speakingTimer);
      this.speakingTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.stateSendTimer) {
      clearTimeout(this.stateSendTimer);
      this.stateSendTimer = null;
    }

    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'Leaving voice');
        }
      } catch {
        // ignore
      }
    }

    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
    this.iceQueue.clearAll();

    if (this.localSource) {
      try {
        this.localSource.disconnect();
      } catch {
        // ignore
      }
      this.localSource = null;
    }
    if (this.localAnalyser) {
      try {
        this.localAnalyser.disconnect();
      } catch {
        // ignore
      }
      this.localAnalyser = null;
    }
    if (this.masterGain) {
      try {
        this.masterGain.disconnect();
      } catch {
        // ignore
      }
      this.masterGain = null;
    }
    if (this.outputLimiter) {
      try {
        this.outputLimiter.disconnect();
      } catch {
        // ignore
      }
      this.outputLimiter = null;
    }
    if (this.outputAudio) {
      try {
        this.outputAudio.pause();
        this.outputAudio.srcObject = null;
      } catch {
        // ignore
      }
      this.outputAudio = null;
    }

    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      void ctx.close().catch(() => {});
    }

    this.stopMediaStream(this.localStream);
    this.localStream = null;
    this.lastLocalSpeechAt = 0;
    if (this.lastPartnerAudioActive) {
      this.lastPartnerAudioActive = false;
      for (const listener of this.partnerAudioListeners) {
        listener({ rms: 0, speaking: false });
      }
    }
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
