import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { StateParser } from '../services/stateParser';
import { ChatBridge } from '../services/chatBridge';
import { parseQuestions } from '../services/questionsParser';
import {
  AuditEvent,
  boldFields,
  DirectiveInfo,
  describeWait,
  GuardRefusal,
  parseAuditEvents,
  groupTimeline,
  waitingSince,
} from '../services/intentInfo';
import { planApprovalReceiptChoice } from '../services/planApproval';
import { Intent, Stage } from '../types';

/**
 * "AIDLC Intent" tab: a read-only picture of one intent - what it is, where it
 * stands, what the workflow waits for (including engine refusals), its
 * timeline, the documents each stage wrote and the code it touched.
 *
 * It never writes a file. Actions only open files, open the Questions tab, or
 * run Studio's existing "switch intent" command.
 */

const PHASES = ['initialization', 'ideation', 'inception', 'construction', 'operation', 'verification'];
const PHASE_LABEL: Record<number, string> = { 0: 'Initialization', 1: 'Ideation', 2: 'Inception', 3: 'Construction', 4: 'Operation' };
const SCOPE_SKIP_REASON = 'Scope excludes this stage';
const STATUS_LABEL: Record<string, string> = {
  completed: 'done', active: 'in progress', 'awaiting-approval': 'awaiting approval',
  revised: 'revising', skipped: 'skipped', pending: 'not started',
};

interface StageDocs {
  stage: string;
  unit?: string;
  files: { name: string; relPath: string }[];
}

type Inbound =
  | { type: 'refresh' }
  | { type: 'openFile'; relPath: string }
  | { type: 'openQuestions'; stage: string; review?: boolean }
  | { type: 'switch' };

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const when = (iso?: string) => {
  if (!iso) {
    return '';
  }
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

const ago = (iso?: string) => {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) {
    return '';
  }
  const min = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (min < 60) {
    return `${min} min ago`;
  }
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf-8');
  } catch {
    return undefined;
  }
}

async function readJson<T>(uri: vscode.Uri): Promise<T | undefined> {
  const t = await readText(uri);
  try {
    return t === undefined ? undefined : (JSON.parse(t) as T);
  } catch {
    return undefined;
  }
}

async function dirEntries(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
  try {
    return await vscode.workspace.fs.readDirectory(uri);
  } catch {
    return [];
  }
}

function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: 5000 }, (err, stdout) => resolve(err ? undefined : stdout.trim()));
  });
}

export class IntentPanel {
  static current: IntentPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  private intent: Intent;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    intent: Intent,
    private readonly bridge: ChatBridge,
    private readonly output: vscode.OutputChannel
  ) {
    this.intent = intent;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m: Inbound) => this.onMessage(m), null, this.disposables);
    this.panel.onDidChangeViewState(() => {
      if (this.panel.visible) {
        this.scheduleRefresh();
      }
    }, null, this.disposables);
  }

  static show(intent: Intent, bridge: ChatBridge, output: vscode.OutputChannel): void {
    if (IntentPanel.current) {
      IntentPanel.current.intent = intent;
      IntentPanel.current.panel.reveal(IntentPanel.current.panel.viewColumn, false);
    } else {
      const panel = vscode.window.createWebviewPanel('amadeus-aidlc.intent', 'AIDLC Intent', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      });
      panel.iconPath = new vscode.ThemeIcon('target');
      IntentPanel.current = new IntentPanel(panel, intent, bridge, output);
    }
    IntentPanel.current.panel.title = `Intent: ${intent.label}`;
    IntentPanel.current.scheduleRefresh();
  }

  /** Called by the state, audit, directive and questions file watchers. */
  static notifyChanged(): void {
    IntentPanel.current?.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => void this.refresh(), 300);
  }

  private dispose(): void {
    IntentPanel.current = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.disposables.forEach((d) => d.dispose());
  }

  private get root(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  private rel(uri: vscode.Uri): string {
    const root = this.root as vscode.Uri;
    return path.relative(root.fsPath, uri.fsPath).split(path.sep).join('/');
  }

  private async onMessage(m: Inbound): Promise<void> {
    const root = this.root;
    if (!root) {
      return;
    }
    switch (m.type) {
      case 'refresh':
        await this.refresh();
        return;
      case 'openFile':
        if (!m.relPath.split('/').includes('..')) {
          await vscode.window.showTextDocument(vscode.Uri.joinPath(root, ...m.relPath.split('/')), {
            viewColumn: vscode.ViewColumn.Beside,
            preview: true,
          });
        }
        return;
      case 'openQuestions':
        await vscode.commands.executeCommand('amadeus-aidlc.openQuestions', { stageSlug: m.stage, review: m.review === true });
        return;
      case 'switch':
        await vscode.commands.executeCommand('amadeus-aidlc.switchIntentDirect', this.intent);
        this.scheduleRefresh();
        return;
    }
  }

  // ───────────────────────── data ─────────────────────────

  /** Stage folders: `<phase>/<stage>/` and `construction/<unit>/<stage>/`. */
  private async stageDocs(dir: vscode.Uri, slugs: Set<string>): Promise<StageDocs[]> {
    const out: StageDocs[] = [];
    const filesOf = async (stageDir: vscode.Uri) =>
      (await dirEntries(stageDir))
        .filter(([n, t]) => t === vscode.FileType.File && !n.startsWith('.'))
        .map(([n]) => ({ name: n, relPath: this.rel(vscode.Uri.joinPath(stageDir, n)) }))
        .sort((a, b) => (a.name === 'memory.md' ? 1 : b.name === 'memory.md' ? -1 : a.name.localeCompare(b.name)));
    for (const phase of PHASES) {
      for (const [name, type] of await dirEntries(vscode.Uri.joinPath(dir, phase))) {
        if (type !== vscode.FileType.Directory || name.startsWith('.')) {
          continue;
        }
        const child = vscode.Uri.joinPath(dir, phase, name);
        if (slugs.has(name)) {
          const files = await filesOf(child);
          if (files.length) {
            out.push({ stage: name, files });
          }
        } else if (phase === 'construction') {
          // A Unit folder holding per-unit stage folders.
          for (const [sub, subType] of await dirEntries(child)) {
            if (subType === vscode.FileType.Directory && slugs.has(sub)) {
              const files = await filesOf(vscode.Uri.joinPath(child, sub));
              if (files.length) {
                out.push({ stage: sub, unit: name, files });
              }
            }
          }
        }
      }
    }
    return out;
  }

  private async auditEvents(dir: vscode.Uri): Promise<AuditEvent[]> {
    const events: AuditEvent[] = [];
    const auditDir = vscode.Uri.joinPath(dir, 'audit');
    // Per-clone shards at the top of audit/ (the amadeus/ summary is another format).
    for (const [name, type] of await dirEntries(auditDir)) {
      if (type === vscode.FileType.File && name.endsWith('.md')) {
        events.push(...parseAuditEvents((await readText(vscode.Uri.joinPath(auditDir, name))) ?? ''));
      }
    }
    return events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  private async refusals(dir: vscode.Uri): Promise<GuardRefusal[]> {
    const out: GuardRefusal[] = [];
    const rd = vscode.Uri.joinPath(dir, '.aidlc-engine', 'guard-refusals');
    for (const [name] of await dirEntries(rd)) {
      const r = await readJson<{ refusal?: GuardRefusal }>(vscode.Uri.joinPath(rd, name));
      if (r?.refusal) {
        out.push(r.refusal);
      }
    }
    return out;
  }

  private async codeTouched(root: vscode.Uri, dir: vscode.Uri) {
    const byRepo = new Map<string, Set<string>>();
    const walk = async (u: vscode.Uri, depth: number) => {
      for (const [name, type] of await dirEntries(u)) {
        const child = vscode.Uri.joinPath(u, name);
        if (type === vscode.FileType.Directory && depth < 3 && !name.startsWith('.')) {
          await walk(child, depth + 1);
        } else if (name === 'source-manifest.json') {
          const m = await readJson<{ writes?: { repo?: string; path?: string }[] }>(child);
          for (const w of m?.writes ?? []) {
            if (w.repo && w.path) {
              if (!byRepo.has(w.repo)) {
                byRepo.set(w.repo, new Set());
              }
              byRepo.get(w.repo)?.add(w.path);
            }
          }
        }
      }
    };
    await walk(vscode.Uri.joinPath(dir, 'construction'), 0);
    return Promise.all(
      [...byRepo.entries()].map(async ([repo, files]) => {
        const repoDir = path.join(root.fsPath, repo);
        const [branch, status] = await Promise.all([
          git(repoDir, ['branch', '--show-current']),
          git(repoDir, ['status', '--porcelain']),
        ]);
        return {
          repo,
          files: [...files].sort(),
          branch,
          uncommitted: status === undefined ? undefined : status.split('\n').filter(Boolean).length,
        };
      })
    );
  }

  async refresh(): Promise<void> {
    const root = this.root;
    if (!root) {
      return;
    }
    try {
      this.panel.webview.html = await this.build(root);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.output.appendLine(`[intent] refresh failed: ${msg}`);
      this.panel.webview.html = this.page(`<p class="muted">Could not read this intent: ${esc(msg)}</p>`);
    }
  }

  private async build(root: vscode.Uri): Promise<string> {
    const dir = vscode.Uri.joinPath(root, ...this.intent.directory.split('/'));
    const stateUri = vscode.Uri.joinPath(dir, 'aidlc-state.md');
    const stateText = await readText(stateUri);
    if (stateText === undefined) {
      return this.page(`<h1>${esc(this.intent.label)}</h1><p class="muted">No <code>aidlc-state.md</code> in <code>${esc(this.intent.directory)}</code>. The workflow may not have started, or the records are on another branch.</p>`);
    }
    const state = await new StateParser().parseStateFile(stateUri);
    const fields = boldFields(stateText);
    // Same resolution as the rest of Studio: the active-intent pointer (machine-
    // local, gitignored), else the newest intent with a state file.
    const activeState = await new StateParser().findActiveState(root);
    const isActive = !!activeState && path.dirname(activeState.fsPath) === dir.fsPath;

    const [description, directive, refusals, events, agent] = await Promise.all([
      readJson<unknown>(vscode.Uri.joinPath(dir, 'project-description.json')),
      readJson<DirectiveInfo>(vscode.Uri.joinPath(dir, '.aidlc-engine', 'active-directive.json')),
      this.refusals(dir),
      this.auditEvents(dir),
      isActive ? this.bridge.describe(root) : Promise.resolve(undefined),
    ]);

    const stages: Stage[] = state?.stages ?? [];
    const inScope = stages.filter((s) => s.skipReason !== SCOPE_SKIP_REASON);
    const slugs = new Set(stages.map((s) => s.slug).filter((s): s is string => !!s));
    const docs = await this.stageDocs(dir, slugs);
    const code = await this.codeTouched(root, dir);

    // Questions: open counts, and a Plan Approval with no receipt yet.
    const openQuestions: { stage: string; open: number }[] = [];
    let planApprovalPending: string | undefined;
    for (const d of docs) {
      for (const f of d.files.filter((x) => x.name.endsWith('-questions.md'))) {
        const parsed = parseQuestions((await readText(vscode.Uri.joinPath(root, ...f.relPath.split('/')))) ?? '');
        const regular = parsed.sections.filter((s) => !s.checkpoint);
        openQuestions.push({ stage: d.stage, open: regular.filter((s) => !s.answered).length });
        const cp = parsed.sections.find((s) => s.checkpoint);
        const st = stages.find((s) => s.slug === d.stage)?.status;
        if (cp && (st === 'active' || st === 'revised')) {
          // The receipt is machine-local; the audit (committed) also records it,
          // so a teammate's clone does not report a recorded approval as pending.
          const started = events.filter((e) => e.event === 'STAGE_STARTED' && e.fields.Stage === d.stage).map((e) => e.timestamp).sort().pop() ?? '';
          const audited = events.some((e) => e.event === 'PLAN_APPROVAL_RECORDED' && e.fields.Stage === d.stage && e.timestamp >= started);
          if (!audited && !(await planApprovalReceiptChoice(root, cp.checkpointFingerprint))) {
            planApprovalPending = d.stage;
          }
        }
      }
    }

    const gate = stages.find((s) => s.status === 'awaiting-approval');
    const wait = describeWait({
      status: fields.Status,
      currentStage: fields['Current Stage'],
      gateStage: gate?.slug,
      gateSince: gate?.slug ? waitingSince(events, gate.slug) : undefined,
      directive,
      refusals,
      openQuestions,
      planApprovalPending,
      agentStatus: agent?.status,
      isActive,
    });

    const desc = typeof description === 'string' ? description : fields.Project ?? this.intent.label;
    const total = Number(fields['Total Stages']) || inScope.length;
    const completed = Number(fields.Completed) || inScope.filter((s) => s.status === 'completed').length;
    const pct = total ? Math.round((completed / total) * 100) : 0;
    const groups = groupTimeline(events);

    const html: string[] = [];

    // Header
    html.push(`<header>
      <div class="row"><h1>${esc(this.intent.label)}</h1>
        ${isActive ? '<span class="pill ok">active intent</span>' : '<button data-action="switch" class="secondary">Switch to this intent</button>'}
        <button data-action="refresh" class="secondary push">Reload</button></div>
      <p class="desc">${esc(desc)}</p>
      <dl class="facts">
        ${[
          ['Scope', fields.Scope],
          ['Depth', fields.Depth],
          ['Guard policy', fields['Guard Policy']],
          ['Project type', fields['Project Type']],
          ['Started', when(fields['Start Date'])],
          ['Last update', fields['Last Updated'] ? `${when(fields['Last Updated'])} (${ago(fields['Last Updated'])})` : ''],
          ['Folder', this.intent.directory],
        ].filter(([, v]) => v).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
      </dl>
    </header>`);

    // What the workflow waits for
    const waitClass = { blocked: 'err', approval: 'warn', 'plan-approval': 'warn', questions: 'warn', working: 'busy', idle: 'muted', done: 'ok' }[wait.kind];
    const actions: string[] = [];
    if (isActive && (wait.kind === 'approval' || wait.kind === 'plan-approval') && wait.stage) {
      actions.push(`<button data-action="questions" data-stage="${esc(wait.stage)}" data-review="${wait.kind === 'approval'}">Review in AIDLC Questions</button>`);
    }
    if (isActive && wait.kind === 'questions' && wait.stage) {
      actions.push(`<button data-action="questions" data-stage="${esc(wait.stage)}">Answer in AIDLC Questions</button>`);
    }
    html.push(`<section class="wait ${waitClass}" aria-labelledby="wait-h">
      <h2 id="wait-h">${esc(wait.title)}</h2>
      ${wait.since ? `<p class="muted">Waiting since ${esc(when(wait.since))} (${esc(ago(wait.since))})</p>` : ''}
      ${wait.detail ? `<p>${esc(wait.detail)}</p>` : ''}
      ${wait.options?.length ? `<p class="muted">Ways out the engine offers:</p><ul>${wait.options.map((o) => `<li>${esc(o.text)}${o.needsYou ? ' <span class="pill warn">needs you</span>' : ''}</li>`).join('')}</ul>` : ''}
      ${agent && isActive ? `<p class="muted">Agent: ${esc({ idle: 'idle', in_progress: 'working', failed: 'last turn failed', unknown: 'status unknown' }[agent.status])}</p>` : ''}
      ${actions.length ? `<div class="row">${actions.join('')}</div>` : ''}
    </section>`);

    // Stage grid
    const phases = [0, 1, 2, 3, 4]
      .map((p) => ({ p, stages: inScope.filter((s) => s.phase === p) }))
      .filter((x) => x.stages.length);
    const outOfScope = stages.length - inScope.length;
    html.push(`<section aria-labelledby="stages-h">
      <div class="row"><h2 id="stages-h">Stages</h2>
        <span class="progress" title="${completed} of ${total} stages in scope"><span class="bar"><span class="fill" style="width:${pct}%"></span></span>${completed}/${total}</span></div>
      <div class="phases">${phases.map(({ p, stages: ss }) => `<div class="phase"><h3>${esc(PHASE_LABEL[p])}</h3><ol>${ss.map((s) => {
        const hasQ = docs.some((d) => d.stage === s.slug && d.files.some((f) => f.name.endsWith('-questions.md')));
        const label = `${esc(s.id)} ${esc(s.name)}`;
        const clickable = isActive && hasQ && s.slug;
        return `<li class="st ${esc(s.status)}">${clickable
          ? `<button class="linkish" data-action="questions" data-stage="${esc(s.slug)}" title="Open its questions">${label}</button>`
          : `<span>${label}</span>`}<span class="st-label">${esc(STATUS_LABEL[s.status] ?? s.status)}</span></li>`;
      }).join('')}</ol></div>`).join('')}</div>
      ${outOfScope ? `<p class="muted small">${outOfScope} stages are outside this scope and not shown.</p>` : ''}
    </section>`);

    // Code
    if (code.length) {
      html.push(`<section aria-labelledby="code-h"><h2 id="code-h">Code written</h2>${code.map((c) => `
        <details><summary><strong>${esc(c.repo)}</strong>${c.branch ? ` · branch <code>${esc(c.branch)}</code>` : ''}${c.uncommitted !== undefined ? ` · ${c.uncommitted} uncommitted change${c.uncommitted === 1 ? '' : 's'}` : ' · repo not found here'} · ${c.files.length} files</summary>
        <ul>${c.files.map((f) => `<li><button class="linkish" data-action="open" data-path="${esc(`${c.repo}/${f}`)}">${esc(f)}</button></li>`).join('')}</ul></details>`).join('')}
        <p class="muted small">From the stages' <code>source-manifest.json</code>; branch and changes read from each repo's git.</p></section>`);
    }

    // Documents
    if (docs.length) {
      const order = new Map(stages.map((s, i) => [s.slug, i]));
      docs.sort((a, b) => (order.get(a.stage) ?? 99) - (order.get(b.stage) ?? 99) || (a.unit ?? '').localeCompare(b.unit ?? ''));
      html.push(`<section aria-labelledby="docs-h"><h2 id="docs-h">Documents</h2>${docs.map((d) => {
        const s = stages.find((x) => x.slug === d.stage);
        return `<details><summary>${esc(s ? `${s.id} ${s.name}` : d.stage)}${d.unit ? ` · unit ${esc(d.unit)}` : ''} · ${d.files.length} file${d.files.length === 1 ? '' : 's'}</summary><ul>${d.files.map((f) =>
          `<li><button class="linkish" data-action="open" data-path="${esc(f.relPath)}">${esc(f.name)}</button></li>`).join('')}</ul></details>`;
      }).join('')}</section>`);
    }

    // Timeline, grouped by stage run (newest first; the latest run is open).
    const OUTCOME_LABEL: Record<string, [string, string]> = {
      approved: ['approved', 'ok'], completed: ['completed', 'ok'], 'awaiting-approval': ['awaiting approval', 'warn'],
      skipped: ['skipped', 'muted'], 'changes-requested': ['changes requested', 'warn'], 'in-progress': ['in progress', 'busy'],
    };
    const bySlug = new Map(stages.map((s) => [s.slug, s]));
    const span = (a: string, b: string) => {
      const same = a.slice(0, 10) === b.slice(0, 10);
      const end = new Date(b);
      const endText = same && !Number.isNaN(end.getTime())
        ? end.toLocaleTimeString(undefined, { timeStyle: 'short' })
        : when(b);
      return a === b ? when(a) : `${when(a)} → ${endText}`;
    };
    html.push(`<section aria-labelledby="tl-h"><h2 id="tl-h">Timeline</h2>
      ${groups.length ? groups.map((g, i) => {
        const s = g.stage ? bySlug.get(g.stage) : undefined;
        const phase = s ? PHASE_LABEL[s.phase] : '';
        const title = g.stage ? `${phase ? `${esc(phase)} › ` : ''}${esc(s ? `${s.id} ${s.name}` : g.stage)}` : 'Workflow';
        const [olabel, ocls] = g.outcome ? OUTCOME_LABEL[g.outcome] : ['', ''];
        return `<details class="tl-group" ${i === 0 ? 'open' : ''}><summary>
          <span class="tl-title">${title}</span>
          ${olabel ? `<span class="pill ${ocls}">${esc(olabel)}</span>` : ''}
          <span class="muted small">${esc(span(g.start, g.end))} · ${g.entries.length} event${g.entries.length === 1 ? '' : 's'}</span>
        </summary><ol class="timeline">${g.entries.map((t) =>
          `<li class="tl ${t.kind}"><time datetime="${esc(t.timestamp)}">${esc(when(t.timestamp))}</time><span>${esc(t.text)}</span></li>`).join('')}</ol></details>`;
      }).join('') : '<p class="muted">No events recorded.</p>'}
      <p class="muted small">Grouped by stage; a stage reopened later gets its own group. The full trail is in <code>audit/</code>.</p>
    </section>`);

    return this.page(html.join('\n'));
  }

  private page(body: string): string {
    const nonce = randomBytes(16).toString('base64');
    const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AIDLC Intent</title><style>${CSS}</style></head>
<body><main>${body}</main>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-action]');
  if (!b) return;
  const a = b.dataset.action;
  if (a === 'refresh') vscode.postMessage({ type: 'refresh' });
  else if (a === 'switch') vscode.postMessage({ type: 'switch' });
  else if (a === 'open') vscode.postMessage({ type: 'openFile', relPath: b.dataset.path });
  else if (a === 'questions') vscode.postMessage({ type: 'openQuestions', stage: b.dataset.stage, review: b.dataset.review === 'true' });
});
</script></body></html>`;
  }
}

const CSS = `
:root { --border: var(--vscode-panel-border, rgba(128,128,128,.35)); --muted: var(--vscode-descriptionForeground);
  --ok: var(--vscode-testing-iconPassed, #3fb950); --warn: var(--vscode-editorWarning-foreground, #d29922);
  --err: var(--vscode-editorError-foreground, #f85149); --accent: var(--vscode-focusBorder, #3794ff); }
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground);
  background: var(--vscode-editor-background); margin: 0; padding: 16px 24px 48px; line-height: 1.5; }
main { max-width: 980px; margin: 0 auto; }
h1 { font-size: 1.4em; margin: 0; } h2 { font-size: 1.15em; margin: 0 0 8px; } h3 { font-size: .95em; margin: 0 0 6px; color: var(--muted); }
section { border: 1px solid var(--border); border-radius: 6px; padding: 12px 16px; margin: 0 0 14px; }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } .push { margin-left: auto; }
.desc { margin: 6px 0 10px; } .muted { color: var(--muted); } .small { font-size: .9em; }
.facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 6px 16px; margin: 0 0 14px; }
.facts dt { color: var(--muted); font-size: .85em; } .facts dd { margin: 0; overflow-wrap: anywhere; }
.pill { display: inline-block; padding: 0 8px; border-radius: 10px; font-size: .85em; border: 1px solid var(--border); }
.pill.ok { color: var(--ok); border-color: var(--ok); } .pill.warn { color: var(--warn); border-color: var(--warn); }
.wait { border-left: 4px solid var(--border); } .wait.err { border-left-color: var(--err); } .wait.warn { border-left-color: var(--warn); }
.wait.ok { border-left-color: var(--ok); } .wait.busy { border-left-color: var(--accent); }
.wait ul { margin: 4px 0 8px; }
button { font: inherit; cursor: pointer; border: 1px solid transparent; border-radius: 3px; padding: 4px 12px;
  color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.linkish { background: none; color: var(--vscode-textLink-foreground); padding: 0; text-align: left; }
button.linkish:hover { text-decoration: underline; background: none; }
:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
.progress { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; color: var(--muted); }
.bar { display: inline-block; width: 140px; height: 6px; border-radius: 3px; background: var(--border); overflow: hidden; }
.fill { display: block; height: 100%; background: var(--accent); }
.phases { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.phases ol { list-style: none; margin: 0; padding: 0; }
.st { display: flex; justify-content: space-between; gap: 8px; padding: 3px 8px; border-left: 3px solid var(--border); margin-bottom: 3px; }
.st-label { color: var(--muted); font-size: .85em; white-space: nowrap; }
.st.completed { border-left-color: var(--ok); } .st.active, .st.revised { border-left-color: var(--accent); font-weight: 600; }
.st.awaiting-approval { border-left-color: var(--warn); font-weight: 600; } .st.skipped { opacity: .65; border-left-style: dashed; }
details { margin: 4px 0; } summary { cursor: pointer; } details ul { margin: 4px 0 6px; }
.timeline { list-style: none; margin: 0; padding: 0; }
.tl { display: grid; grid-template-columns: 170px 1fr; gap: 10px; padding: 3px 0 3px 8px; border-left: 3px solid var(--border); margin-bottom: 2px; }
.tl time { color: var(--muted); font-size: .9em; } .tl.gate { border-left-color: var(--warn); } .tl.stage { border-left-color: var(--accent); }
.tl.answer, .tl.decision { border-left-color: var(--ok); } .tl.problem { border-left-color: var(--err); }
.tl-group { border-top: 1px solid var(--border); padding: 6px 0; margin: 0; }
.tl-group > summary { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.tl-group[open] > summary { margin-bottom: 6px; } .tl-title { font-weight: 600; }
.pill.busy { color: var(--accent); border-color: var(--accent); } .pill.muted { color: var(--muted); }
code { font-family: var(--vscode-editor-font-family); }
`;
