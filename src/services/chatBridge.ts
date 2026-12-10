import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { promises as fs } from 'fs';

/**
 * Hands prompts from AIDLC Studio to the chat that runs the AI-DLC workflow.
 *
 * Transports, picked by which commands the host provides (feature detection,
 * no host naming):
 * - `direct`: an agent-sessions command that takes a session id and the
 *   prompt (`kiroAgent.sessions.sendPrompt`). The prompt is submitted to that
 *   session. The session id is the one the AI-DLC adapter records in
 *   `aidlc/.aidlc-sessions/`; its busy/idle status is read from the session
 *   record the host keeps under `~/.kiro/sessions/`. Both are internal, so
 *   every failure falls back.
 * - `prefill`: the standard chat view (`workbench.action.chat.open` with a
 *   query). The prompt is placed in the chat input and the person presses
 *   Enter, so it is their own message. No session or status is known.
 * - `clipboard`: the prompt is copied and the chat input focused.
 *
 * The `amadeus-aidlc.questions.promptDelivery` setting can force `clipboard`.
 */

import type { AgentState, AgentStatus, DeliveryMode } from '../types/questionsProtocol';

/** How a prompt would be delivered right now; `reason` says why it is not `direct`. */
export type AgentInfo = AgentState;
export type { AgentStatus, DeliveryMode };

export interface SendResult {
  mode: DeliveryMode;
  reason?: string;
}

/** Commands the bridge looks for. */
export const BRIDGE_COMMANDS = {
  sendToSession: 'kiroAgent.sessions.sendPrompt',
  showSession: 'kiroAgent.sessions.switch',
  focusSessionInput: 'kiroAgent.focusChatInput',
  openChat: 'workbench.action.chat.open',
} as const;

const SESSION_FILES = ['.kiro-ide-current-session', '.current-session'];
const SESSION_ID_RE = /^sess_[0-9a-f-]{36}$/i;
const BUSY_POLL_MS = 2000;
const BUSY_TIMEOUT_MS = 15 * 60 * 1000;

export class ChatBridge {
  private commands: Set<string> | undefined;
  /** sessionId -> path of its session record, once found. */
  private readonly sessionFiles = new Map<string, string>();

  constructor(private readonly output: vscode.OutputChannel) {}

  private get sessionsHome(): string {
    return path.join(process.env.KIRO_HOME || path.join(os.homedir(), '.kiro'), 'sessions');
  }

  private forcedClipboard(): boolean {
    return vscode.workspace.getConfiguration('amadeus-aidlc').get<string>('questions.promptDelivery', 'auto') === 'clipboard';
  }

  private async has(command: string): Promise<boolean> {
    if (!this.commands) {
      this.commands = new Set(await vscode.commands.getCommands(true));
    }
    return this.commands.has(command);
  }

  /** The workflow's chat session id recorded by the AI-DLC adapter, if any. */
  async getSessionId(workspaceUri: vscode.Uri): Promise<string | undefined> {
    for (const name of SESSION_FILES) {
      try {
        const id = (await fs.readFile(path.join(workspaceUri.fsPath, 'aidlc', '.aidlc-sessions', name), 'utf-8')).trim();
        // Anything else is a legacy or sessionless marker that cannot receive a prompt.
        if (SESSION_ID_RE.test(id)) {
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

  /** Busy/idle status of a session, from the session record the host keeps. */
  async getStatus(sessionId: string): Promise<AgentStatus> {
    const cached = this.sessionFiles.get(sessionId);
    if (cached) {
      const status = await this.readStatus(cached);
      if (status) {
        return status;
      }
      this.sessionFiles.delete(sessionId);
    }
    let buckets: string[];
    try {
      buckets = await fs.readdir(this.sessionsHome);
    } catch {
      return 'unknown';
    }
    for (const bucket of buckets) {
      const file = path.join(this.sessionsHome, bucket, sessionId, 'session.json');
      const status = await this.readStatus(file);
      if (status) {
        this.sessionFiles.set(sessionId, file);
        return status;
      }
    }
    return 'unknown';
  }

  async describe(workspaceUri: vscode.Uri): Promise<AgentInfo> {
    if (await this.has(BRIDGE_COMMANDS.sendToSession)) {
      const sessionId = await this.getSessionId(workspaceUri);
      const status = sessionId ? await this.getStatus(sessionId) : 'unknown';
      if (this.forcedClipboard()) {
        return { sessionId, status, mode: 'clipboard', reason: 'Prompt delivery is set to clipboard in settings' };
      }
      if (!sessionId) {
        return { status, mode: 'clipboard', reason: 'No chat session recorded for this workspace yet; send any message in the workflow chat first' };
      }
      return { sessionId, status, mode: 'direct' };
    }
    if (this.forcedClipboard()) {
      return { status: 'unknown', mode: 'clipboard', reason: 'Prompt delivery is set to clipboard in settings' };
    }
    if (await this.has(BRIDGE_COMMANDS.openChat)) {
      return { status: 'unknown', mode: 'prefill', reason: 'The prompt is placed in the chat input; press Enter to send it' };
    }
    return { status: 'unknown', mode: 'clipboard', reason: 'No chat command found' };
  }

  /**
   * Delivers `prompt` to the workflow's chat. With a known session, waits
   * (cancellably) while the agent is mid-turn, so a prompt never lands in the
   * middle of a turn.
   */
  async send(workspaceUri: vscode.Uri, prompt: string): Promise<SendResult> {
    const info = await this.describe(workspaceUri);
    if (info.mode === 'prefill') {
      return this.prefill(prompt);
    }
    if (info.mode === 'clipboard' || !info.sessionId) {
      return this.fallback(prompt, info.reason);
    }
    const sessionId = info.sessionId;
    if (info.status === 'in_progress' && !(await this.waitForIdle(sessionId))) {
      return this.fallback(prompt, 'Cancelled while the agent was busy');
    }
    try {
      this.output.appendLine(`[chat] sending prompt to ${sessionId} (${prompt.length} chars)`);
      await vscode.commands.executeCommand(BRIDGE_COMMANDS.sendToSession, sessionId, prompt);
      // Bring the session into view so the person sees the reply.
      void Promise.resolve(vscode.commands.executeCommand(BRIDGE_COMMANDS.showSession, sessionId)).catch(() => undefined);
      return { mode: 'direct' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[chat] direct send failed: ${msg}`);
      return this.fallback(prompt, `Direct send failed: ${msg}`);
    }
  }

  private async prefill(prompt: string): Promise<SendResult> {
    try {
      // isPartialQuery: put the text in the input without submitting it.
      await vscode.commands.executeCommand(BRIDGE_COMMANDS.openChat, { query: prompt, isPartialQuery: true });
      this.output.appendLine(`[chat] prompt placed in the chat input (${prompt.length} chars)`);
      return { mode: 'prefill', reason: 'Press Enter in the chat to send it' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[chat] chat input prefill failed: ${msg}`);
      return this.fallback(prompt, `Could not open the chat: ${msg}`);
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
    for (const command of [BRIDGE_COMMANDS.focusSessionInput, BRIDGE_COMMANDS.openChat]) {
      if (await this.has(command)) {
        try {
          await vscode.commands.executeCommand(command);
          break;
        } catch {
          // try the next one
        }
      }
    }
    this.output.appendLine(`[chat] prompt copied to the clipboard${reason ? ` (${reason})` : ''}`);
    return { mode: 'clipboard', reason };
  }
}
