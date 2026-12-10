import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Host the mocks emulate ---
let commands: string[];
let executed: { command: string; args: unknown[] }[];
let failing: Set<string>;
let delivery: string;
let clipboard: string;

vi.mock('vscode', () => ({
  commands: {
    getCommands: async () => commands,
    executeCommand: async (command: string, ...args: unknown[]) => {
      executed.push({ command, args });
      if (failing.has(command)) {
        throw new Error(`${command} failed`);
      }
      return undefined;
    },
  },
  workspace: { getConfiguration: () => ({ get: (_k: string, d: string) => delivery ?? d }) },
  env: { clipboard: { writeText: async (t: string) => { clipboard = t; } } },
  window: { withProgress: async (_o: unknown, task: (p: unknown, t: { isCancellationRequested: boolean }) => Promise<boolean>) => task({}, { isCancellationRequested: false }) },
  ProgressLocation: { Notification: 15 },
}));

import { BRIDGE_COMMANDS, ChatBridge } from './chatBridge';

const SESSION = 'sess_7f028957-8bd4-4f74-9b6d-42dbffd5abf3';
let workspace: string;
let kiroHome: string;

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function recordSession(id = SESSION): void {
  writeFile(path.join(workspace, 'aidlc', '.aidlc-sessions', '.kiro-ide-current-session'), `${id}\n`);
}

function sessionStatus(status: string): void {
  writeFile(path.join(kiroHome, 'sessions', 'bucket', SESSION, 'session.json'), JSON.stringify({ status }));
}

const bridge = () => new ChatBridge({ appendLine: () => undefined } as never);
const uri = () => ({ fsPath: workspace }) as never;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbridge-ws-'));
  kiroHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbridge-home-'));
  process.env.KIRO_HOME = kiroHome;
  commands = [];
  executed = [];
  failing = new Set();
  delivery = 'auto';
  clipboard = '';
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(kiroHome, { recursive: true, force: true });
  delete process.env.KIRO_HOME;
});

describe('ChatBridge with an agent-sessions command', () => {
  beforeEach(() => {
    commands = [BRIDGE_COMMANDS.sendToSession, BRIDGE_COMMANDS.showSession, BRIDGE_COMMANDS.focusSessionInput];
  });

  it('sends straight to the recorded session', async () => {
    recordSession();
    sessionStatus('idle');
    expect(await bridge().describe(uri())).toEqual({ sessionId: SESSION, status: 'idle', mode: 'direct' });
    expect(await bridge().send(uri(), 'Approve')).toEqual({ mode: 'direct' });
    expect(executed[0]).toEqual({ command: BRIDGE_COMMANDS.sendToSession, args: [SESSION, 'Approve'] });
  });

  it('ignores a session marker that is not a session id', async () => {
    recordSession('sessionless:abc');
    const info = await bridge().describe(uri());
    expect(info.mode).toBe('clipboard');
    expect(info.reason).toMatch(/No chat session recorded/);
  });

  it('reads busy and unknown statuses', async () => {
    recordSession();
    const b = bridge();
    expect(await b.getStatus(SESSION)).toBe('unknown');
    sessionStatus('in_progress');
    expect(await b.getStatus(SESSION)).toBe('in_progress');
  });

  it('falls back to the clipboard when the send fails', async () => {
    recordSession();
    sessionStatus('idle');
    failing.add(BRIDGE_COMMANDS.sendToSession);
    const r = await bridge().send(uri(), 'hello');
    expect(r.mode).toBe('clipboard');
    expect(clipboard).toBe('hello');
    expect(executed.map((e) => e.command)).toContain(BRIDGE_COMMANDS.focusSessionInput);
  });

  it('honours the clipboard setting', async () => {
    recordSession();
    delivery = 'clipboard';
    expect((await bridge().send(uri(), 'x')).mode).toBe('clipboard');
    expect(executed.some((e) => e.command === BRIDGE_COMMANDS.sendToSession)).toBe(false);
  });
});

describe('ChatBridge with the standard chat view', () => {
  beforeEach(() => {
    commands = [BRIDGE_COMMANDS.openChat];
  });

  it('places the prompt in the chat input without submitting it', async () => {
    expect((await bridge().describe(uri())).mode).toBe('prefill');
    expect((await bridge().send(uri(), 'Approve')).mode).toBe('prefill');
    expect(executed[0]).toEqual({ command: BRIDGE_COMMANDS.openChat, args: [{ query: 'Approve', isPartialQuery: true }] });
  });

  it('falls back to the clipboard when the chat cannot open', async () => {
    failing.add(BRIDGE_COMMANDS.openChat);
    expect((await bridge().send(uri(), 'x')).mode).toBe('clipboard');
    expect(clipboard).toBe('x');
  });
});

describe('ChatBridge without a chat command', () => {
  it('copies to the clipboard', async () => {
    const r = await bridge().send(uri(), 'x');
    expect(r).toEqual({ mode: 'clipboard', reason: 'No chat command found' });
    expect(clipboard).toBe('x');
  });
});
