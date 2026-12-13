import { describe, expect, it } from 'vitest';
import {
  buildDriveDownloadUrl,
  buildDriveObjectName,
  extractDriveFileId,
  isTrustedDriveDownloadUrl,
  joinRclonePath,
  parseDriveConfirmPage,
  parseRcloneProgressLine,
} from '../shared/drive';

describe('parseRcloneProgressLine', () => {
  it('parses --use-json-log stats lines into 0..1 upload progress with speed and ETA', () => {
    const line = JSON.stringify({
      level: 'notice',
      msg: '\nTransferred: 2.996 MiB / 5.722 MiB, 52%, 2.996 MiB/s, ETA 1s\n',
      stats: { bytes: 3_141_632, totalBytes: 6_000_000, speed: 3_141_576.29, eta: 1 },
    });
    const p = parseRcloneProgressLine(line);
    expect(p).not.toBeNull();
    expect(p!.bytes).toBe(3_141_632);
    expect(p!.totalBytes).toBe(6_000_000);
    expect(Math.round(p!.progress * 100)).toBe(52);
    expect(p!.speedBytesPerSec).toBe(3_141_576);
    expect(p!.etaSeconds).toBe(1);
  });

  it('covers the 0% and 100% ends and ignores null ETA', () => {
    const start = parseRcloneProgressLine(
      JSON.stringify({ stats: { bytes: 0, totalBytes: 1000, speed: 0, eta: null } }),
    );
    expect(start).toMatchObject({ progress: 0, speedBytesPerSec: undefined, etaSeconds: undefined });

    const done = parseRcloneProgressLine(
      JSON.stringify({ stats: { bytes: 1000, totalBytes: 1000, speed: 500, eta: 0 } }),
    );
    expect(done?.progress).toBe(1);
  });

  it('parses plain-text and --stats-one-line output', () => {
    const full = parseRcloneProgressLine(
      'Transferred:   \t    1.500 GiB / 3.000 GiB, 50%, 12.500 MiB/s, ETA 2m3s',
    );
    expect(full?.progress).toBeCloseTo(0.5, 5);
    expect(full?.speedBytesPerSec).toBe(Math.round(12.5 * 1024 * 1024));
    expect(full?.etaSeconds).toBe(123);

    const oneLine = parseRcloneProgressLine(
      '2026/12/13 14:57:18 NOTICE:   512 MiB / 2 GiB, 25%, 8 MiB/s, ETA 3m12s',
    );
    expect(oneLine?.progress).toBeCloseTo(0.25, 5);
    expect(oneLine?.etaSeconds).toBe(192);
  });

  it('returns null for unrelated log lines', () => {
    expect(parseRcloneProgressLine('')).toBeNull();
    expect(parseRcloneProgressLine('{"level":"error","msg":"Failed to copy"}')).toBeNull();
    expect(parseRcloneProgressLine('NOTICE: something happened')).toBeNull();
    expect(parseRcloneProgressLine('{not json')).toBeNull();
  });
});

describe('Drive file ID extraction & URL construction', () => {
  const ID = '1VwZ9q3RlF2VwX25K2v9bm8bwV3lwvZn-';

  it('extracts IDs from rclone link output and other share URL forms', () => {
    expect(extractDriveFileId(`https://drive.google.com/open?id=${ID}`)).toBe(ID);
    expect(extractDriveFileId(`https://drive.google.com/file/d/${ID}/view?usp=sharing`)).toBe(ID);
    expect(extractDriveFileId(`https://drive.usercontent.google.com/download?id=${ID}&export=download`)).toBe(ID);
    expect(extractDriveFileId(` ${ID} `)).toBe(ID);
  });

  it('rejects links without a usable ID', () => {
    expect(extractDriveFileId('')).toBeNull();
    expect(extractDriveFileId(undefined)).toBeNull();
    expect(extractDriveFileId('https://drive.google.com/drive/my-drive')).toBeNull();
    expect(extractDriveFileId('https://drive.google.com/open?id=bad id')).toBeNull();
  });

  it('builds the direct usercontent download URL', () => {
    expect(buildDriveDownloadUrl(ID)).toBe(
      `https://drive.usercontent.google.com/download?id=${ID}&export=download&confirm=t`,
    );
    expect(isTrustedDriveDownloadUrl(buildDriveDownloadUrl(ID))).toBe(true);
    expect(isTrustedDriveDownloadUrl('http://drive.usercontent.google.com/download?id=x')).toBe(false);
    expect(isTrustedDriveDownloadUrl('https://evil.example.com/download?id=x')).toBe(false);
  });

  it('builds deterministic Drive-safe object names and remote paths', () => {
    const name = buildDriveObjectName({
      itemId: 'abc123',
      title: 'Amélie (2001): "Director\'s Cut"',
      profile: '720p',
    });
    expect(name).toBe('abc123_Amelie_2001_Director_s_Cut_720p.mkv');
    expect(name).toBe(buildDriveObjectName({ itemId: 'abc123', title: 'Amélie (2001): "Director\'s Cut"', profile: '720p' }));
    expect(joinRclonePath('gdrive-lisa:WatchTogether/Transcodes', name)).toBe(
      `gdrive-lisa:WatchTogether/Transcodes/${name}`,
    );
    expect(joinRclonePath('gdrive:', name)).toBe(`gdrive:${name}`);
    expect(joinRclonePath('gdrive:Folder/', name)).toBe(`gdrive:Folder/${name}`);
  });
});

describe('parseDriveConfirmPage', () => {
  it('parses the large-file virus-scan confirmation form (action + hidden inputs)', () => {
    const html = `<!DOCTYPE html><html><head><title>Google Drive - Virus scan warning</title></head>
      <body><div class="uc-main"><p class="uc-warning-caption">Google Drive can't scan this file for viruses.</p>
      <form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
        <input type="submit" id="uc-download-link" class="goog-inline-block jfk-button" value="Download anyway"/>
        <input type="hidden" name="id" value="1AbCdEfGhIjKlMnOp">
        <input type="hidden" name="export" value="download">
        <input type="hidden" name="confirm" value="t">
        <input type="hidden" name="uuid" value="0f9e8d7c-1234-5678-9abc-def012345678">
      </form></div></body></html>`;
    const url = new URL(parseDriveConfirmPage(html)!);
    expect(url.origin).toBe('https://drive.usercontent.google.com');
    expect(url.pathname).toBe('/download');
    expect(url.searchParams.get('id')).toBe('1AbCdEfGhIjKlMnOp');
    expect(url.searchParams.get('export')).toBe('download');
    expect(url.searchParams.get('confirm')).toBe('t');
    expect(url.searchParams.get('uuid')).toBe('0f9e8d7c-1234-5678-9abc-def012345678');
  });

  it('parses the legacy uc?export=download&confirm= link with HTML entities', () => {
    const html = `<a id="uc-download-link" href="/uc?export=download&amp;confirm=AbC1&amp;id=1AbCdEfGhIjKlMnOp">Download anyway</a>`;
    const url = new URL(parseDriveConfirmPage(html, 'https://drive.google.com/uc?id=1AbCdEfGhIjKlMnOp')!);
    expect(url.hostname).toBe('drive.google.com');
    expect(url.searchParams.get('confirm')).toBe('AbC1');
    expect(url.searchParams.get('id')).toBe('1AbCdEfGhIjKlMnOp');
  });

  it('returns null for quota / error pages and untrusted form targets', () => {
    expect(
      parseDriveConfirmPage(
        '<html><body><p>Too many users have viewed or downloaded this file recently.</p></body></html>',
      ),
    ).toBeNull();
    expect(
      parseDriveConfirmPage(
        '<form id="download-form" action="https://evil.example.com/download"><input type="hidden" name="id" value="x"></form>',
      ),
    ).toBeNull();
  });
});
