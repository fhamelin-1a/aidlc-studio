import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { promises as fs } from 'fs';

/**
 * Sends prompts from AIDLC Studio to the Kiro IDE chat session that runs the
 * AI-DLC workflow.
 *
 * - Session: the AI-DLC Kiro IDE adapter records the chat session id of the
 *   last prompt in `aidlc/.aidlc-sessions/.kiro-ide-current-session`.
 * - Busy check: Kiro keeps `~/.kiro/sessions/<hash>/<sessionId>/session.json`
 *   with a `status` of `idle`, `in_progress` or `failed`.
 * - Transport: `kiroAgent.sessions.sendPrompt(sessionId, text)`, an internal
 *   Kiro IDE command (not part of a public API, so it is feature-detected and
 *   every failure falls back to clipboard + focusing the chat input).
 */

export type AgentStatus = 'idle' | 'in_progress' | 'failed' | 'unknown';
export type DeliveryMode = 'direct' | 'clipboard';

export interface AgentInfo {
  sessionId?: string;
  status: AgentStatus;
  /** How a prompt would be delivered right now. */
  mode: DeliveryMode;
  /** Why the mode is clipboard, when it is. */
  reason?: string;
}

export interface SendResult {
  mode: DeliveryMode;
  reason?: string;
}

const SEND_COMMAND = 'kiroAgent.sessions.sendPrompt';
const FOCUS_COMMAND = 'kiroAgent.focusChatInput';
const SESSION_FILES = ['.kiro-ide-current-session', '.current-session'];
const BUSY_POLL_MS = 2000;
const BUSY_TIMEOUT_MS = 15 * 60 * 1000;

export class KiroAgentBridge {
  private sendCommandAvailable: boolean | undefined;
  /** sessionId -> path of its session.json, once found. */
  private readonly sessionFiles = new Map<string, string>();

  constructor(private readonly output: vscode.OutputChannel) {}

  private get kiroHome(): string {
    return process.env.KIRO_HOME || path.join(os.homedir(), '.kiro');
  }

  private configuredMode(): 'auto' | 'clipboard' {
    return vscode.workspace
      .getConfiguration('amadeus-aidlc')
      .get<'auto' | 'clipboard'>('questions.promptDelivery', 'auto');
  }

  private async hasSendCommand(): Promise<boolean> {
    if (this.sendCommandAvailable === undefined) {
      const all = await vscode.commands.getCommands(true);
      this.sendCommandAvailable = all.includes(SEND_COMMAND);
    }
    return this.sendCommandAvailable;
  }

  /** Reads the chat session id recorded by the AI-DLC Kiro IDE adapter. */
  async getSessionId(workspaceUri: vscode.Uri): Promise<string | undefined> {
    for (const name of SESSION_FILES) {
      try {
        const file = path.join(workspaceUri.fsPath, 'aidlc', '.aidlc-sessions', name);
        const id = (await fs.readFile(file, 'utf-8')).trim();
        // Kiro IDE chat sessions look like sess_<uuid>; anything else is a
        // legacy or sessionless marker that cannot receive a prompt.
        if (/^sess_[0-9a-f-]{36}$/i.test(id)) {
          return id;
        }
      } catch {
        // try the next file
      }
    }
    return undefined;
  }

  private async readStatus(file: string): Promise<AgentStatus | undefined> {
    try {
      const status = (JSON.parse(await fs.readFile(file, 'utf-8')) as { status?: string }).status;
      return status === 'idle' || status === 'in_progress' || status === 'failed' ? status : 'unknown';
    } catch {
      return undefined;
    }
  }

  /** Locates `session.json` for the session and returns its status. */
  async getStatus(sessionId: string): Promise<AgentStatus> {
    // Fast path: the tab polls this every few seconds.
    const cached = this.sessionFiles.get(sessionId);
    if (cached) {
      const status = await this.readStatus(cached);
      if (status) {
        return status;
      }
      this.sessionFiles.delete(sessionId);
    }
    const root = path.join(this.kiroHome, 'sessions');
    let buckets: string[];
    try {
      buckets = await fs.readdir(root);
    } catch {
      return 'unknown';
    }
    for (const bucket of buckets) {
      const file = path.join(root, bucket, sessionId, 'session.json');
      const status = await this.readStatus(file);
      if (status) {
        this.sessionFiles.set(sessionId, file);
        return status;
      }
    }
    return 'unknown';
  }

  async describe(workspaceUri: vscode.Uri): Promise<AgentInfo> {
    const sessionId = await this.getSessionId(workspaceUri);
    const status = sessionId ? await this.getStatus(sessionId) : 'unknown';
    if (this.configuredMode() === 'clipboard') {
      return { sessionId, status, mode: 'clipboard', reason: 'Prompt delivery set to clipboard in settings' };
    }
    if (!(await this.hasSendCommand())) {
      return { sessionId, status, mode: 'clipboard', reason: 'This Kiro build has no direct prompt command' };
    }
    if (!sessionId) {
      return { sessionId, status, mode: 'clipboard', reason: 'No Kiro chat session recorded for this workspace yet' };
    }
    return { sessionId, status, mode: 'direct' };
  }

  /**
   * Delivers `prompt` to the workflow's chat session. Waits (cancellably) while
   * the agent is mid-turn, so a prompt never lands in the middle of a turn.
   */
  async send(workspaceUri: vscode.Uri, prompt: string): Promise<SendResult> {
    const info = await this.describe(workspaceUri);
    if (info.mode === 'clipboard' || !info.sessionId) {
      return this.fallback(prompt, info.reason);
    }
    const sessionId = info.sessionId;

    if (info.status === 'in_progress') {
      const ready = await this.waitForIdle(sessionId);
      if (!ready) {
        return this.fallback(prompt, 'Cancelled while the agent was busy');
      }
    }

    try {
      this.output.appendLine(`[questions] sending prompt to ${sessionId} (${prompt.length} chars)`);
      await vscode.commands.executeCommand(SEND_COMMAND, sessionId, prompt);
      // Bring the session into view so the person sees the agent's reply.
      void Promise.resolve(vscode.commands.executeCommand('kiroAgent.sessions.switch', sessionId)).catch(() => undefined);
      return { mode: 'direct' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[questions] direct send failed: ${msg}`);
      return this.fallback(prompt, `Direct send failed: ${msg}`);
    }
  }

  private async waitForIdle(sessionId: string): Promise<boolean> {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'AIDLC: waiting for the agent to finish its current turn…',
        cancellable: true,
      },
      async (_progress, token) => {
        const start = Date.now();
        while (!token.isCancellationRequested && Date.now() - start < BUSY_TIMEOUT_MS) {
          await new Promise((r) => setTimeout(r, BUSY_POLL_MS));
          if ((await this.getStatus(sessionId)) !== 'in_progress') {
            return true;
          }
        }
        return false;
      }
    );
  }

  private async fallback(prompt: string, reason?: string): Promise<SendResult> {
    await vscode.env.clipboard.writeText(prompt);
    try {
      await vscode.commands.executeCommand(FOCUS_COMMAND);
    } catch {
      try {
        await vscode.commands.executeCommand('workbench.action.chat.open');
      } catch {
        // nothing else to try
      }
    }
    this.output.appendLine(`[questions] prompt copied to clipboard${reason ? ` (${reason})` : ''}`);
    return { mode: 'clipboard', reason };
  }
}
