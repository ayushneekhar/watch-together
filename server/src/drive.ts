import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import {
  buildDriveDownloadUrl,
  buildDriveShareUrl,
  extractDriveFileId,
  joinRclonePath,
  parseRcloneProgressLine,
  type RcloneTransferProgress,
} from '../../shared/drive';

const execFileAsync = promisify(execFile);

export interface DriveUploadResult {
  remotePath: string;
  fileId: string;
  shareUrl: string;
  downloadUrl: string;
}

export interface DriveUploadHandle {
  promise: Promise<DriveUploadResult>;
  cancel: () => void;
}

/**
 * Uploads finished encodes to Google Drive via rclone and returns public links.
 * Disabled (no-op) when `remote` is empty.
 */
export class DriveUploader {
  readonly rclonePath: string;
  readonly remote: string;

  constructor(opts: { rclonePath?: string; remote?: string }) {
    this.rclonePath = opts.rclonePath || 'rclone';
    this.remote = (opts.remote || '').trim();
  }

  get enabled(): boolean {
    return this.remote.length > 0;
  }

  remotePathFor(objectName: string): string {
    return joinRclonePath(this.remote, objectName);
  }

  upload(
    localPath: string,
    objectName: string,
    onProgress: (p: RcloneTransferProgress) => void,
  ): DriveUploadHandle {
    const remotePath = this.remotePathFor(objectName);
    let proc: ChildProcess | undefined;
    let cancelled = false;

    const promise = new Promise<void>((resolve, reject) => {
      proc = spawn(
        this.rclonePath,
        [
          'copyto',
          localPath,
          remotePath,
          '--use-json-log',
          '--stats=1s',
          '--stats-log-level',
          'NOTICE',
          '--retries',
          '3',
          '--low-level-retries',
          '10',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let lineBuf = '';
      let lastErrorMsg = '';
      const onData = (chunk: Buffer) => {
        lineBuf += chunk.toString('utf-8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          const progress = parseRcloneProgressLine(line);
          if (progress) {
            onProgress(progress);
            continue;
          }
          try {
            const parsed = JSON.parse(line) as { level?: string; msg?: string };
            if (parsed.level === 'error' && parsed.msg) lastErrorMsg = parsed.msg;
          } catch {
            if (line.trim()) lastErrorMsg = line.trim();
          }
        }
      };
      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);

      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (cancelled) {
          reject(new Error('Upload cancelled'));
        } else if (code === 0) {
          resolve();
        } else {
          reject(new Error(lastErrorMsg.slice(0, 300) || `rclone exited with code ${code}`));
        }
      });
    }).then(async () => {
      const { stdout } = await execFileAsync(this.rclonePath, ['link', remotePath], {
        timeout: 60_000,
      });
      const shareLink = stdout.trim().split(/\s+/)[0] || '';
      const fileId = extractDriveFileId(shareLink);
      if (!fileId) {
        throw new Error(`Could not extract Drive file ID from rclone link output: ${shareLink.slice(0, 120)}`);
      }
      return {
        remotePath,
        fileId,
        shareUrl: shareLink.startsWith('https://') ? shareLink : buildDriveShareUrl(fileId),
        downloadUrl: buildDriveDownloadUrl(fileId),
      };
    });

    return {
      promise,
      cancel: () => {
        cancelled = true;
        if (proc && !proc.killed) proc.kill('SIGTERM');
      },
    };
  }

  /** Best-effort delete of a remote object (used when the local cache entry is evicted). */
  async deleteRemote(remotePath: string): Promise<void> {
    if (!this.enabled || !remotePath) return;
    try {
      await execFileAsync(this.rclonePath, ['deletefile', remotePath], { timeout: 60_000 });
    } catch (err) {
      console.warn(
        `[watch-together-transcoder] Drive delete failed for ${remotePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
