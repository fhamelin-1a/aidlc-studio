import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { StateManager } from '../services/stateManager';
import { ChatBridge } from '../services/chatBridge';
import { Stage, WorkflowState } from '../types';

/**
 * "Go back to a stage" planner. Shows, before anything is sent, what a jump
 * back would reopen - computed by the engine itself with the read-only
 * `aidlc engine jump resolve` - and sends the jump to the workflow's chat:
 *
 * - whole:  `/aidlc --stage <slug>`           the stage and every later one reopen
 * - single: `/aidlc --stage <slug> --single`  the stage re-runs alone, the
 *                                              workflow stays where it is
 *
 * It never changes state itself. Per-Unit reach (`--unit`) needs core 2.11.3+
 * and is not offered yet.
 */

interface Resolve {
  target_slug: string;
  target_phase: string;
  target_number: string;
  target_name: string;
  current_slug: string;
  current_number: string;
  direction: 'forward' | 'backward' | 'redo';
  affected_stages: string[];
}

type FileChoice = 'keep' | 'modify' | 'redo';

type Inbound =
  | { type: 'send'; reach: 'whole' | 'single'; reason: string; choices: Record<string, FileChoice> }
  | { type: 'cancel' };

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function resolveJump(cwd: string, slug: string): Promise<Resolve> {
  return new Promise((resolve, reject) => {
    execFile('aidlc', ['engine', 'jump', 'resolve', '--stage', slug], { cwd, timeout: 30000 }, (err, stdout, stderr) => {
      const out = `${stdout ?? ''}`.trim();
      const line = out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
      if (line) {
        try {
          return resolve(JSON.parse(line) as Resolve);
        } catch {
          // fall through
        }
      }
      reject(new Error(oneLine(`${stderr || out || (err ? err.message : 'no output')}`).slice(0, 400)));
    });
  });
}

async function stageHasFiles(dir: vscode.Uri, stage: Stage): Promise<number> {
  const phases = ['initialization', 'ideation', 'inception', 'construction', 'operation'];
  let count = 0;
  for (const phase of phases) {
    try {
      const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(dir, phase, stage.slug as string));
      count += entries.filter(([n, t]) => t === vscode.FileType.File && !n.startsWith('.') && n !== 'memory.md').length;
    } catch {
      // no folder in this phase
    }
  }
  return count;
}

export class ReworkPanel {
  static current: ReworkPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private plan: Resolve | undefined;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly stateManager: StateManager,
    private readonly bridge: ChatBridge,
    private readonly output: vscode.OutputChannel
  ) {
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m: Inbound) => this.onMessage(m), null, this.disposables);
  }

  static async show(slug: string, stateManager: StateManager, bridge: ChatBridge, output: vscode.OutputChannel): Promise<void> {
    if (ReworkPanel.current) {
      ReworkPanel.current.panel.reveal(ReworkPanel.current.panel.viewColumn, false);
    } else {
      const panel = vscode.window.createWebviewPanel('amadeus-aidlc.rework', 'AIDLC: Go back', vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [],
      });
      panel.iconPath = new vscode.ThemeIcon('history');
      ReworkPanel.current = new ReworkPanel(panel, stateManager, bridge, output);
    }
    await ReworkPanel.current.load(slug);
  }

  private dispose(): void {
    ReworkPanel.current = undefined;
    this.disposables.forEach((d) => d.dispose());
  }

  private get root(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  private async load(slug: string): Promise<void> {
    const root = this.root;
    if (!root) {
      return;
    }
    this.panel.webview.html = this.page('<p class="muted">Asking the engine what this would reopen…</p>');
    const state = await this.stateManager.getCurrentState();
    if (!state) {
      this.panel.webview.html = this.page('<p>No active AI-DLC workflow in this workspace.</p>');
      return;
    }
    try {
      this.plan = await resolveJump(root.fsPath, slug);
    } catch (e) {
      this.plan = undefined;
      const msg = e instanceof Error ? e.message : String(e);
      this.output.appendLine(`[rework] jump resolve ${slug} failed: ${msg}`);
      this.panel.webview.html = this.page(`<h1>Go back to ${esc(slug)}</h1><p class="err">The engine refused this target: ${esc(msg)}</p>`);
      return;
    }
    this.panel.title = `Go back: ${this.plan.target_name}`;
    this.panel.webview.html = await this.build(root, state, this.plan);
  }

  private async build(root: vscode.Uri, state: WorkflowState, r: Resolve): Promise<string> {
    const dir = vscode.Uri.joinPath(root, ...state.intent.directory.split('/'));
    const bySlug = new Map(state.stages.map((s) => [s.slug, s]));
    const head = `<h1>Go back to ${esc(r.target_number)} ${esc(r.target_name)}</h1>
      <p class="muted">Current stage: ${esc(r.current_number)} ${esc(bySlug.get(r.current_slug)?.name ?? r.current_slug)} · intent ${esc(path.basename(dir.fsPath))}</p>`;

    if (r.direction === 'forward') {
      return this.page(`${head}<p>This stage is ahead of where the workflow is, so there is nothing to go back to. Jumping forward skips the stages in between; ask for it in the chat if that is what you want.</p>`);
    }

    // Stages the jump resets, split by what it means for you.
    const affected = r.direction === 'redo' ? [r.target_slug] : r.affected_stages;
    const rows = await Promise.all(affected.map(async (slug) => {
      const s = bySlug.get(slug);
      const files = s ? await stageHasFiles(dir, s) : 0;
      return { slug, s, files };
    }));
    const redone = rows.filter((x) => x.s && ['completed', 'awaiting-approval', 'active', 'revised'].includes(x.s.status));
    const skippedBefore = rows.filter((x) => x.s?.status === 'skipped');
    const notStarted = rows.filter((x) => !x.s || x.s.status === 'pending');
    const gates = redone.length + skippedBefore.length;

    const stageLabel = (x: { slug: string; s?: Stage }) => `${esc(x.s?.id ?? '')} ${esc(x.s?.name ?? x.slug)}`;
    const choiceRow = (x: { slug: string; s?: Stage; files: number }, isTarget: boolean) => {
      const def: FileChoice = isTarget ? 'modify' : 'keep';
      const opt = (v: FileChoice, label: string) =>
        `<label><input type="radio" name="c-${esc(x.slug)}" value="${v}" ${v === def ? 'checked' : ''}> ${label}</label>`;
      return `<tr><th scope="row">${stageLabel(x)}${isTarget ? ' <span class="pill">target</span>' : ''}</th>
        <td>${x.files ? `${x.files} file${x.files === 1 ? '' : 's'}` : '<span class="muted">none</span>'}</td>
        <td class="choices" data-stage="${esc(x.slug)}">${x.files ? `${opt('keep', 'Keep')} ${opt('modify', 'Modify')} ${opt('redo', 'Redo')}` : '<span class="muted">writes its files</span>'}</td></tr>`;
    };

    const wholeImpact = r.direction === 'redo'
      ? `<p>The current stage starts again. Nothing else changes.</p>`
      : `<p><strong>${gates} stage${gates === 1 ? '' : 's'}</strong> you already went through come up again, each with its review and approval${notStarted.length ? `, plus ${notStarted.length} not started yet (no change for those)` : ''}.</p>
        ${skippedBefore.length ? `<p class="warn">Skipped earlier, now on the plan again: ${skippedBefore.map(stageLabel).join(', ')}. You can skip them again when they come up.</p>` : ''}
        <table><thead><tr><th>Stage</th><th>Its files</th><th>When it asks what to do with them</th></tr></thead><tbody>
        ${[...redone, ...skippedBefore].sort((a, b) => affected.indexOf(a.slug) - affected.indexOf(b.slug)).map((x) => choiceRow(x, x.slug === r.target_slug)).join('')}
        </tbody></table>
        <p class="muted small"><strong>Keep</strong> leaves the files as they are; the stage's review and approval still run. <strong>Modify</strong> carries your change through them. <strong>Redo</strong> writes them again. The agent may still ask you at each stage.</p>`;

    return this.page(`${head}
      <section>
        <h2>What changed?</h2>
        <textarea id="reason" rows="3" placeholder="Why you are going back: what is wrong or new (sent to the agent)"></textarea>
      </section>
      <section>
        <h2>How far</h2>
        <fieldset id="reach">
          <legend class="sr-only">Reach</legend>
          <label class="reach"><input type="radio" name="reach" value="whole" checked>
            <span><strong>${r.direction === 'redo' ? 'Redo this stage' : 'This stage and everything after it'}</strong><br>
            <span class="muted">${r.direction === 'redo' ? `<code>/aidlc --stage ${esc(r.target_slug)}</code>` : `<code>/aidlc --stage ${esc(r.target_slug)}</code>: what follows gets re-checked against your change.`}</span></span></label>
          ${r.direction === 'backward' ? `<label class="reach"><input type="radio" name="reach" value="single">
            <span><strong>Only this stage</strong><br>
            <span class="muted"><code>/aidlc --stage ${esc(r.target_slug)} --single</code>: re-runs it alone and archives its old files. The workflow stays at ${esc(bySlug.get(r.current_slug)?.name ?? r.current_slug)}, and <em>later stages are not re-checked</em>.</span></span></label>` : ''}
        </fieldset>
      </section>
      <section id="impact-whole">${wholeImpact}</section>
      <section id="impact-single" hidden><p>Only ${esc(r.target_name)} runs again. ${gates > 1 ? `The ${gates - 1} later stage${gates - 1 === 1 ? '' : 's'} you went through keep their approvals as they are, even if your change affects them.` : ''}</p></section>
      <p class="muted small">Per-Unit reach ("only for Unit X") needs AI-DLC core 2.11.3 or later.</p>
      <div class="row"><button id="send">Send to the workflow chat</button><button id="cancel" class="secondary">Cancel</button></div>`);
  }

  private async onMessage(m: Inbound): Promise<void> {
    if (m.type === 'cancel') {
      this.panel.dispose();
      return;
    }
    const root = this.root;
    const r = this.plan;
    if (!root || !r) {
      return;
    }
    const agent = await this.bridge.describe(root);
    if (agent.status === 'in_progress') {
      vscode.window.showWarningMessage('The agent is working. Wait until it finishes its turn, then send again.');
      return;
    }
    const reason = oneLine(m.reason);
    const single = m.reach === 'single' && r.direction === 'backward';
    const cmd = `/aidlc --stage ${r.target_slug}${single ? ' --single' : ''}`;
    const ok = await vscode.window.showWarningMessage(
      single ? `Re-run ${r.target_name} alone?` : r.direction === 'redo' ? `Redo ${r.target_name}?` : `Go back to ${r.target_name}?`,
      {
        modal: true,
        detail: single
          ? 'The stage re-runs on its own; later stages keep their approvals.'
          : r.direction === 'redo'
            ? 'The stage starts again from the beginning.'
            : 'This stage and every later one reopen, each with its gate. Files are kept until each stage asks.',
      },
      'Send'
    );
    if (ok !== 'Send') {
      return;
    }
    const lines = [cmd, ''];
    lines.push(`[AIDLC Studio] ${reason ? `Reason: ${reason}` : 'No reason given; ask me what changed.'}`);
    const picks = Object.entries(m.choices);
    if (!single && picks.length) {
      lines.push('', 'My preference when a reopened stage asks what to do with its existing files:');
      for (const [slug, c] of picks) {
        lines.push(`- ${slug}: ${{ keep: 'Keep', modify: 'Modify', redo: 'Redo from scratch' }[c]}`);
      }
      lines.push('Still ask me at each stage as the workflow requires; these are my defaults.');
    }
    const prompt = lines.join('\n');
    this.output.appendLine(`[rework] ${cmd} (${picks.length} file choices)`);
    const res = await this.bridge.send(root, prompt);
    vscode.window.showInformationMessage(
      res.mode === 'direct'
        ? `Sent "${cmd}" to the workflow chat.`
        : res.mode === 'prefill'
          ? `"${cmd}" is in the chat input: press Enter in the chat to send it.`
          : `"${cmd}" copied to the clipboard${res.reason ? ` (${res.reason})` : ''}. Paste it in the workflow chat.`
    );
    this.panel.dispose();
  }

  private page(body: string): string {
    const nonce = randomBytes(16).toString('base64');
    const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>AIDLC: Go back</title>
<style>${CSS}</style></head><body><main>${body}</main>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const $ = (s) => document.querySelector(s);
const reach = () => (document.querySelector('input[name=reach]:checked') || {}).value || 'whole';
function sync() {
  const single = reach() === 'single';
  const w = $('#impact-whole'), s = $('#impact-single');
  if (w) w.hidden = single;
  if (s) s.hidden = !single;
}
document.querySelectorAll('input[name=reach]').forEach((i) => i.addEventListener('change', sync));
sync();
const send = $('#send');
if (send) send.addEventListener('click', () => {
  const choices = {};
  if (reach() === 'whole') document.querySelectorAll('td.choices[data-stage]').forEach((td) => {
    const c = td.querySelector('input:checked');
    if (c) choices[td.dataset.stage] = c.value;
  });
  vscode.postMessage({ type: 'send', reach: reach(), reason: ($('#reason') || {}).value || '', choices });
});
const cancel = $('#cancel');
if (cancel) cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
</script></body></html>`;
  }
}

const CSS = `
:root { --border: var(--vscode-panel-border, rgba(128,128,128,.35)); --muted: var(--vscode-descriptionForeground);
  --warn: var(--vscode-editorWarning-foreground, #d29922); --err: var(--vscode-editorError-foreground, #f85149); --accent: var(--vscode-focusBorder, #3794ff); }
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground);
  background: var(--vscode-editor-background); margin: 0; padding: 16px 24px 48px; line-height: 1.5; }
main { max-width: 860px; margin: 0 auto; } h1 { font-size: 1.35em; margin: 0 0 4px; } h2 { font-size: 1.05em; margin: 0 0 6px; }
section { border: 1px solid var(--border); border-radius: 6px; padding: 12px 16px; margin: 12px 0; }
.muted { color: var(--muted); } .small { font-size: .9em; } .warn { color: var(--warn); } .err { color: var(--err); }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
textarea { width: 100%; box-sizing: border-box; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, var(--border)); border-radius: 3px; padding: 4px 6px; }
fieldset { border: 0; padding: 0; margin: 0; } .reach { display: flex; gap: 8px; align-items: flex-start; margin: 6px 0; cursor: pointer; }
.reach input { margin-top: 4px; }
table { border-collapse: collapse; width: 100%; margin: 8px 0; } th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
thead th { color: var(--muted); font-weight: 600; font-size: .9em; } .choices label { margin-right: 10px; white-space: nowrap; }
.pill { display: inline-block; padding: 0 6px; border-radius: 10px; font-size: .8em; border: 1px solid var(--accent); color: var(--accent); }
.row { display: flex; gap: 8px; margin-top: 12px; }
button { font: inherit; cursor: pointer; border: 1px solid transparent; border-radius: 3px; padding: 4px 12px;
  color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
code { font-family: var(--vscode-editor-font-family); }
`;
