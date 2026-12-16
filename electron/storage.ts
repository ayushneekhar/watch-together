import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_JELLYFIN_URL,
  DEFAULT_SEERR_URL,
  DEFAULT_TRANSCODER_URL,
  type AppSettings,
  type DownloadEntry,
} from '../shared/types';

export interface StoredSecrets {
  deviceId: string;
  jellyfinToken?: string;
  userId?: string;
  username?: string;
  serverName?: string;
  seerrCookie?: string;
}

interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

interface EncryptedSecretsEnvelope {
  mode: 'safeStorage' | 'plain';
  payload: string;
}

export function getDefaultDownloadDir(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Movies', 'Watch Together');
  }
  return path.join(os.homedir(), 'Videos', 'Watch Together');
}

export function getDefaultSettings(): AppSettings {
  return {
    jellyfinUrl: DEFAULT_JELLYFIN_URL,
    seerrUrl: DEFAULT_SEERR_URL,
    transcoderUrl: DEFAULT_TRANSCODER_URL,
    downloadDir: getDefaultDownloadDir(),
    defaultQuality: '1080p',
    autoJoinGroup: true,
    autoStreamOnFastConnection: true,
    smartDownloadsEnabled: false,
    smartDownloadsKeepNext: 2,
    smartDownloadsAutoDeleteDays: 3,
    autoConnectTailscale: true,
    voiceAutoDuck: true,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export class AppStorage {
  private readonly baseDir: string;
  private readonly settingsPath: string;
  private readonly secretsPath: string;
  private readonly downloadsPath: string;
  private readonly safeStorage?: SafeStorageLike;

  constructor(baseDir: string, safeStorage?: SafeStorageLike) {
    this.baseDir = baseDir;
    this.settingsPath = path.join(baseDir, 'settings.json');
    this.secretsPath = path.join(baseDir, 'secrets.json');
    this.downloadsPath = path.join(baseDir, 'downloads.json');
    this.safeStorage = safeStorage;
    fs.mkdirSync(baseDir, { recursive: true });
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  getSettings(): AppSettings {
    const defaults = getDefaultSettings();
    if (!fs.existsSync(this.settingsPath)) {
      return defaults;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf-8')) as Partial<AppSettings>;
      return {
        ...defaults,
        ...parsed,
        jellyfinUrl: (parsed.jellyfinUrl || defaults.jellyfinUrl).replace(/\/+$/, ''),
        seerrUrl: (parsed.seerrUrl || defaults.seerrUrl).replace(/\/+$/, ''),
        transcoderUrl: (parsed.transcoderUrl || defaults.transcoderUrl).replace(/\/+$/, ''),
        smartDownloadsKeepNext: Math.max(
          1,
          Math.min(10, Math.round(parsed.smartDownloadsKeepNext ?? defaults.smartDownloadsKeepNext)),
        ),
        smartDownloadsAutoDeleteDays: Math.max(
          0,
          Math.min(
            90,
            Math.round(parsed.smartDownloadsAutoDeleteDays ?? defaults.smartDownloadsAutoDeleteDays),
          ),
        ),
      };
    } catch {
      return defaults;
    }
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const next: AppSettings = {
      ...this.getSettings(),
      ...patch,
    };
    next.jellyfinUrl = next.jellyfinUrl.replace(/\/+$/, '');
    next.seerrUrl = next.seerrUrl.replace(/\/+$/, '');
    next.transcoderUrl = next.transcoderUrl.replace(/\/+$/, '');
    atomicWriteJson(this.settingsPath, next);
    return next;
  }

  getSecrets(): StoredSecrets {
    if (!fs.existsSync(this.secretsPath)) {
      const initial: StoredSecrets = { deviceId: crypto.randomUUID() };
      this.saveSecrets(initial);
      return initial;
    }
    try {
      const env = JSON.parse(
        fs.readFileSync(this.secretsPath, 'utf-8'),
      ) as EncryptedSecretsEnvelope;
      let rawJson: string;
      if (env.mode === 'safeStorage' && this.safeStorage?.isEncryptionAvailable()) {
        rawJson = this.safeStorage.decryptString(Buffer.from(env.payload, 'base64'));
      } else if (env.mode === 'plain') {
        rawJson = Buffer.from(env.payload, 'base64').toString('utf-8');
      } else {
        return { deviceId: crypto.randomUUID() };
      }
      const parsed = JSON.parse(rawJson) as StoredSecrets;
      if (!parsed.deviceId) {
        parsed.deviceId = crypto.randomUUID();
      }
      return parsed;
    } catch {
      const fallback: StoredSecrets = { deviceId: crypto.randomUUID() };
      this.saveSecrets(fallback);
      return fallback;
    }
  }

  saveSecrets(secrets: StoredSecrets): void {
    const json = JSON.stringify(secrets);
    let envelope: EncryptedSecretsEnvelope;
    if (this.safeStorage?.isEncryptionAvailable()) {
      const enc = this.safeStorage.encryptString(json);
      envelope = { mode: 'safeStorage', payload: enc.toString('base64') };
    } else {
      envelope = { mode: 'plain', payload: Buffer.from(json, 'utf-8').toString('base64') };
    }
    atomicWriteJson(this.secretsPath, envelope);
  }

  clearAuthSecrets(): void {
    const current = this.getSecrets();
    this.saveSecrets({ deviceId: current.deviceId });
  }

  getDownloads(): DownloadEntry[] {
    if (!fs.existsSync(this.downloadsPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.downloadsPath, 'utf-8'));
      return Array.isArray(parsed) ? (parsed as DownloadEntry[]) : [];
    } catch {
      return [];
    }
  }

  saveDownloads(entries: DownloadEntry[]): void {
    atomicWriteJson(this.downloadsPath, entries);
  }
}
