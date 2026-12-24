import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { locateHudScript, MpvController } from '../electron/mpv';
import {
  buildMpvHudReactionCommand,
  buildMpvHudStateCommand,
  buildMpvHudToastCommand,
  createInactiveMpvHudVoiceState,
  formatMpvHudShortcutLegend,
  MPV_HUD_ACTION_MESSAGE,
  MPV_HUD_REACTION_MESSAGE,
  MPV_HUD_STATE_MESSAGE,
  MPV_HUD_TOAST_MESSAGE,
  parseMpvHudClientMessage,
  type MpvHudAction,
} from '../shared/mpv-hud';

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()!();
  }
});

describe('mpv HUD IPC protocol & client-message parsing', () => {
  it('parses all valid wt-hud-action client messages', () => {
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'hud-ready'])).toEqual({
      type: 'hud-ready',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'mic-toggle'])).toEqual({
      type: 'mic-toggle',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'ptt-down'])).toEqual({
      type: 'ptt-down',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'ptt-up'])).toEqual({
      type: 'ptt-up',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'voice-vol-delta', '10'])).toEqual({
      type: 'voice-vol-delta',
      deltaPct: 10,
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'voice-vol-delta', -10])).toEqual({
      type: 'voice-vol-delta',
      deltaPct: -10,
    });
    // Clamps extreme volume deltas safely
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'voice-vol-delta', '200'])).toEqual({
      type: 'voice-vol-delta',
      deltaPct: 50,
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'voice-vol-delta', '-999'])).toEqual({
      type: 'voice-vol-delta',
      deltaPct: -50,
    });
    for (const slot of [1, 2, 3, 4, 5] as const) {
      expect(
        parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'reaction', String(slot)]),
      ).toEqual({
        type: 'reaction',
        slot,
      });
    }
  });

  it('parses messages typed in mpv and rejects blank ones', () => {
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'chat-send', 'hey 😂'])).toEqual({
      type: 'chat-send',
      text: 'hey 😂',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'chat-send', '  '])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'chat-send'])).toBeNull();
  });

  it('rejects malformed, out-of-range, or unrelated client messages', () => {
    expect(parseMpvHudClientMessage(null)).toBeNull();
    expect(parseMpvHudClientMessage('not-an-array')).toBeNull();
    expect(parseMpvHudClientMessage([])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE])).toBeNull();
    expect(parseMpvHudClientMessage(['other-script', 'mic-toggle'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'unknown-op'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'voice-vol-delta', '0'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'voice-vol-delta', 'abc'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'reaction', '0'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'reaction', '6'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'reaction', '2.5'])).toBeNull();
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'reaction'])).toBeNull();
  });

  it('builds sanitized script-message IPC commands for state, toasts, and reactions', () => {
    const state = {
      ...createInactiveMpvHudVoiceState(),
      active: true,
      muted: true,
      partnerName: 'Amrita',
      partnerSpeaking: true,
      partnerCount: 1,
    };
    const stateCmd = buildMpvHudStateCommand(state);
    expect(stateCmd[0]).toBe('script-message');
    expect(stateCmd[1]).toBe(MPV_HUD_STATE_MESSAGE);
    expect(JSON.parse(stateCmd[2])).toEqual(state);

    const toastCmd = buildMpvHudToastCommand({
      text: '  Partner volume 80%  ',
      tone: 'accent',
      durationMs: 99_999,
    });
    expect(toastCmd[0]).toBe('script-message');
    expect(toastCmd[1]).toBe(MPV_HUD_TOAST_MESSAGE);
    expect(JSON.parse(toastCmd[2])).toEqual({
      text: 'Partner volume 80%',
      tone: 'accent',
      durationMs: 8000,
    });

    const reactionCmd = buildMpvHudReactionCommand({
      emoji: '😂',
      label: 'Haha',
      senderName: 'Amrita',
      fromSelf: false,
      durationMs: 100,
    });
    expect(reactionCmd[0]).toBe('script-message');
    expect(reactionCmd[1]).toBe(MPV_HUD_REACTION_MESSAGE);
    expect(JSON.parse(reactionCmd[2])).toEqual({
      icon: 'laugh',
      emoji: '😂',
      label: 'Haha',
      senderName: 'Amrita',
      fromSelf: false,
      durationMs: 800,
    });
  });

  it('formats platform-aware shortcut legends', () => {
    const winLegend = formatMpvHudShortcutLegend('win32');
    expect(winLegend).toContain('Alt+M');
    expect(winLegend).toContain('Alt+V');
    expect(winLegend).toContain('Alt+↑/↓');
    expect(winLegend).toContain('Alt+1–5');

    const macLegend = formatMpvHudShortcutLegend('darwin');
    expect(macLegend).toContain('⌥M');
    expect(macLegend).toContain('⌥V');
    expect(macLegend).toContain('⌥↑/↓');
    expect(macLegend).toContain('⌥1–5');
  });
});

describe('Bundled Lua script packaging & locator', () => {
  it('locates bundled script from packaged resourcesPath first, then dev tree', () => {
    const packagedDir = '/fake/app/resources';
    const packagedScript = path.join(packagedDir, 'mpv-scripts', 'watch-together-hud.lua');
    const resolvedPackaged = locateHudScript(
      packagedDir,
      (p) => path.resolve(p) === path.resolve(packagedScript),
    );
    expect(resolvedPackaged).toBe(path.resolve(packagedScript));

    // Real dev tree lookup succeeds on this repo
    const devScript = locateHudScript(undefined);
    expect(devScript).not.toBeNull();
    expect(devScript!.endsWith(path.join('resources', 'scripts', 'watch-together-hud.lua'))).toBe(
      true,
    );
    expect(fs.existsSync(devScript!)).toBe(true);
  });

  it('bundles a Lua 5.1/LuaJIT-safe script with non-conflicting Alt hotkeys and electron-builder packaging', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const luaPath = path.join(repoRoot, 'resources', 'scripts', 'watch-together-hud.lua');
    const luaSource = fs.readFileSync(luaPath, 'utf-8');

    // Uses expected IPC message channels
    expect(luaSource).toContain(`"${MPV_HUD_ACTION_MESSAGE}"`);
    expect(luaSource).toContain(`"${MPV_HUD_STATE_MESSAGE}"`);
    expect(luaSource).toContain(`"${MPV_HUD_TOAST_MESSAGE}"`);
    expect(luaSource).toContain(`"${MPV_HUD_REACTION_MESSAGE}"`);

    // Binds non-conflicting Alt+ shortcuts (never hijacks plain m, v, space, f, s, 1-5)
    expect(luaSource).toContain('"Alt+m"');
    expect(luaSource).toContain('"Alt+v"');
    expect(luaSource).toContain('"Alt+UP"');
    expect(luaSource).toContain('"Alt+DOWN"');
    expect(luaSource).toContain('"Alt+" .. tostring(slot)');
    expect(luaSource).not.toMatch(/add_(?:forced_)?key_binding\(\s*"(?:m|v|s|f|SPACE|[1-5])"/);

    // Avoids Lua 5.3-only stdlib calls that fail under mpv's LuaJIT 2.1
    expect(luaSource).not.toContain('utf8.');

    // electron-builder.yml packages resources/scripts -> mpv-scripts for Windows, macOS, and Linux
    const builderYaml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf-8');
    const extraScriptEntries = builderYaml.match(/from:\s*resources\/scripts/g) || [];
    expect(extraScriptEntries.length).toBeGreaterThanOrEqual(3);
    expect(builderYaml).toContain('to: mpv-scripts');
  });
});

describe('MpvController JSON-IPC bidirectional HUD bridge', () => {
  it('receives client-message hotkey actions, observes volume changes, and sends HUD script-messages', async () => {
    const sockPath = path.join(
      os.tmpdir(),
      `wt-hud-ipc-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`,
    );
    const receivedCommands: Array<unknown[]> = [];
    let serverConn: net.Socket | null = null;

    const server = net.createServer((conn) => {
      serverConn = conn;
      let buf = '';
      conn.setEncoding('utf-8');
      conn.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as { command: unknown[]; request_id?: number };
          receivedCommands.push(parsed.command);
          if (typeof parsed.request_id === 'number') {
            conn.write(
              JSON.stringify({ request_id: parsed.request_id, error: 'success', data: null }) + '\n',
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    activeCleanups.push(async () => {
      serverConn?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(sockPath, { force: true });
    });

    const controller = new MpvController();
    const clientSock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection(sockPath);
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
    activeCleanups.push(async () => {
      clientSock.destroy();
    });

    // Attach mock IPC socket to controller internals cleanly
    const priv = controller as unknown as {
      socket: net.Socket;
      handleIpcData: (chunk: string) => void;
    };
    priv.socket = clientSock;
    clientSock.setEncoding('utf-8');
    clientSock.on('data', (chunk: string) => priv.handleIpcData(chunk));

    const actions: MpvHudAction[] = [];
    const volumes: number[] = [];
    controller.on('hud-action', (a: MpvHudAction) => actions.push(a));
    controller.on('volume-changed', (v: number) => volumes.push(v));

    // Wait for server connection callback
    await new Promise((r) => setTimeout(r, 20));
    expect(serverConn).not.toBeNull();

    // Outbound commands: setVolume + HUD state + toast + reaction
    await controller.setVolume(67.34);
    await controller.sendHudVoiceState({
      ...createInactiveMpvHudVoiceState(),
      active: true,
      partnerName: 'Amrita',
      partnerCount: 1,
    });
    await controller.sendHudToast({ text: 'Mic muted', tone: 'muted' });
    await controller.sendHudReaction({
      emoji: '🔥',
      label: 'Fire',
      senderName: 'Ayush',
      fromSelf: true,
    });

    expect(receivedCommands[0]).toEqual(['set_property', 'volume', 67.3]);
    expect(receivedCommands[1][0]).toBe('script-message');
    expect(receivedCommands[1][1]).toBe(MPV_HUD_STATE_MESSAGE);
    expect(receivedCommands[2][1]).toBe(MPV_HUD_TOAST_MESSAGE);
    expect(receivedCommands[3][1]).toBe(MPV_HUD_REACTION_MESSAGE);

    // Inbound events from mpv Lua script & volume property
    serverConn!.write(
      JSON.stringify({ event: 'client-message', args: [MPV_HUD_ACTION_MESSAGE, 'mic-toggle'] }) +
        '\n' +
        JSON.stringify({
          event: 'client-message',
          args: [MPV_HUD_ACTION_MESSAGE, 'reaction', '3'],
        }) +
        '\n' +
        JSON.stringify({ event: 'client-message', args: ['unrelated-script', 'foo'] }) +
        '\n' +
        JSON.stringify({ event: 'property-change', name: 'volume', data: 72 }) +
        '\n',
    );

    await new Promise((r) => setTimeout(r, 30));

    expect(actions).toEqual([
      { type: 'mic-toggle' },
      { type: 'reaction', slot: 3 },
    ]);
    expect(volumes).toEqual([72]);
    expect(controller.getState().volume).toBe(72);
  });
});
