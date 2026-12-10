import * as vscode from 'vscode';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { StateManager } from '../services/stateManager';
import { ChatBridge, AgentInfo } from '../services/chatBridge';
import { parseQuestions, QuestionSection } from '../services/questionsParser';
import { continuePrompt, discussPrompt, missingQuestionPrompt } from '../services/questionsPrompts';
import { AnswerValue, ArtifactView, DiscussKind, DocView, DraftState, FromPage, GateAction, ReviewView, SectionView, ToPage } from '../types/questionsProtocol';
import { Draft, evaluateDraft, mergeDrafts, questionFingerprint } from '../services/questionsDrafts';
import { Stage } from '../types';
import { openGate, parseStateHeader, phaseProgress, pickDefaultFile, readOnlyReason, StateHeader, stageStatus, stagesInScope } from '../services/questionsStatus';
import { activeIntentDir, findStageArtifacts, listQuestionFiles, readText, toRel } from '../services/intentFiles';
import { planApprovalChallenge, planApprovalReceiptChoice } from '../services/planApproval';

/**
 * "AIDLC Questions" editor tab: renders the active intent's `*-questions.md`
 * files as forms, writes answers back into the `[Answer]:` lines, and sends
 * follow-up prompts (ask / challenge / missing question / continue) to the
 * chat that runs the workflow.
 *
 * Safety rules:
 * - only `[Answer]:` lines the person edited are rewritten;
 * - a save is refused when the file changed on disk since it was rendered;
 * - no file write while the agent is mid-turn (it may rewrite the file);
 * - files of stages that are not in progress are read-only.
 */

const AGENT_POLL_MS = 2000;
const DRAFTS_KEY = 'amadeus-aidlc.questions.drafts';

export interface QuestionsTarget {
  uri?: vscode.Uri;
  stageSlug?: string;
  /** Open on the stage waiting for approval (Stages panel approve/review icons). */
  review?: boolean;
}

const MAX_RENDER_BYTES = 300 * 1024;

type InboundMessage = FromPage;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class QuestionsPanel {
  static current: QuestionsPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private selected: string | undefined;
  /** Hash of the selected file's content as last rendered. */
  private renderedHash: string | undefined;
  private readOnlyReason: string | undefined;
  /** File whose questions are on screen (re-render only when its content changes). */
  private renderedFile: string | undefined;
  /** Fingerprint and answer of each question as last shown, for new drafts. */
  private renderedBase = new Map<string, { fp: string; raw: string }>();
  /** relPath -> question key -> unsaved draft. Persisted in workspace state. */
  private drafts: Record<string, Record<string, Draft>> = {};
  private flushTimer: NodeJS.Timeout | undefined;
  private flushing = false;
  /** Where drafts survive a reload; set by the extension at activation. */
  static storage: vscode.Memento | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private agentTimer: NodeJS.Timeout | undefined;
  private lastAgent: AgentInfo | undefined;
  private pendingNotice: string | undefined;
  /** Slug of the stage whose approval gate was open at the last refresh. */
  private gateStage: string | undefined;
  private scrollToTop = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly stateManager: StateManager,
    private readonly bridge: ChatBridge,
    private readonly output: vscode.OutputChannel
  ) {
    this.drafts = QuestionsPanel.storage?.get<Record<string, Record<string, Draft>>>(DRAFTS_KEY) ?? {};
    this.panel.webview.html = this.shell();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m: InboundMessage) => this.onMessage(m), null, this.disposables);
    this.panel.onDidChangeViewState(() => {
      if (this.panel.visible) {
        this.scheduleRefresh();
      }
    }, null, this.disposables);
    // The chat session record lives outside the workspace, so file watchers do not
    // see it: poll the agent status while the tab is visible.
    this.agentTimer = setInterval(() => void this.pollAgent(), AGENT_POLL_MS);
  }

  /**
   * Opens (or reveals) the tab. With a stage target, shows that stage's
   * questions; returns false when the stage has no questions file.
   */
  static async show(
    extensionUri: vscode.Uri,
    stateManager: StateManager,
    bridge: ChatBridge,
    output: vscode.OutputChannel,
    target: QuestionsTarget = {}
  ): Promise<boolean> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    let selected: string | undefined;
    if (root && target.uri) {
      selected = toRel(root, target.uri);
    } else if (root && target.stageSlug) {
      const dir = await activeIntentDir(root);
      const files = dir ? await listQuestionFiles(root, dir, output) : [];
      const match = files.find((f) => f.stage === target.stageSlug);
      if (match) {
        selected = match.relPath;
      } else if (!target.review) {
        return false;
      }
    }

    if (QuestionsPanel.current) {
      // Reveal where the tab already is, and take focus so the click visibly does something.
      QuestionsPanel.current.panel.reveal(QuestionsPanel.current.panel.viewColumn, false);
    } else {
      const panel = vscode.window.createWebviewPanel(
        'amadeus-aidlc.questions',
        'AIDLC Questions',
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources', 'questions'), vscode.Uri.joinPath(extensionUri, 'out', 'web', 'webview')],
        }
      );
      panel.iconPath = new vscode.ThemeIcon('comment-discussion');
      QuestionsPanel.current = new QuestionsPanel(panel, extensionUri, stateManager, bridge, output);
    }
    const self = QuestionsPanel.current;
    if (selected && selected !== self.selected) {
      // Drafts are kept per file, so switching loses nothing.
      self.selected = selected;
      self.renderedFile = undefined;
      self.scrollToTop = true;
    }
    if (target.review) {
      self.scrollToTop = true;
    } else if (target.stageSlug) {
      self.pendingNotice = `Showing the questions of ${target.stageSlug}.`;
    }
    self.scheduleRefresh();
    return true;
  }

  /** Called by file watchers (questions files, state, active-intent). */
  static notifyChanged(): void {
    QuestionsPanel.current?.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    // Debounce: the agent often writes a file several times in a row.
    this.refreshTimer = setTimeout(() => void this.refresh(), 300);
  }

  private dispose(): void {
    QuestionsPanel.current = undefined;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    if (this.agentTimer) {
      clearInterval(this.agentTimer);
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    this.disposables.forEach((d) => d.dispose());
  }

  private async pollAgent(): Promise<void> {
    const root = this.root;
    if (!root || !this.panel.visible) {
      return;
    }
    const agent = await this.bridge.describe(root);
    const prev = this.lastAgent;
    if (!prev || prev.status !== agent.status || prev.mode !== agent.mode || prev.sessionId !== agent.sessionId) {
      this.lastAgent = agent;
      this.post({ type: 'agent', agent });
      if (prev?.status === 'in_progress' && agent.status !== 'in_progress') {
        // The agent's turn just ended: it may have edited the questions, and
        // drafts held back while it worked can be saved now.
        this.scheduleRefresh();
        this.scheduleFlush();
      }
    }
  }

  // ───────────────────────── data ─────────────────────────

  private get root(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  private async currentStatus(dir: vscode.Uri): Promise<StateHeader> {
    try {
      return parseStateHeader(await readText(vscode.Uri.joinPath(dir, 'aidlc-state.md')));
    } catch {
      return {};
    }
  }

  private async md(text: string): Promise<string> {
    if (!text.trim()) {
      return '';
    }
    try {
      const html = await vscode.commands.executeCommand<string>('markdown.api.render', text);
      if (typeof html === 'string') {
        return html;
      }
    } catch {
      // fall through to escaped text
    }
    return `<pre>${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string)}</pre>`;
  }

  private async mdInline(text: string): Promise<string> {
    return (await this.md(text)).trim().replace(/^<p>([\s\S]*)<\/p>$/, '$1');
  }

  private async review(root: vscode.Uri, dir: vscode.Uri, gate: Stage, next?: string): Promise<ReviewView> {
    const slug = gate.slug as string;
    return {
      stage: slug,
      stageName: gate.name,
      next,
      artifacts: await this.stageDocuments(root, dir, slug),
      // Code Generation's Plan Approval matches exact labels only (anti-forgery).
      exactLabels: slug === 'code-generation',
    };
  }

  /** Renders the documents a stage wrote to its folder (questions files excluded). */
  private async stageDocuments(root: vscode.Uri, dir: vscode.Uri, slug: string): Promise<ArtifactView[]> {
    return Promise.all(
      (await findStageArtifacts(dir, slug)).map(async (uri) => {
        const name = path.basename(uri.fsPath);
        let html: string | null = null;
        let note: string | undefined;
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if (!/\.md$/i.test(name)) {
            note = 'Not a markdown document: open it to review.';
          } else if (stat.size > MAX_RENDER_BYTES) {
            note = 'Large document: open it to review.';
          } else {
            html = await this.md(await readText(uri));
          }
        } catch {
          note = 'Could not read this file.';
        }
        return { relPath: toRel(root, uri), name, html, note };
      })
    );
  }

  private async section(s: QuestionSection): Promise<SectionView> {
    return {
      key: s.key,
      kind: s.kind,
      number: s.number,
      trade: s.trade,
      titleHtml: await this.mdInline(s.title),
      bodyHtml: await this.md(s.body),
      notesHtml: await this.md(s.notes),
      multi: s.multiSelect,
      options: await Promise.all(
        s.options.map(async (o) => ({
          letter: o.letter,
          label: o.text,
          html: await this.mdInline(o.text),
          isOther: o.isOther,
        }))
      ),
      answered: s.answered,
      answer: {
        raw: s.answer.raw,
        letters: s.kind === 'confirmation' && s.answer.label ? [s.answer.label] : s.answer.letters,
        other: s.answer.otherText,
        comment: s.answer.comment ?? '',
      },
      checkpoint: s.checkpoint,
    };
  }

  async refresh(): Promise<void> {
    const root = this.root;
    if (!root) {
      this.post({ type: 'empty', message: 'Open an AI-DLC workspace folder to see its questions.' });
      return;
    }
    try {
      const [dir, state, agent] = await Promise.all([
        activeIntentDir(root),
        this.stateManager.getCurrentState(),
        this.bridge.describe(root),
      ]);
      this.lastAgent = agent;
      if (!dir) {
        this.post({ type: 'empty', message: 'No active AI-DLC intent in this workspace.', agent });
        return;
      }
      const [files, st] = await Promise.all([listQuestionFiles(root, dir, this.output), this.currentStatus(dir)]);
      const gate = openGate(state);
      const review = gate ? await this.review(root, dir, gate, st.next) : null;
      this.gateStage = gate?.slug;
      if (!this.selected || !files.some((f) => f.relPath === this.selected)) {
        this.selected = pickDefaultFile(files, gate?.slug ?? st.stage);
      }
      const scoped = stagesInScope(state);
      const header = {
        workspace: path.basename(root.fsPath),
        intent: path.basename(dir.fsPath),
        scope: state?.intent.scope,
        currentStage: st.stage,
        status: st.status,
        completed: st.completed ?? scoped.filter((s) => s.status === 'completed').length,
        total: st.total ?? scoped.length,
        phases: phaseProgress(state),
      };
      const fileList = files.map((f) => {
        const status = stageStatus(state, f.stage);
        return {
          relPath: f.relPath,
          stage: f.stage,
          open: f.open,
          total: f.total,
          readOnly: !!readOnlyReason(f.stage, status, st.stage),
          current: f.stage === st.stage,
        };
      });
      const file = files.find((f) => f.relPath === this.selected);
      if (!file) {
        this.post({ type: 'render', header, files: fileList, agent, doc: null, review });
        return;
      }
      const text = await readText(file.uri);
      const hash = sha(text);
      this.readOnlyReason = readOnlyReason(file.stage, stageStatus(state, file.stage), st.stage);
      if (this.renderedFile === file.relPath && this.renderedHash === hash) {
        // Same content as on screen (often our own autosave): refresh only the
        // header, so what the person is typing is never redrawn.
        this.post({ type: 'meta', header, files: fileList, agent, review });
        return;
      }
      const parsed = parseQuestions(text);
      // Drafts are re-applied on top of the new content, question by question.
      const fileDrafts = this.drafts[file.relPath] ?? {};
      const conflicts: Record<string, DraftState> = {};
      for (const [key, d] of Object.entries(fileDrafts)) {
        const st2 = evaluateDraft(d, parsed.sections.find((x) => x.key === key));
        if (st2 !== 'ok') {
          conflicts[key] = st2;
        }
        if (st2 === 'deleted') {
          // Reported once on this render, then dropped.
          delete fileDrafts[key];
        }
      }
      this.persistDrafts();
      this.renderedBase = new Map(parsed.sections.map((x) => [x.key, { fp: questionFingerprint(x), raw: x.answer.raw }]));
      const cp = parsed.sections.find((s) => s.checkpoint);
      const [challenge, certified, planDocs] = cp
        ? await Promise.all([
          planApprovalChallenge(root, agent.sessionId, file.relPath),
          planApprovalReceiptChoice(root, cp.checkpointFingerprint),
          this.stageDocuments(root, dir, file.stage),
        ])
        : [undefined, undefined, []];
      const doc: DocView = {
        relPath: file.relPath,
        stage: file.stage,
        readOnly: this.readOnlyReason,
        // True once the agent has shown the Plan Approval in the chat.
        checkpointReady: !!challenge && !certified,
        // The choice the engine recorded for this exact plan, if any.
        checkpointChoice: certified,
        // The plan documents the approval covers.
        checkpointDocs: planDocs,
        preambleHtml: await this.md(parsed.preamble),
        sections: await Promise.all(parsed.sections.map((s) => this.section(s))),
        interstitials: await Promise.all(
          parsed.interstitials.map(async (i) => ({ afterKey: i.afterKey, html: await this.md(i.markdown) }))
        ),
        openCount: parsed.openCount,
        nextNumber: Math.max(0, ...parsed.sections.map((s) => s.number ?? 0)) + 1,
        drafts: Object.fromEntries(Object.entries(fileDrafts).map(([k, d]) => [k, { letters: d.letters, other: d.other, comment: d.comment }])),
        conflicts,
        removedDrafts: Object.entries(conflicts).filter(([, v]) => v === 'deleted').map(([k]) => k),
      };
      this.renderedHash = hash;
      this.renderedFile = file.relPath;
      if (Object.keys(fileDrafts).length) {
        this.scheduleFlush();
      }
      this.post({ type: 'render', header, files: fileList, agent, doc, review, scrollTop: this.scrollToTop });
      this.scrollToTop = false;
      if (this.pendingNotice) {
        this.toast(this.pendingNotice);
        this.pendingNotice = undefined;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.output.appendLine(`[questions] refresh failed: ${msg}`);
      this.post({ type: 'empty', message: `Could not load questions: ${msg}` });
    }
  }

  private post(message: ToPage): void {
    void this.panel.webview.postMessage(message);
  }

  private toast(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.post({ type: 'toast', text, level });
  }

  // ───────────────────────── actions ─────────────────────────

  private selectedUri(): vscode.Uri | undefined {
    return this.root && this.selected ? vscode.Uri.joinPath(this.root, ...this.selected.split('/')) : undefined;
  }

  private async onMessage(m: InboundMessage): Promise<void> {
    switch (m.type) {
      case 'ready':
      case 'refresh':
        this.renderedFile = undefined;
        await this.refresh();
        return;
      case 'selectFile':
        this.selected = m.relPath;
        this.renderedFile = undefined;
        await this.refresh();
        return;
      case 'openFile': {
        const uri = this.selectedUri();
        if (uri) {
          await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
        }
        return;
      }
      case 'drafts':
        this.updateDrafts(m.relPath, m.values);
        return;
      case 'resolve':
        await this.resolveConflict(m.key, m.action);
        return;
      case 'continue':
        await this.continueWorkflow();
        return;
      case 'discuss':
        await this.discuss(m.kind, m.key, m.text);
        return;
      case 'missing':
        await this.missing(m.text);
        return;
      case 'gate':
        await this.gateReply(m.action, m.text);
        return;
      case 'checkpoint':
        await this.checkpointReply(m.key, m.choice);
        return;
      case 'openArtifact': {
        // Only paths inside the workspace, as listed by the panel itself.
        if (this.root && !m.relPath.split('/').includes('..')) {
          const uri = vscode.Uri.joinPath(this.root, ...m.relPath.split('/'));
          await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
        }
        return;
      }
    }
  }

  /**
   * Answers a protected checkpoint (Plan Approval). The engine records the
   * choice from the chat message itself, matched against the offered labels,
   * so the whole message must be exactly the label: no prefix, no file write.
   */
  private async checkpointReply(key: string, choice: string): Promise<void> {
    const root = this.root;
    const uri = this.selectedUri();
    if (!root || !uri || !this.selected || this.readOnlyReason) {
      return;
    }
    const section = parseQuestions(await readText(uri)).sections.find((s) => s.key === key && s.checkpoint);
    const label = section?.options.find((o) => o.text === choice)?.text;
    if (!section || !label) {
      this.toast('This approval is no longer in the file. Reload.', 'error');
      return;
    }
    const agent = await this.bridge.describe(root);
    if (agent.status === 'in_progress') {
      this.toast('The agent is still working; it is not waiting for this approval yet.', 'warn');
      return;
    }
    const certified = await planApprovalReceiptChoice(root, section.checkpointFingerprint);
    if (certified) {
      this.toast(`This plan already has a recorded answer: ${certified}.`, 'warn');
      return;
    }
    const challenge = await planApprovalChallenge(root, agent.sessionId, this.selected);
    if (!challenge?.options?.includes(label)) {
      this.toast('The agent has not shown this approval in the chat yet, so a reply would not count. Wait for it, then try again.', 'warn');
      return;
    }
    if (/^approve/i.test(label)) {
      const ok = await vscode.window.showWarningMessage(
        `${label}?`,
        { modal: true, detail: 'The agent starts changing source code according to this plan.' },
        label
      );
      if (ok !== label) {
        return;
      }
    }
    this.output.appendLine(`[questions] checkpoint reply for ${key}: ${label}`);
    await this.deliver(label, /^approve/i.test(label)
      ? 'Plan approval sent.'
      : 'Change request sent. The agent will ask what to change.');
  }

  /**
   * Replies to the open stage gate. "Approve" and "Request changes" are sent as
   * the bare labels the engine matches ("request changes" with no paraphrase);
   * feedback goes on the following lines.
   */
  private async gateReply(action: GateAction, text: string): Promise<void> {
    const root = this.root;
    if (!root) {
      return;
    }
    // Re-check against disk: the gate may have closed since the page rendered.
    const gate = openGate(await this.stateManager.getCurrentState());
    if (!gate?.slug || gate.slug !== this.gateStage) {
      this.toast('No approval is pending for this stage any more. Reloading.', 'warn');
      await this.refresh();
      return;
    }
    const agent = await this.bridge.describe(root);
    if (agent.status === 'in_progress') {
      this.toast('The agent is still working; it is not waiting for your approval yet.', 'warn');
      return;
    }
    const feedback = text.trim();
    let prompt: string;
    if (action === 'approve') {
      const dir = await activeIntentDir(root);
      const next = dir ? (await this.currentStatus(dir)).next : undefined;
      const choice = await vscode.window.showWarningMessage(
        `Approve ${gate.name}?`,
        {
          modal: true,
          detail: `The workflow moves on${next ? ` to ${next}` : ''}. The stage's documents and answers become the approved input for later stages.`,
        },
        'Approve'
      );
      if (choice !== 'Approve') {
        return;
      }
      prompt = feedback ? `Approve\n\n${feedback}` : 'Approve';
    } else if (action === 'changes') {
      if (!feedback) {
        this.toast('Describe what should change first.', 'warn');
        return;
      }
      prompt = `Request changes\n\n${feedback}`;
    } else {
      if (!feedback) {
        this.toast('Write your reply first.', 'warn');
        return;
      }
      prompt = feedback;
    }
    this.output.appendLine(`[questions] gate reply for ${gate.slug}: ${action}`);
    await this.deliver(prompt, action === 'approve' ? `${gate.name} approval sent.` : 'Reply sent to the agent.');
    this.post({ type: 'gateSent' });
  }

  // ───────────────────────── drafts and autosave ─────────────────────────

  private persistDrafts(): void {
    for (const [file, d] of Object.entries(this.drafts)) {
      if (!Object.keys(d).length) {
        delete this.drafts[file];
      }
    }
    void QuestionsPanel.storage?.update(DRAFTS_KEY, this.drafts);
  }

  /** The page reports the questions whose form differs from the file (null: back to the file). */
  private updateDrafts(relPath: string, values: Record<string, AnswerValue | null>): void {
    if (relPath !== this.renderedFile) {
      return;
    }
    const fileDrafts = (this.drafts[relPath] ??= {});
    for (const [key, v] of Object.entries(values)) {
      if (v === null) {
        delete fileDrafts[key];
        continue;
      }
      const prev = fileDrafts[key];
      const base = this.renderedBase.get(key);
      if (!prev && !base) {
        continue;
      }
      fileDrafts[key] = {
        letters: v.letters, other: v.other, comment: v.comment,
        // A draft keeps the base it started from, so a later agent edit is detected.
        baseFp: prev?.baseFp ?? (base as { fp: string }).fp,
        baseRaw: prev?.baseRaw ?? (base as { raw: string }).raw,
        updatedAt: Date.now(),
      };
    }
    this.persistDrafts();
    this.scheduleFlush();
  }

  private scheduleFlush(delay = 700): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => void this.flush(), delay);
  }

  /**
   * Writes the selected file's drafts that still fit the file. Held back while
   * the agent works or the stage is not in progress. Returns true when no
   * draft is left for the file.
   */
  private async flush(): Promise<boolean> {
    const uri = this.selectedUri();
    const root = this.root;
    const relPath = this.selected;
    if (!uri || !root || !relPath) {
      return true;
    }
    const fileDrafts = this.drafts[relPath] ?? {};
    if (!Object.keys(fileDrafts).length) {
      return true;
    }
    if (this.readOnlyReason) {
      this.post({ type: 'saveStatus', state: 'readonly' });
      return false;
    }
    if (this.flushing) {
      this.scheduleFlush();
      return false;
    }
    this.flushing = true;
    try {
      const agent = await this.bridge.describe(root);
      if (agent.status === 'in_progress') {
        this.post({ type: 'saveStatus', state: 'paused' });
        return false;
      }
      const text = await readText(uri);
      const res = mergeDrafts(text, fileDrafts);
      if (res.written.length) {
        await vscode.workspace.fs.writeFile(uri, Buffer.from(res.text, 'utf-8'));
        this.output.appendLine(`[questions] autosaved ${res.written.join(', ')} to ${relPath}`);
      }
      const saved = [...res.written, ...res.settled];
      for (const key of saved) {
        delete fileDrafts[key];
      }
      this.persistDrafts();
      if (relPath === this.renderedFile && sha(text) === this.renderedHash) {
        // Our own write: keep the page as it is, just move its baseline.
        this.renderedHash = sha(res.text);
        const after = parseQuestions(res.text);
        for (const x of after.sections) {
          this.renderedBase.set(x.key, { fp: questionFingerprint(x), raw: x.answer.raw });
        }
      }
      const conflicts = Object.keys(res.conflicts).length;
      this.post({
        type: 'saveStatus',
        state: conflicts ? 'conflict' : 'saved',
        at: new Date().toISOString(),
        savedKeys: saved,
        conflicts: res.conflicts,
      });
      return conflicts === 0;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.output.appendLine(`[questions] autosave failed: ${msg}`);
      this.post({ type: 'saveStatus', state: 'error', message: msg });
      return false;
    } finally {
      this.flushing = false;
    }
  }

  /** "Keep mine": the draft now applies to the question as it is in the file. "Use the file's": drop it. */
  private async resolveConflict(key: string, action: 'keep' | 'useFile'): Promise<void> {
    const uri = this.selectedUri();
    const relPath = this.selected;
    const d = relPath ? this.drafts[relPath]?.[key] : undefined;
    if (!uri || !relPath || !d) {
      return;
    }
    if (action === 'useFile') {
      delete this.drafts[relPath][key];
    } else {
      const section = parseQuestions(await readText(uri)).sections.find((x) => x.key === key);
      if (!section) {
        delete this.drafts[relPath][key];
      } else {
        d.baseFp = questionFingerprint(section);
        d.baseRaw = section.answer.raw;
      }
    }
    this.persistDrafts();
    this.renderedFile = undefined;
    await this.refresh();
    if (action === 'keep') {
      await this.flush();
    }
  }

  /** Saves what is left, then tells the agent the answers are in the file. */
  private async continueWorkflow(): Promise<void> {
    const uri = this.selectedUri();
    const root = this.root;
    if (!uri || !root || !this.selected || this.readOnlyReason) {
      return;
    }
    const agent = await this.bridge.describe(root);
    if (agent.status === 'in_progress') {
      this.toast('The agent is working. Continue once it has finished its turn.', 'warn');
      return;
    }
    if (!(await this.flush())) {
      this.toast('Some answers could not be saved. Check the questions marked in the form.', 'error');
      return;
    }
    const doc = parseQuestions(await readText(uri));
    const regular = doc.sections.filter((x) => !x.checkpoint);
    const open = regular.filter((x) => !x.answered).map((x) => x.key);
    if (open.length) {
      this.toast(`Still open in the file: ${open.join(', ')}.`, 'warn');
      return;
    }
    await this.deliver(continuePrompt(this.selected, regular.map((x) => x.key), []), 'Answers are in the file; asked the agent to continue.');
  }

  private async discuss(kind: DiscussKind, key: string, text: string): Promise<void> {
    const uri = this.selectedUri();
    if (!uri || !this.selected || this.readOnlyReason) {
      return;
    }
    // Save first, so the agent sees the current answers.
    await this.flush();
    const doc = parseQuestions(await readText(uri));
    const s = doc.sections.find((x) => x.key === key);
    if (!s) {
      this.toast(`${key} is no longer in the file. Reload.`, 'error');
      return;
    }
    const label = kind === 'clarify' ? 'Question' : 'Challenge';
    await this.deliver(discussPrompt(kind, this.selected, { key, title: s.title }, text), `${label} about ${key} sent to the agent.`);
  }

  private async missing(text: string): Promise<void> {
    const uri = this.selectedUri();
    if (!uri || !this.selected || !text.trim() || this.readOnlyReason) {
      return;
    }
    await this.flush();
    const doc = parseQuestions(await readText(uri));
    const next = Math.max(0, ...doc.sections.map((s) => s.number ?? 0)) + 1;
    await this.deliver(missingQuestionPrompt(this.selected, next, text), 'Missing-question suggestion sent to the agent.');
  }

  private async deliver(prompt: string, okText: string): Promise<void> {
    const root = this.root;
    if (!root) {
      return;
    }
    // The bridge waits (cancellably) while the agent is mid-turn.
    const result = await this.bridge.send(root, prompt);
    if (result.mode === 'direct') {
      this.toast(okText);
    } else if (result.mode === 'prefill') {
      this.toast('The prompt is in the chat input: press Enter in the chat to send it.', 'warn');
    } else {
      this.toast(
        `Prompt copied to the clipboard${result.reason ? ` (${result.reason})` : ''}. Paste it in the workflow chat to send it.`,
        'warn'
      );
    }
    this.lastAgent = await this.bridge.describe(root);
    this.post({ type: 'agent', agent: this.lastAgent });
  }

  // ───────────────────────── html ─────────────────────────

  private shell(): string {
    const webview = this.panel.webview;
    const nonce = randomBytes(16).toString('base64');
    const res = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'resources', 'questions', f));
    // Built from src/webview/questions.ts by tsconfig.webview.json.
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'web', 'webview', 'questions.js'));
    // Markdown is rendered by the built-in markdown extension; the CSP blocks
    // any script or inline handler it might contain.
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${res('questions.css')}">
<title>AIDLC Questions</title>
</head>
<body>
<header id="header" aria-live="polite"></header>
<div id="banner" role="status" hidden></div>
<main id="main"><p class="muted">Loading…</p></main>
<div id="toast" role="status" aria-live="polite" hidden></div>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}
