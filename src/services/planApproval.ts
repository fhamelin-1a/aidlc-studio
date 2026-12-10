import * as vscode from 'vscode';
import { readText } from './intentFiles';

/**
 * Reads the engine's Code Generation Plan Approval records under
 * `aidlc/.aidlc-sessions/plan-approval/` (machine-local, written by the
 * engine). Studio never writes them: the approval is the person's chat reply.
 */

export interface PlanApprovalChallenge {
  session?: string;
  questionsFile?: string;
  options?: string[];
}

const recordsDir = (root: vscode.Uri) => vscode.Uri.joinPath(root, 'aidlc', '.aidlc-sessions', 'plan-approval');

/**
 * The challenge the engine recorded when the agent showed the approval in the
 * chat (`challenge-<session>.json`). A reply only counts while it exists, for
 * this session and questions file.
 */
export async function planApprovalChallenge(
  root: vscode.Uri,
  sessionId: string | undefined,
  relPath: string
): Promise<PlanApprovalChallenge | undefined> {
  if (!sessionId) {
    return undefined;
  }
  try {
    const c = JSON.parse(await readText(vscode.Uri.joinPath(recordsDir(root), `challenge-${sessionId}.json`))) as PlanApprovalChallenge;
    const dir = relPath.slice(0, relPath.lastIndexOf('/') + 1);
    const sameFile = !c.questionsFile || relPath.startsWith(c.questionsFile) || c.questionsFile === dir;
    return c.session === sessionId && sameFile ? c : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The choice the engine certified for this exact plan, if any. Receipts
 * (`receipt-*.json`) carry the plan's approval fingerprint, so a revised plan
 * (new fingerprint) is open again.
 */
export async function planApprovalReceiptChoice(root: vscode.Uri, fingerprint: string | undefined): Promise<string | undefined> {
  if (!fingerprint) {
    return undefined;
  }
  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(recordsDir(root));
  } catch {
    return undefined;
  }
  for (const [name] of entries) {
    if (!name.startsWith('receipt-') || !name.endsWith('.json')) {
      continue;
    }
    try {
      const r = JSON.parse(await readText(vscode.Uri.joinPath(recordsDir(root), name))) as { fingerprint?: string; choice?: string };
      if (r.fingerprint === fingerprint && r.choice) {
        return r.choice;
      }
    } catch {
      // unreadable receipt: ignore
    }
  }
  return undefined;
}
