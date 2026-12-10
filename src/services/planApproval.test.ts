import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', async () => {
  const p = await import('path');
  const f = await import('fs');
  const uri = (fsPath: string) => ({ fsPath, path: fsPath });
  return {
    Uri: { joinPath: (u: { fsPath: string }, ...s: string[]) => uri(p.join(u.fsPath, ...s)) },
    FileType: { File: 1, Directory: 2 },
    workspace: {
      fs: {
        readFile: async (u: { fsPath: string }) => f.readFileSync(u.fsPath),
        readDirectory: async (u: { fsPath: string }) =>
          f.readdirSync(u.fsPath, { withFileTypes: true }).map((d) => [d.name, d.isDirectory() ? 2 : 1]),
      },
    },
  };
});

import { planApprovalChallenge, planApprovalReceiptChoice } from './planApproval';

const SESSION = 'sess_7f028957-8bd4-4f74-9b6d-42dbffd5abf3';
const QUESTIONS = 'aidlc/spaces/default/intents/x/construction/code-generation/code-generation-questions.md';
let root: string;
const dir = () => path.join(root, 'aidlc', '.aidlc-sessions', 'plan-approval');
const write = (name: string, data: unknown) => {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(path.join(dir(), name), JSON.stringify(data));
};
const rootUri = () => ({ fsPath: root }) as never;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-approval-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('planApprovalChallenge', () => {
  it('returns the challenge for this session and questions folder', async () => {
    write(`challenge-${SESSION}.json`, { session: SESSION, questionsFile: 'aidlc/spaces/default/intents/x/construction/code-generation/', options: ['Approve Plan', 'Request Changes'] });
    expect((await planApprovalChallenge(rootUri(), SESSION, QUESTIONS))?.options).toEqual(['Approve Plan', 'Request Changes']);
  });

  it('ignores another session or another file', async () => {
    write(`challenge-${SESSION}.json`, { session: 'sess_other', options: [] });
    expect(await planApprovalChallenge(rootUri(), SESSION, QUESTIONS)).toBeUndefined();
    write(`challenge-${SESSION}.json`, { session: SESSION, questionsFile: 'aidlc/elsewhere/' });
    expect(await planApprovalChallenge(rootUri(), SESSION, QUESTIONS)).toBeUndefined();
    expect(await planApprovalChallenge(rootUri(), undefined, QUESTIONS)).toBeUndefined();
  });
});

describe('planApprovalReceiptChoice', () => {
  it('finds the choice recorded for this exact plan', async () => {
    write('receipt-a.json', { fingerprint: 'sha256:v3:old', choice: 'Request Changes' });
    write('receipt-b.json', { fingerprint: 'sha256:v3:new', choice: 'Approve Plan' });
    expect(await planApprovalReceiptChoice(rootUri(), 'sha256:v3:new')).toBe('Approve Plan');
    expect(await planApprovalReceiptChoice(rootUri(), 'sha256:v3:none')).toBeUndefined();
  });

  it('returns nothing when there is no record folder', async () => {
    expect(await planApprovalReceiptChoice(rootUri(), 'sha256:v3:new')).toBeUndefined();
  });
});
