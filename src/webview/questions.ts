/**
 * AIDLC Questions page (runs in the webview). Talks to QuestionsPanel
 * (src/views/questionsPanel.ts) through postMessage only and never touches
 * files; the panel enforces the same guards (read-only stage, agent busy,
 * changed file) on its side.
 *
 * Rendered markdown (titleHtml, bodyHtml, option html) comes from the built-in
 * markdown renderer; the panel's CSP blocks any script inside it.
 *
 * Built by tsconfig.webview.json (DOM lib) into out/web/webview/questions.js.
 */
import type {
  AgentState,
  AnswerValue,
  ArtifactView,
  DiscussKind,
  DocView,
  DraftState,
  FileEntry,
  FromPage,
  GateAction,
  HeaderView,
  ReviewView,
  SaveStatus,
  SectionView,
  ToPage,
} from '../types/questionsProtocol';

interface VsCodeApi {
  postMessage(message: FromPage): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const post = (m: FromPage) => vscode.postMessage(m);

// ───────────── DOM helpers ─────────────

type Handler = (e: Event) => void;
type AttrValue = string | number | boolean | null | undefined | Handler;
type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, AttrValue>, children?: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'html') el.innerHTML = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children ?? []) {
    if (c) el.append(c);
  }
  return el;
}

const $ = <T extends Element = HTMLElement>(sel: string, el: ParentNode = document): T | null => el.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string, el: ParentNode = document): T[] => Array.from(el.querySelectorAll<T>(sel));
function must<T extends Element = HTMLElement>(sel: string, el: ParentNode = document): T {
  const found = el.querySelector<T>(sel);
  if (!found) throw new Error(`missing element ${sel}`);
  return found;
}

const header = must('#header');
const main = must('#main');
const banner = must('#banner');
const toastEl = must('#toast');

// ───────────── state ─────────────

let doc: DocView | null = null;
let files: FileEntry[] = [];
let agent: AgentState | null = null;
let lastHeader: HeaderView | null = null;
let review: ReviewView | null = null;
/** key -> serialized value as the file has it, to know which questions were edited. */
let initial: Record<string, string> = {};
/** Keys with a draft on the extension side. */
let draftKeys = new Set<string>();
/** key -> serialized value last sent, to recognise what a save covered. */
let lastSent: Record<string, string> = {};
let conflicts: Record<string, DraftState> = {};
let saveState: SaveStatus = { state: 'saved' };
/** Edits typed but not yet sent when a redraw comes in, re-applied after it. */
let pendingLocal: Record<string, AnswerValue> | null = null;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** Per card: re-syncs the Other / note fields with the selection. */
const cardSync = new WeakMap<HTMLElement, () => void>();
/** Cards currently offering "Undo" after a Clear. */
const undoShown = new WeakSet<HTMLElement>();

const agentBusy = () => !!agent && agent.status === 'in_progress';
const readOnly = () => !!doc?.readOnly;

function toast(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  toastEl.textContent = text;
  toastEl.className = 'toast ' + level;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, level === 'error' ? 9000 : 5000);
}

// ───────────── header ─────────────

const STATUS_LABEL: Record<string, string> = {
  completed: 'done', active: 'in progress', 'awaiting-approval': 'awaiting approval',
  revised: 'revising', skipped: 'skipped', pending: 'not started',
};
const AGENT_LABEL: Record<AgentState['status'], string> = {
  idle: 'Agent idle', in_progress: 'Agent working…', failed: 'Agent turn failed', unknown: 'Agent status unknown',
};

function renderAgent(): void {
  const el = $('#agent');
  if (el && agent) {
    el.textContent = '';
    // In the prefill mode there is no session to watch: no status pill.
    if (agent.mode !== 'prefill') {
      el.append(h('span', {
        class: 'pill ' + (agentBusy() ? 'busy' : agent.status === 'idle' ? 'ok' : 'muted'),
        text: AGENT_LABEL[agent.status],
        title: agent.sessionId ? 'Chat session ' + agent.sessionId : 'No chat session recorded yet',
      }));
    }
    // Delivery details only matter when prompts cannot be sent directly.
    if (agent.mode === 'clipboard') {
      el.append(h('span', {
        class: 'pill warn', text: 'Prompts via clipboard',
        title: (agent.reason ? agent.reason + '. ' : '') + 'Prompts are copied; paste them in the workflow chat.',
      }));
    } else if (agent.mode === 'prefill') {
      el.append(h('span', { class: 'pill warn', text: 'Prompts go to the chat input', title: agent.reason ?? '' }));
    }
  }
  applyLocks();
}

function renderHeader(hd?: HeaderView): void {
  if (hd) lastHeader = hd;
  const cur = lastHeader;
  header.textContent = '';
  if (!cur) return;
  const pct = cur.total ? Math.round((cur.completed / cur.total) * 100) : 0;
  const phases = h('ol', { class: 'phases', 'aria-label': 'Workflow progress (stages in scope)' },
    cur.phases.map((p) => h('li', { class: 'phase' }, [
      h('span', { class: 'phase-name', text: p.name }),
      h('span', { class: 'dots' }, p.stages.map((s) => {
        const t = s.name + ': ' + (STATUS_LABEL[s.status] ?? s.status);
        return h('span', { class: 'dot ' + s.status, title: t, role: 'img', 'aria-label': t });
      })),
    ])));
  header.append(
    h('div', { class: 'title-row' }, [
      h('h1', { text: 'AIDLC Questions' }),
      h('span', { class: 'crumbs', text: [cur.workspace, cur.intent].filter(Boolean).join(' / ') }),
      h('span', { id: 'agent', class: 'agent' }),
    ]),
    h('div', { class: 'stage-row' }, [
      h('span', { class: 'stage', text: 'Current stage: ' + (cur.currentStage ?? 'unknown') }),
      cur.status ? h('span', { class: 'pill muted', text: cur.status }) : null,
      cur.scope ? h('span', { class: 'pill muted', text: 'scope ' + cur.scope }) : null,
      h('span', { class: 'progress', title: `${cur.completed} of ${cur.total} stages in scope completed` }, [
        h('span', { class: 'bar' }, [h('span', { class: 'fill', style: `width:${pct}%` })]),
        h('span', { class: 'muted', text: `${cur.completed}/${cur.total} stages` }),
      ]),
    ]),
    phases
  );
  renderAgent();
}

// ───────────── form values ─────────────

const fileLabel = (f: FileEntry) =>
  f.stage + (f.current ? ' (current)' : f.readOnly ? ' (read-only)' : '') + ' · ' + (f.open ? `${f.open} open` : 'all answered') + ' / ' + f.total;

function fileBar(): HTMLElement {
  // Open markdown and Reload live in the bottom bar. A picker only helps with
  // several questions files (several stages, or one per Unit in Construction).
  if (files.length <= 1) {
    return h('div', { class: 'file-bar' }, [files[0] ? h('span', { class: 'file-name', text: fileLabel(files[0]) }) : null]);
  }
  const select = h('select', {
    id: 'file', 'aria-label': 'Questions file',
    // Drafts are kept per file, so switching loses nothing.
    onchange: (e) => post({ type: 'selectFile', relPath: (e.target as HTMLSelectElement).value }),
  }, files.map((f) => h('option', { value: f.relPath, selected: !!doc && f.relPath === doc.relPath, text: fileLabel(f) })));
  return h('div', { class: 'file-bar' }, [h('label', { for: 'file', text: 'Stage' }), select]);
}

const optionInputs = (c: ParentNode) => $$<HTMLInputElement>('input[data-opt]', c);
const otherField = (c: ParentNode) => must<HTMLTextAreaElement>('textarea.other', c);
const commentField = (c: ParentNode) => must<HTMLInputElement>('input.comment', c);

function valueOf(c: HTMLElement): AnswerValue {
  return {
    letters: optionInputs(c).filter((i) => i.checked).map((i) => i.value),
    other: otherField(c).value,
    comment: commentField(c).value,
  };
}

const ser = (v: AnswerValue) => JSON.stringify([[...v.letters].sort(), v.other.trim(), v.comment.trim()]);
const cardsEl = () => $$('.card[data-key]', main);
const keyOf = (c: HTMLElement) => c.dataset.key ?? '';
const cardByKey = (key: string) => cardsEl().find((c) => keyOf(c) === key);

/** An option is checked whose answer needs text: Other, or a "Request changes" confirmation. */
const needsText = (c: HTMLElement) =>
  optionInputs(c).some((i) => i.checked && (!!i.dataset.other || (c.dataset.kind === 'confirmation' && /change/i.test(i.value))));

/** Answered: an option is picked, and Other (or Request changes) says what. */
function isAnswered(c: HTMLElement): boolean {
  const v = valueOf(c);
  return v.letters.length > 0 && (!needsText(c) || v.other.trim().length > 0);
}

const editedKeys = () => cardsEl().filter((c) => ser(valueOf(c)) !== initial[keyOf(c)]).map(keyOf);

function setCardValue(c: HTMLElement, v: AnswerValue): void {
  const toggle = $<HTMLInputElement>('.toggle input', c);
  if (v.letters.length > 1 && toggle && !toggle.checked) {
    toggle.checked = true;
    optionInputs(c).forEach((i) => { i.type = 'checkbox'; });
  }
  optionInputs(c).forEach((i) => { i.checked = v.letters.includes(i.value); });
  otherField(c).value = v.other;
  commentField(c).value = v.comment;
  cardSync.get(c)?.();
}

// ───────────── drafts and autosave ─────────────

/** Reports to the extension which questions differ from the file (null: back to the file). */
function sendDrafts(): void {
  clearTimeout(draftTimer);
  if (!doc || readOnly()) return;
  const values: Record<string, AnswerValue | null> = {};
  for (const c of cardsEl()) {
    const key = keyOf(c);
    const v = valueOf(c);
    const sv = ser(v);
    if (sv !== initial[key]) {
      if (lastSent[key] !== sv || !draftKeys.has(key)) {
        values[key] = v;
        lastSent[key] = sv;
        draftKeys.add(key);
      }
    } else if (draftKeys.has(key)) {
      values[key] = null;
      delete lastSent[key];
      draftKeys.delete(key);
    }
  }
  if (Object.keys(values).length) {
    saveState = { state: 'saving' };
    post({ type: 'drafts', relPath: doc.relPath, values });
    updateFooter(true);
  }
}

function scheduleDrafts(): void {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(sendDrafts, 600);
}

const CONFLICT_TEXT: Partial<Record<DraftState, string>> = {
  'question-changed': 'The agent changed this question after you answered it. Check that your answer still fits.',
  'answer-changed': 'The file now holds a different answer for this question (written in the chat or by the agent).',
};
const conflictKeys = () => Object.keys(conflicts).filter((k) => CONFLICT_TEXT[conflicts[k]]);

function showConflicts(): void {
  for (const c of cardsEl()) {
    $('.conflict', c)?.remove();
    const st = conflicts[keyOf(c)];
    const text = st ? CONFLICT_TEXT[st] : undefined;
    if (!text) continue;
    const key = keyOf(c);
    const note = h('div', { class: 'conflict', role: 'alert' }, [
      h('p', { text }),
      st === 'answer-changed' ? h('p', { class: 'small' }, [h('span', { text: 'In file: ' }), h('code', { text: c.dataset.raw || '(blank)' })]) : null,
      h('div', { class: 'row' }, [
        h('button', { onclick: () => post({ type: 'resolve', key, action: 'keep' }), text: 'Keep my answer' }),
        h('button', { class: 'secondary', onclick: () => post({ type: 'resolve', key, action: 'useFile' }), text: "Use the file's" }),
      ]),
    ]);
    must('.card-head', c).after(note);
  }
}

function statusText(): string {
  const n = conflictKeys().length;
  if (n) return `${n} ${n === 1 ? 'question needs' : 'questions need'} a look`;
  switch (saveState.state) {
    case 'saving': return 'Saving…';
    case 'paused': return 'Saving paused while the agent works; saves when it finishes';
    case 'readonly': return 'Read-only: answers are not saved';
    case 'error': return 'Not saved: ' + (saveState.message ?? 'error');
    default: {
      const t = saveState.at ? new Date(saveState.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      return 'All answers saved' + (t ? ' · ' + t : '');
    }
  }
}

// ───────────── locks and footer ─────────────

/** Enables / disables actions according to the stage and agent activity. */
function applyLocks(): void {
  const busy = agentBusy();
  $$<HTMLButtonElement>('button[data-checkpoint]').forEach((b) => {
    b.disabled = readOnly() || busy || !doc?.checkpointReady;
    b.title = busy ? 'The agent is still working: it is not waiting for this approval yet' : (b.dataset.title ?? '');
  });
  $$<HTMLButtonElement>('button[data-gate]').forEach((b) => {
    b.disabled = busy;
    b.title = busy ? 'The agent is still working: it is not waiting for your decision yet' : (b.dataset.title ?? '');
  });
  $$<HTMLButtonElement>('button[data-send]').forEach((b) => {
    b.title = busy ? 'The agent is working: the prompt will be sent when its turn ends' : '';
  });
  updateContinue();
}

/** "Continue workflow" is offered only when every question is answered and nothing needs a look. */
function updateContinue(): void {
  const cont = $<HTMLButtonElement>('#btn-continue');
  if (!cont) return;
  const open = cardsEl().filter((c) => !isAnswered(c)).map(keyOf);
  const look = conflictKeys();
  let why = '';
  if (readOnly()) why = 'This stage is not in progress';
  else if (open.length) why = 'Still open: ' + open.join(', ');
  else if (look.length) why = 'Check first: ' + look.join(', ');
  else if (agentBusy()) why = 'The agent is working; continue once it has finished its turn';
  cont.disabled = !!why;
  cont.title = why || 'Your answers are saved in the file; tells the agent to read them and continue';
}

function updateFooter(fromSend = false): void {
  const cards = cardsEl();
  const answered = cards.filter(isAnswered).length;
  const edited = editedKeys();
  cards.forEach((c) => c.classList.toggle('edited', edited.includes(keyOf(c)) && !conflicts[keyOf(c)]));
  const count = $('#footer-count');
  if (count) {
    count.textContent = `${answered} of ${cards.length} answered`;
    count.title = answered < cards.length ? 'Show the first open question' : '';
  }
  const status = $('#footer-status');
  if (status) status.textContent = statusText();
  updateContinue();
  if (!fromSend) scheduleDrafts();
}

// ───────────── cards ─────────────

function discussBox(s: SectionView): HTMLElement {
  const ta = h('textarea', { rows: '2', placeholder: 'Your question, or what is wrong and how you would change it', 'aria-label': 'Message to the agent about ' + s.key });
  const send = (kind: DiscussKind) => () => {
    if (kind === 'challenge' && !ta.value.trim()) {
      ta.focus();
      toast('Say what is wrong or what you would change.', 'warn');
      return;
    }
    post({ type: 'discuss', kind, key: s.key, text: ta.value });
    ta.value = '';
  };
  return h('details', { class: 'discuss' }, [
    h('summary', { text: 'Discuss this question with the agent' }),
    h('p', { class: 'muted small', text: 'This does not answer the question. The agent replies in the chat and may rewrite the question in the file.' }),
    ta,
    h('div', { class: 'row' }, [
      h('button', { class: 'secondary', 'data-send': '1', onclick: send('clarify'), text: 'Ask about this question' }),
      h('button', { class: 'secondary', 'data-send': '1', onclick: send('challenge'), text: 'This question is wrong or incomplete' }),
    ]),
  ]);
}

/** One rendered stage document, collapsible, with a link to the markdown. */
function artifactDetails(a: ArtifactView, open: boolean): HTMLElement {
  return h('details', { class: 'artifact', open }, [
    h('summary', {}, [
      h('span', { class: 'artifact-name', text: a.name }),
      h('button', {
        class: 'link', text: 'Open markdown',
        onclick: (e) => { e.preventDefault(); post({ type: 'openArtifact', relPath: a.relPath }); },
      }),
    ]),
    a.html ? h('div', { class: 'md', html: a.html }) : h('p', { class: 'muted', text: a.note ?? '' }),
  ]);
}

/**
 * Plan Approval: the engine only accepts the exact offered label as the whole
 * chat message, so this card sends that label and is never written to the
 * file. It has no data-key, so autosave never touches it.
 */
function checkpointCard(d: DocView, s: SectionView): HTMLElement {
  const ro = readOnly();
  const choice = d.checkpointChoice;
  const planDocs = d.checkpointDocs.map((a, i) => artifactDetails(a, !choice && i === 0));
  const head = (pill: HTMLElement) => h('div', { class: 'card-head' }, [pill, h('h2', { id: 'cp-' + s.key, html: s.titleHtml })]);
  if (choice) {
    // The engine certified an answer for this exact plan.
    return h('section', { class: 'card checkpoint done', 'aria-labelledby': 'cp-' + s.key }, [
      head(h('span', { class: 'pill ok', text: /^approve/i.test(choice) ? 'Plan approved' : 'Changes requested' })),
      h('p', { class: 'muted small', text: `Recorded by the workflow: ${choice}. If the agent revises the plan, a new approval appears here.` }),
      planDocs.length ? h('h3', { text: 'Plan documents' }) : null,
      ...planDocs,
    ]);
  }
  const ready = d.checkpointReady;
  const buttons = s.options.map((o, i) => h('button', {
    class: i === 0 ? '' : 'secondary', 'data-checkpoint': '1', disabled: ro || !ready,
    'data-title': ready ? `Sends exactly "${o.label}" as your chat reply` : 'The agent has not shown this approval in the chat yet',
    onclick: () => post({ type: 'checkpoint', key: s.key, choice: o.label }),
    text: o.label,
  }));
  return h('section', { class: 'card checkpoint', 'aria-labelledby': 'cp-' + s.key }, [
    head(h('span', { class: 'pill warn', text: 'Approval needed' })),
    s.bodyHtml ? h('div', { class: 'md body', html: s.bodyHtml }) : null,
    planDocs.length ? h('h3', { text: 'Plan documents to review' }) : null,
    ...planDocs,
    h('p', {
      class: 'muted small', text: ready
        ? 'This approval only counts as your own chat reply, so the tab sends exactly the label you pick. It is not written into the file. After "Request Changes", the agent asks you what to change.'
        : 'Waiting for the agent to show this approval in the chat. The buttons unlock when it does.',
    }),
    ro ? null : h('div', { class: 'row' }, buttons),
    s.answer.raw ? h('div', { class: 'in-file muted' }, [h('span', { text: 'In file: ' }), h('code', { text: s.answer.raw }), h('span', { text: ' (not used: the chat reply is what counts)' })]) : null,
  ]);
}

function card(s: SectionView): HTMLElement {
  const name = 'q-' + s.key;
  const ro = readOnly();
  // Single-choice questions can opt in to several answers ("A, C").
  const startMulti = s.multi || s.answer.letters.length > 1;
  const other = h('textarea', {
    class: 'other', rows: '2', disabled: ro, 'aria-label': 'Other answer for ' + s.key,
    placeholder: s.kind === 'confirmation' ? 'What should change?' : 'Please specify',
    oninput: () => updateFooter(),
  });
  const otherWrap = h('div', { class: 'other-wrap' }, [other]);
  const comment = h('input', {
    class: 'comment', type: 'text', disabled: ro, 'aria-label': 'Context for the answer to ' + s.key,
    placeholder: 'Add context to my answer (optional): rationale, constraint…',
    oninput: () => updateFooter(),
  });
  const sync = () => {
    const checked = optionInputs(c).filter((i) => i.checked);
    otherWrap.hidden = !needsText(c) && !other.value.trim();
    // The context field belongs to an answer: show it once something is picked.
    comment.hidden = checked.length === 0 && !comment.value.trim();
  };
  const opts = s.options.map((o, idx) => {
    const id = `${name}-${idx}`;
    const value = s.kind === 'confirmation' ? o.label : (o.letter ?? '');
    return h('div', { class: 'opt' + (o.isOther ? ' is-other' : '') }, [
      h('input', {
        type: startMulti ? 'checkbox' : 'radio', id, name, value, 'data-opt': '1', 'data-other': o.isOther ? '1' : null,
        checked: s.answer.letters.includes(value), disabled: ro,
        onchange: () => { sync(); updateFooter(); },
      }),
      h('label', { for: id }, [
        o.letter ? h('span', { class: 'letter', text: o.letter }) : null,
        h('span', { class: 'opt-text', html: o.html }),
      ]),
    ]);
  });
  const fieldset = h('fieldset', { disabled: ro }, [h('legend', { class: 'sr-only', text: s.key + ' options' }), ...opts]);

  let multiToggle: HTMLElement | null = null;
  if (s.kind === 'question' && !s.multi && !ro) {
    multiToggle = h('label', { class: 'toggle', title: 'The agent asked for one option. Tick to give a combination (written as "A, C"); the agent checks it for contradictions.' }, [
      h('input', {
        type: 'checkbox', checked: startMulti,
        onchange: (e) => {
          const several = (e.target as HTMLInputElement).checked;
          let kept = false;
          optionInputs(c).forEach((i) => {
            if (!several && i.checked) {
              i.checked = !kept;
              kept = true;
            }
            i.type = several ? 'checkbox' : 'radio';
          });
          sync();
          updateFooter();
        },
      }),
      h('span', { text: 'Allow several' }),
    ]);
  }

  const c = h('section', {
    class: 'card' + (s.answered ? ' answered' : '') + (ro ? ' read-only' : ''),
    'data-key': s.key, 'data-kind': s.kind, 'data-raw': s.answer.raw, 'aria-labelledby': name + '-title',
  }, [
    h('div', { class: 'card-head' }, [
      h('span', { class: 'qnum', text: s.kind === 'question' ? s.key : 'Confirm' }),
      s.trade ? h('span', { class: 'pill trade', text: s.trade }) : null,
      s.multi ? h('span', { class: 'pill muted', text: 'select all that apply' }) : null,
      h('span', { class: 'state', text: s.answered ? 'answered in file' : 'open' }),
      multiToggle,
      ro ? null : h('span', { class: 'clear-wrap' }),
    ]),
    h('h2', { id: name + '-title', html: s.titleHtml }),
    s.bodyHtml ? h('div', { class: 'md body', html: s.bodyHtml }) : null,
    fieldset,
    otherWrap,
    comment,
    s.answer.raw ? h('div', { class: 'in-file muted' }, [h('span', { text: 'In file: ' }), h('code', { text: s.answer.raw })]) : null,
    s.notesHtml ? h('details', { class: 'notes' }, [h('summary', { text: 'Notes below the answer' }), h('div', { class: 'md', html: s.notesHtml })]) : null,
    ro ? null : discussBox(s),
  ]);
  other.value = s.answer.other;
  comment.value = s.answer.comment;
  cardSync.set(c, sync);
  sync();
  if (!ro) setupClear(c, s.key);
  return c;
}

/**
 * Clear, with a confirm step when the answer has text (Other, note), and an
 * Undo that stays until the question is edited again. Autosave writes both.
 */
function setupClear(c: HTMLElement, key: string): void {
  const wrap = must('.clear-wrap', c);
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  const showClear = () => {
    clearTimeout(confirmTimer);
    undoShown.delete(c);
    wrap.replaceChildren(h('button', { class: 'link', title: 'Clear the answer to ' + key, text: 'Clear', onclick: askClear }));
  };
  const doClear = () => {
    clearTimeout(confirmTimer);
    const before = valueOf(c);
    setCardValue(c, { letters: [], other: '', comment: '' });
    updateFooter();
    wrap.replaceChildren(
      h('span', { class: 'muted small', role: 'status', text: 'Cleared · ' }),
      h('button', {
        class: 'link', title: 'Put back the answer to ' + key, text: 'Undo',
        onclick: () => { setCardValue(c, before); updateFooter(); showClear(); },
      })
    );
    undoShown.add(c);
  };
  function askClear(): void {
    const v = valueOf(c);
    const hasText = !!(v.other.trim() || v.comment.trim());
    if (!v.letters.length && !hasText) return;
    if (!hasText) {
      doClear();
      return;
    }
    wrap.replaceChildren(
      h('span', { class: 'muted small', text: 'Clear your text too? ' }),
      h('button', { class: 'link', text: 'Clear', onclick: doClear }),
      h('button', { class: 'link', text: 'Keep', onclick: showClear })
    );
    confirmTimer = setTimeout(showClear, 6000);
  }
  // Editing the question again ends the undo (the edit is the new answer).
  const onEdit = (e: Event) => {
    if ((e.target as Element).closest('details.discuss')) return;
    if (undoShown.has(c)) showClear();
  };
  c.addEventListener('change', onEdit);
  c.addEventListener('input', onEdit);
  showClear();
}

// ───────────── review (open approval gate) ─────────────

function reviewSection(r: ReviewView): HTMLElement {
  const feedback = h('textarea', {
    id: 'gate-text', rows: '3', 'aria-label': `Feedback for the ${r.stageName} approval`,
    placeholder: 'Feedback for the agent: required for "Request changes" and "Send other reply", optional for "Approve"',
  });
  const send = (action: GateAction) => () => {
    if (action !== 'approve' && !feedback.value.trim()) {
      feedback.focus();
      toast(action === 'changes' ? 'Describe what should change first.' : 'Write your reply first.', 'warn');
      return;
    }
    post({ type: 'gate', action, text: feedback.value });
  };
  const docs = r.artifacts.length
    ? r.artifacts.map((a, i) => artifactDetails(a, i === 0))
    : [h('p', { class: 'muted', text: "No document found in this stage's folder. The chat message may name what to review." })];
  return h('section', { class: 'review', id: 'review', 'data-stage': r.stage, 'aria-labelledby': 'review-title' }, [
    h('div', { class: 'card-head' }, [h('span', { class: 'pill warn', text: 'Approval needed' }), h('h2', { id: 'review-title', text: r.stageName })]),
    h('p', { class: 'muted', text: 'The agent finished this stage and is waiting for your decision.' + (r.next ? ` If you approve, the workflow continues to ${r.next}.` : '') }),
    r.exactLabels ? h('p', { class: 'readonly-note', text: 'Plan Approval at Code Generation only accepts the exact labels shown in the chat menu. If Approve is not accepted, reply in the workflow chat.' }) : null,
    h('h3', { text: 'Documents to review' }),
    ...docs,
    h('h3', { text: 'Your decision' }),
    feedback,
    h('div', { class: 'row gate-actions' }, [
      h('button', { 'data-gate': '1', onclick: send('approve'), text: 'Approve' }),
      h('button', { class: 'secondary', 'data-gate': '1', onclick: send('changes'), text: 'Request changes' }),
      h('button', { class: 'secondary', 'data-gate': '1', onclick: send('other'), text: 'Send other reply', 'data-title': 'Anything else, for example another option the agent offered in the chat' }),
    ]),
    h('p', { class: 'muted small', text: '"Send other reply" covers any other choice the agent offered in the chat (for example adding a skipped stage).' }),
  ]);
}

/** Inserts, replaces or removes the review section, keeping typed feedback. */
function syncReview(next: ReviewView | null): void {
  const existing = $('#review');
  const typed = existing ? must<HTMLTextAreaElement>('#gate-text', existing).value : '';
  review = next;
  if (existing && next && existing.dataset.stage === next.stage) {
    return; // keep it as is: the person may be typing
  }
  existing?.remove();
  if (!next) return;
  const el = reviewSection(next);
  if (typed) must<HTMLTextAreaElement>('#gate-text', el).value = typed;
  main.prepend(el);
  applyLocks();
}

// ───────────── document ─────────────

function renderDoc(): void {
  main.textContent = '';
  banner.hidden = true;
  // At an open gate, the stage's own answers are background for the review:
  // fold them into one collapsed, clearly locked section.
  const locked = !!review && !!doc && doc.stage === review.stage;
  let container: HTMLElement = main;
  if (review) main.append(reviewSection(review));
  if (locked && doc) {
    container = h('div', { class: 'locked-body' });
    const n = doc.sections.length;
    main.append(h('details', { class: 'locked' }, [
      h('summary', {}, [
        h('span', { class: 'section-heading', text: 'Your answers' }),
        h('span', { class: 'muted', text: `· ${n} ${n === 1 ? 'question' : 'questions'} · locked while the stage waits for approval` }),
      ]),
      container,
    ]));
  } else if (review) {
    main.append(h('h2', { class: 'section-heading', text: 'Questions' }));
  }
  container.append(fileBar());
  if (!doc) {
    container.append(h('p', { class: 'muted', text: files.length ? 'Select a questions file.' : 'No questions file in the active intent yet. This tab updates when the agent writes one.' }));
    return;
  }
  const d = doc;
  if (d.readOnly && !locked) {
    container.append(h('div', { class: 'readonly-note', role: 'note' }, [h('span', { class: 'lock', 'aria-hidden': 'true', text: '🔒' }), h('span', { text: d.readOnly })]));
  }
  if (d.preambleHtml) {
    container.append(h('details', { class: 'preamble' }, [h('summary', { text: 'Context and sources the agent used' }), h('div', { class: 'md', html: d.preambleHtml })]));
  }
  initial = {};
  const drafts: Record<string, AnswerValue> = { ...d.drafts, ...(pendingLocal ?? {}) };
  for (const s of d.sections) {
    if (s.checkpoint) {
      container.append(checkpointCard(d, s));
      continue;
    }
    const c = card(s);
    container.append(c);
    // The baseline is the file as the form shows it; a draft goes on top.
    initial[s.key] = ser(valueOf(c));
    if (drafts[s.key] && !readOnly()) setCardValue(c, drafts[s.key]);
    d.interstitials.filter((i) => i.afterKey === s.key).forEach((i) => container.append(h('div', { class: 'md interstitial', html: i.html })));
  }
  draftKeys = new Set(Object.keys(d.drafts));
  lastSent = {};
  conflicts = { ...d.conflicts };
  if (d.removedDrafts.length) {
    banner.textContent = `The agent removed ${d.removedDrafts.join(', ')}, so your answer to it was dropped.`;
    banner.hidden = false;
  }
  // A file holding only a checkpoint (Plan Approval) has nothing to save.
  const editable = !d.readOnly && d.sections.some((s) => !s.checkpoint);
  if (editable) {
    const missing = h('textarea', { rows: '2', placeholder: 'A decision the agent should ask about but did not…', 'aria-label': 'Missing question' });
    main.append(h('section', { class: 'card missing' }, [
      h('h2', { text: 'Missing a question?' }),
      missing,
      h('div', { class: 'row' }, [h('button', {
        class: 'secondary', 'data-send': '1', text: `Suggest to the agent as Q${d.nextNumber}`,
        onclick: () => {
          if (!missing.value.trim()) {
            missing.focus();
            return;
          }
          post({ type: 'missing', text: missing.value });
          missing.value = '';
        },
      })]),
    ]));
  }
  const firstOpen = () => {
    const c = cardsEl().find((x) => !isAnswered(x));
    if (c) {
      c.scrollIntoView({ behavior: 'smooth', block: 'center' });
      optionInputs(c)[0]?.focus();
    }
  };
  main.append(h('footer', { class: 'footer' }, [
    h('button', { class: 'secondary', onclick: () => post({ type: 'openFile' }), text: 'Open markdown' }),
    h('button', { class: 'secondary', onclick: () => { pendingLocal = null; post({ type: 'refresh' }); }, text: 'Reload' }),
    editable ? h('button', { id: 'footer-count', class: 'link', onclick: firstOpen }) : null,
    h('span', { id: 'footer-status', class: 'muted', role: 'status', 'aria-live': 'polite' }),
    editable ? h('button', { id: 'btn-continue', text: 'Continue workflow', onclick: () => { sendDrafts(); post({ type: 'continue' }); } }) : null,
  ]));
  pendingLocal = null;
  showConflicts();
  updateFooter(true);
  applyLocks();
  // Send drafts the form holds that the extension does not have yet (typed before a redraw).
  if (editable) scheduleDrafts();
}

// ───────────── messages ─────────────

function onSaveStatus(m: SaveStatus): void {
  saveState = m;
  if (m.conflicts) {
    conflicts = { ...m.conflicts };
    showConflicts();
  }
  for (const key of m.savedKeys ?? []) {
    draftKeys.delete(key);
    const c = cardByKey(key);
    if (!c) continue;
    // The file now holds what was sent; edits made since stay pending.
    if (lastSent[key] === undefined || ser(valueOf(c)) === lastSent[key]) initial[key] = ser(valueOf(c));
    delete lastSent[key];
    c.classList.add('answered');
    const st = $('.state', c);
    if (st) st.textContent = 'answered in file';
  }
  updateFooter(true);
}

window.addEventListener('message', (event: MessageEvent<ToPage>) => {
  const m = event.data;
  switch (m.type) {
    case 'render': {
      files = m.files;
      agent = m.agent;
      if (doc && m.doc && doc.relPath === m.doc.relPath && !readOnly()) {
        const keep: Record<string, AnswerValue> = {};
        cardsEl().forEach((c) => { if (ser(valueOf(c)) !== initial[keyOf(c)]) keep[keyOf(c)] = valueOf(c); });
        pendingLocal = keep;
      } else {
        pendingLocal = null;
      }
      doc = m.doc;
      const typed = $<HTMLTextAreaElement>('#gate-text')?.value ?? '';
      const sameGate = !!review && !!m.review && review.stage === m.review.stage;
      review = m.review;
      renderHeader(m.header);
      renderDoc();
      const gateText = $<HTMLTextAreaElement>('#gate-text');
      if (sameGate && typed && gateText) gateText.value = typed;
      if (m.scrollTop) window.scrollTo(0, 0);
      break;
    }
    case 'meta':
      files = m.files;
      agent = m.agent;
      renderHeader(m.header);
      syncReview(m.review);
      break;
    case 'gateSent': {
      const gateText = $<HTMLTextAreaElement>('#gate-text');
      if (gateText) gateText.value = '';
      break;
    }
    case 'agent':
      agent = m.agent;
      renderAgent();
      break;
    case 'saveStatus':
      onSaveStatus(m);
      break;
    case 'empty':
      agent = m.agent ?? agent;
      header.textContent = '';
      main.replaceChildren(h('p', { class: 'muted', text: m.message }));
      break;
    case 'toast':
      toast(m.text, m.level);
      break;
  }
});

post({ type: 'ready' });
