// AIDLC Questions webview. Talks to QuestionsPanel (src/views/questionsPanel.ts)
// through postMessage only; it never touches files itself. The panel enforces
// the same guards (read-only stage, agent busy, file changed) on its side.
// Rendered markdown (bodyHtml, titleHtml, option html) comes from VS Code's
// built-in markdown renderer; the panel CSP blocks any script inside it.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
  const header = $('#header');
  const main = $('#main');
  const banner = $('#banner');
  const toastEl = $('#toast');

  let doc = null;
  let files = [];
  let agent = null;
  let lastHeader = null;
  /** key -> serialized initial value, to know which sections were edited. */
  let initial = {};
  let toastTimer = null;

  function h(tag, attrs, children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    (children || []).forEach((c) => c && el.append(c));
    return el;
  }

  function toast(text, level) {
    toastEl.textContent = text;
    toastEl.className = 'toast ' + (level || 'info');
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, level === 'error' ? 9000 : 5000);
  }

  const agentBusy = () => !!agent && agent.status === 'in_progress';
  const readOnly = () => !!(doc && doc.readOnly);

  // ───────────── header ─────────────

  const STATUS_LABEL = {
    completed: 'done', active: 'in progress', 'awaiting-approval': 'awaiting approval',
    revised: 'revising', skipped: 'skipped', pending: 'not started',
  };

  function renderAgent() {
    const el = $('#agent');
    if (el) {
      el.textContent = '';
      if (agent) {
        const label = { idle: 'Agent idle', in_progress: 'Agent working…', failed: 'Agent turn failed', unknown: 'Agent status unknown' }[agent.status] || agent.status;
        el.append(h('span', {
          class: 'pill ' + (agentBusy() ? 'busy' : agent.status === 'idle' ? 'ok' : 'muted'),
          text: label,
          title: agent.sessionId ? 'Kiro chat session ' + agent.sessionId : 'No Kiro chat session recorded yet',
        }));
        // Delivery details only matter when prompts cannot be sent directly.
        if (agent.mode === 'clipboard') {
          el.append(h('span', {
            class: 'pill warn',
            text: 'Prompts via clipboard',
            title: (agent.reason || '') + (agent.reason ? '. ' : '') + 'Prompts are copied; paste them in the Kiro chat. Sending any message in the workflow chat usually fixes this.',
          }));
        }
      }
    }
    applyLocks();
  }

  function renderHeader(hd) {
    if (hd) lastHeader = hd;
    hd = lastHeader;
    header.textContent = '';
    if (!hd) return;
    const pct = hd.total ? Math.round((hd.completed / hd.total) * 100) : 0;
    const phases = h('ol', { class: 'phases', 'aria-label': 'Workflow progress (stages in scope)' },
      hd.phases.map((p) => h('li', { class: 'phase' }, [
        h('span', { class: 'phase-name', text: p.name }),
        h('span', { class: 'dots' }, p.stages.map((s) => {
          const t = s.name + ': ' + (STATUS_LABEL[s.status] || s.status);
          return h('span', { class: 'dot ' + s.status, title: t, role: 'img', 'aria-label': t });
        })),
      ]))
    );
    header.append(
      h('div', { class: 'title-row' }, [
        h('h1', { text: 'AIDLC Questions' }),
        h('span', { class: 'crumbs', text: [hd.workspace, hd.intent].filter(Boolean).join(' / ') }),
        h('span', { id: 'agent', class: 'agent' }),
      ]),
      h('div', { class: 'stage-row' }, [
        h('span', { class: 'stage', text: 'Current stage: ' + (hd.currentStage || 'unknown') }),
        hd.status ? h('span', { class: 'pill muted', text: hd.status }) : null,
        hd.scope ? h('span', { class: 'pill muted', text: 'scope ' + hd.scope }) : null,
        h('span', { class: 'progress', title: hd.completed + ' of ' + hd.total + ' stages in scope completed' }, [
          h('span', { class: 'bar' }, [h('span', { class: 'fill', style: 'width:' + pct + '%' })]),
          h('span', { class: 'muted', text: hd.completed + '/' + hd.total + ' stages' }),
        ]),
      ]),
      phases
    );
    renderAgent();
  }

  // ───────────── document ─────────────

  const fileLabel = (f) => f.stage + (f.current ? ' (current)' : f.readOnly ? ' (read-only)' : '') + ' · ' + (f.open ? f.open + ' open' : 'all answered') + ' / ' + f.total;

  function fileBar() {
    // Open markdown and Reload live in the bottom bar.
    const actions = [];
    // A picker only helps when the intent has several questions files
    // (several stages, or one per unit in Construction).
    if (files.length <= 1) {
      const f = files[0];
      return h('div', { class: 'file-bar' }, [
        f ? h('span', { class: 'file-name', text: fileLabel(f) }) : null,
        ...(f ? actions : []),
      ]);
    }
    const select = h('select', {
      id: 'file', 'aria-label': 'Questions file',
      onchange: (e) => {
        // Unsaved answers are kept per file, so switching loses nothing.
        vscode.postMessage({ type: 'selectFile', relPath: e.target.value });
      },
    }, files.map((f) => h('option', {
      value: f.relPath, selected: doc && f.relPath === doc.relPath,
      text: fileLabel(f),
    })));
    return h('div', { class: 'file-bar' }, [
      h('label', { for: 'file', text: 'Stage' }), select, ...actions,
    ]);
  }

  function valueOf(card) {
    const letters = $$('input[data-opt]:checked', card).map((i) => i.value);
    const other = ($('textarea.other', card) || {}).value || '';
    const comment = ($('input.comment', card) || {}).value || '';
    return { letters, other, comment };
  }

  const ser = (v) => JSON.stringify([v.letters.slice().sort(), v.other.trim(), v.comment.trim()]);
  const cardsEl = () => $$('.card[data-key]', main);
  /** Answered = an option is picked, and "Other" (or "Request changes") says what. */
  function isAnswered(c) {
    const v = valueOf(c);
    if (!v.letters.length) return false;
    const needsText = $$('input[data-opt]:checked', c).some((i) => i.dataset.other || (c.dataset.kind === 'confirmation' && /change/i.test(i.value)));
    return !needsText || v.other.trim().length > 0;
  }

  function editedKeys() {
    return cardsEl().filter((c) => ser(valueOf(c)) !== initial[c.dataset.key]).map((c) => c.dataset.key);
  }

  // ───────────── drafts and autosave ─────────────

  /** Keys with a draft on the extension side. */
  let draftKeys = new Set();
  /** key -> serialized value last sent, to recognise what a save covered. */
  let lastSent = {};
  let conflicts = {};
  let saveState = { state: 'saved' };
  let draftTimer = null;

  function cardByKey(key) { return cardsEl().find((c) => c.dataset.key === key); }

  function setCardValue(c, v) {
    const several = v.letters.length > 1;
    const toggle = $('.toggle input', c);
    if (several && toggle && !toggle.checked) { toggle.checked = true; $$('input[data-opt]', c).forEach((i) => { i.type = 'checkbox'; }); }
    $$('input[data-opt]', c).forEach((i) => { i.checked = v.letters.includes(i.value); });
    $('textarea.other', c).value = v.other || '';
    $('input.comment', c).value = v.comment || '';
    if (c._sync) c._sync();
  }

  /** Reports to the extension which questions differ from the file (null: back to the file). */
  function sendDrafts() {
    clearTimeout(draftTimer);
    if (!doc || readOnly()) return;
    const values = {};
    cardsEl().forEach((c) => {
      const key = c.dataset.key, v = valueOf(c), sv = ser(v);
      if (sv !== initial[key]) {
        if (lastSent[key] !== sv || !draftKeys.has(key)) { values[key] = v; lastSent[key] = sv; draftKeys.add(key); }
      } else if (draftKeys.has(key)) {
        values[key] = null; delete lastSent[key]; draftKeys.delete(key);
      }
    });
    if (Object.keys(values).length) {
      saveState = { state: 'saving' };
      vscode.postMessage({ type: 'drafts', relPath: doc.relPath, values });
      updateFooter(true);
    }
  }

  function scheduleDrafts() { clearTimeout(draftTimer); draftTimer = setTimeout(sendDrafts, 600); }

  const CONFLICT_TEXT = {
    'question-changed': 'The agent changed this question after you answered it. Check that your answer still fits.',
    'answer-changed': 'The file now holds a different answer for this question (written in the chat or by the agent).',
  };

  function showConflicts() {
    cardsEl().forEach((c) => {
      const old = $('.conflict', c);
      if (old) old.remove();
      const st = conflicts[c.dataset.key];
      if (!st || !CONFLICT_TEXT[st]) return;
      const fileRaw = c.dataset.raw || '';
      const note = h('div', { class: 'conflict', role: 'alert' }, [
        h('p', { text: CONFLICT_TEXT[st] }),
        st === 'answer-changed' ? h('p', { class: 'small' }, [h('span', { text: 'In file: ' }), h('code', { text: fileRaw || '(blank)' })]) : null,
        h('div', { class: 'row' }, [
          h('button', { onclick: () => vscode.postMessage({ type: 'resolve', key: c.dataset.key, action: 'keep' }), text: 'Keep my answer' }),
          h('button', { class: 'secondary', onclick: () => vscode.postMessage({ type: 'resolve', key: c.dataset.key, action: 'useFile' }), text: "Use the file's" }),
        ]),
      ]);
      $('.card-head', c).after(note);
    });
  }

  function statusText() {
    const n = Object.keys(conflicts).filter((k) => CONFLICT_TEXT[conflicts[k]]).length;
    if (n) return n + (n === 1 ? ' question needs' : ' questions need') + ' a look';
    switch (saveState.state) {
      case 'saving': return 'Saving…';
      case 'paused': return 'Saving paused while the agent works; saves when it finishes';
      case 'readonly': return 'Read-only: answers are not saved';
      case 'error': return 'Not saved: ' + (saveState.message || 'error');
      default: {
        const t = saveState.at ? new Date(saveState.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        return 'All answers saved' + (t ? ' · ' + t : '');
      }
    }
  }

  /** Enables / disables writes according to read-only stage and agent activity. */
  function applyLocks() {
    const busy = agentBusy();
    $$('button[data-checkpoint]').forEach((b) => {
      b.disabled = readOnly() || busy || !(doc && doc.checkpointReady);
      b.title = busy ? 'The agent is still working: it is not waiting for this approval yet' : (b.dataset.title || '');
    });
    $$('button[data-gate]').forEach((b) => {
      b.disabled = busy;
      b.title = busy ? 'The agent is still working: it is not waiting for your decision yet' : (b.dataset.title || '');
    });
    updateContinue();
    $$('button[data-send]').forEach((b) => {
      b.title = busy ? 'The agent is working: the prompt will be sent when its turn ends' : '';
    });
  }

  /** Continue is offered only when every question is answered and saved. */
  function updateContinue() {
    const cont = $('#btn-continue');
    if (!cont) return;
    const cards = cardsEl();
    const open = cards.filter((c) => !isAnswered(c)).map((c) => c.dataset.key);
    const needLook = Object.keys(conflicts).filter((k) => CONFLICT_TEXT[conflicts[k]]);
    let why = '';
    if (readOnly()) why = 'This stage is not in progress';
    else if (open.length) why = 'Still open: ' + open.join(', ');
    else if (needLook.length) why = 'Check first: ' + needLook.join(', ');
    else if (agentBusy()) why = 'The agent is working; continue once it has finished its turn';
    cont.disabled = !!why;
    cont.title = why || 'Your answers are saved in the file; tells the agent to read them and continue';
  }

  function updateFooter(fromSend) {
    const cards = cardsEl();
    const answered = cards.filter(isAnswered).length;
    const edited = editedKeys();
    cards.forEach((c) => c.classList.toggle('edited', edited.includes(c.dataset.key) && !conflicts[c.dataset.key]));
    const count = $('#footer-count');
    if (count) {
      count.textContent = answered + ' of ' + cards.length + ' answered';
      count.title = answered < cards.length ? 'Show the first open question' : '';
    }
    const status = $('#footer-status');
    if (status) status.textContent = statusText();
    updateContinue();
    if (!fromSend) scheduleDrafts();
  }

  function discussBox(s) {
    const ta = h('textarea', { rows: '2', placeholder: 'Your question, or what is wrong and how you would change it', 'aria-label': 'Message to the agent about ' + s.key });
    const send = (kind) => () => {
      if (kind === 'challenge' && !ta.value.trim()) { ta.focus(); toast('Say what is wrong or what you would change.', 'warn'); return; }
      vscode.postMessage({ type: 'discuss', kind, key: s.key, text: ta.value });
      ta.value = '';
    };
    return h('details', { class: 'discuss' }, [
      h('summary', { text: 'Discuss this question with the agent' }),
      h('p', { class: 'muted small', text: 'This does not answer the question. The agent replies in the Kiro chat and may rewrite the question in the file.' }),
      ta,
      h('div', { class: 'row' }, [
        h('button', { class: 'secondary', 'data-send': '1', onclick: send('clarify'), text: 'Ask about this question' }),
        h('button', { class: 'secondary', 'data-send': '1', onclick: send('challenge'), text: 'This question is wrong or incomplete' }),
      ]),
    ]);
  }

  /**
   * Plan Approval: the engine only accepts the exact offered label as the
   * whole chat message, so this card sends that label instead of saving a form.
   * It has no data-key, so it is never part of "Save answers".
   */
  function checkpointCard(s) {
    const ro = readOnly();
    const ready = !!doc.checkpointReady;
    const choice = doc.checkpointChoice;
    const planDocs = (doc.checkpointDocs || []).map((a, i) => artifactDetails(a, !choice && i === 0));
    if (choice) {
      // The engine certified an answer for this exact plan.
      return h('section', { class: 'card checkpoint done', 'aria-labelledby': 'cp-' + s.key }, [
        h('div', { class: 'card-head' }, [
          h('span', { class: 'pill ok', text: /^approve/i.test(choice) ? 'Plan approved' : 'Changes requested' }),
          h('h2', { id: 'cp-' + s.key, html: s.titleHtml }),
        ]),
        h('p', { class: 'muted small', text: 'Recorded by the workflow: ' + choice + '. If the agent revises the plan, a new approval appears here.' }),
        planDocs.length ? h('h3', { text: 'Plan documents' }) : null,
        ...planDocs,
      ]);
    }
    const buttons = s.options.map((o, i) => h('button', {
      class: i === 0 ? '' : 'secondary', 'data-checkpoint': '1',
      disabled: ro || !ready,
      'data-title': ready ? 'Sends exactly "' + o.label + '" as your chat reply' : 'The agent has not shown this approval in the chat yet',
      onclick: () => vscode.postMessage({ type: 'checkpoint', key: s.key, choice: o.label }),
      text: o.label,
    }));
    return h('section', { class: 'card checkpoint', 'aria-labelledby': 'cp-' + s.key }, [
      h('div', { class: 'card-head' }, [
        h('span', { class: 'pill warn', text: 'Approval needed' }),
        h('h2', { id: 'cp-' + s.key, html: s.titleHtml }),
      ]),
      s.bodyHtml ? h('div', { class: 'md body', html: s.bodyHtml }) : null,
      planDocs.length ? h('h3', { text: 'Plan documents to review' }) : null,
      ...planDocs,
      h('p', { class: 'muted small', text: ready
        ? 'This approval only counts as your own chat reply, so the tab sends exactly the label you pick. It is not written into the file. After "Request Changes", the agent asks you what to change.'
        : 'Waiting for the agent to show this approval in the chat. The buttons unlock when it does.' }),
      ro ? null : h('div', { class: 'row' }, buttons),
      s.answer.raw ? h('div', { class: 'in-file muted' }, [h('span', { text: 'In file: ' }), h('code', { text: s.answer.raw }), h('span', { text: ' (not used: the chat reply is what counts)' })]) : null,
    ]);
  }

  function card(s) {
    const name = 'q-' + s.key;
    const ro = readOnly();
    // Single-choice questions can opt in to several answers ("A, C").
    const startMulti = s.multi || s.answer.letters.length > 1;
    const otherWrap = h('div', { class: 'other-wrap' }, [
      h('textarea', { class: 'other', rows: '2', placeholder: s.kind === 'confirmation' ? 'What should change?' : 'Please specify', 'aria-label': 'Other answer for ' + s.key, oninput: () => updateFooter(), disabled: ro }),
    ]);
    const comment = h('input', {
      class: 'comment', type: 'text', disabled: ro,
      placeholder: 'Add context to my answer (optional): rationale, constraint…',
      'aria-label': 'Context for the answer to ' + s.key, oninput: () => updateFooter(),
    });
    const opts = s.options.map((o, idx) => {
      const id = name + '-' + idx;
      const value = s.kind === 'confirmation' ? o.label : o.letter;
      const input = h('input', {
        type: startMulti ? 'checkbox' : 'radio', id, name, value, 'data-opt': '1', 'data-other': o.isOther ? '1' : null,
        checked: s.answer.letters.includes(value), disabled: ro,
        onchange: () => { sync(); updateFooter(); },
      });
      return h('div', { class: 'opt' + (o.isOther ? ' is-other' : '') }, [
        input,
        h('label', { for: id }, [
          o.letter ? h('span', { class: 'letter', text: o.letter }) : null,
          h('span', { class: 'opt-text', html: o.html }),
        ]),
      ]);
    });
    const fieldset = h('fieldset', { disabled: ro }, [h('legend', { class: 'sr-only', text: s.key + ' options' }), ...opts]);

    let multiToggle = null;
    if (s.kind === 'question' && !s.multi && !ro) {
      multiToggle = h('label', { class: 'toggle', title: 'The agent asked for one option. Tick to give a combination (written as "A, C"); the agent checks it for contradictions.' }, [
        h('input', {
          type: 'checkbox', checked: startMulti,
          onchange: (e) => {
            const several = e.target.checked;
            let kept = false;
            $$('input[data-opt]', c).forEach((i) => {
              if (!several && i.checked) { i.checked = !kept; kept = true; }
              i.type = several ? 'checkbox' : 'radio';
            });
            sync(); updateFooter();
          },
        }),
        h('span', { text: 'Allow several' }),
      ]);
    }

    const c = h('section', { class: 'card' + (s.answered ? ' answered' : '') + (ro ? ' read-only' : ''), 'data-key': s.key, 'data-kind': s.kind, 'data-raw': s.answer.raw || '', 'aria-labelledby': name + '-title' }, [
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
    $('textarea.other', c).value = s.answer.other || '';
    comment.value = s.answer.comment || '';

    function sync() {
      const checked = $$('input[data-opt]:checked', c);
      const otherChecked = checked.some((i) => i.dataset.other) ||
        (s.kind === 'confirmation' && checked.some((i) => /change/i.test(i.value)));
      otherWrap.hidden = !otherChecked && !$('textarea.other', c).value.trim();
      // The context field belongs to an answer: show it once something is picked.
      comment.hidden = checked.length === 0 && !comment.value.trim();
    }
    c._sync = sync;
    sync();
    if (!ro) setupClear(c, s.key);
    return c;
  }

  /**
   * Clear, with a confirm step when the answer has text (Other, note), and an
   * Undo that stays until the question is edited again. Autosave writes both
   * the clear and the undo.
   */
  function setupClear(c, key) {
    const wrap = $('.clear-wrap', c);
    let confirmTimer = null;
    const showClear = () => {
      clearTimeout(confirmTimer);
      wrap.textContent = '';
      wrap.append(h('button', { class: 'link', title: 'Clear the answer to ' + key, text: 'Clear', onclick: askClear }));
    };
    const doClear = () => {
      clearTimeout(confirmTimer);
      const before = valueOf(c);
      $$('input[data-opt]', c).forEach((i) => { i.checked = false; });
      $('textarea.other', c).value = '';
      $('input.comment', c).value = '';
      c._sync();
      updateFooter();
      wrap.textContent = '';
      wrap.append(
        h('span', { class: 'muted small', role: 'status', text: 'Cleared · ' }),
        h('button', {
          class: 'link', title: 'Put back the answer to ' + key, text: 'Undo',
          onclick: () => { setCardValue(c, before); updateFooter(); showClear(); },
        })
      );
      c._undoShown = true;
    };
    function askClear() {
      const v = valueOf(c);
      if (!v.letters.length && !v.other.trim() && !v.comment.trim()) return;
      if (!v.other.trim() && !v.comment.trim()) { doClear(); return; }
      wrap.textContent = '';
      wrap.append(
        h('span', { class: 'muted small', text: 'Clear your text too? ' }),
        h('button', { class: 'link', text: 'Clear', onclick: doClear }),
        h('button', { class: 'link', text: 'Keep', onclick: showClear })
      );
      confirmTimer = setTimeout(showClear, 6000);
    }
    // Editing the question again ends the undo (the edit is the new answer).
    const onEdit = (e) => { if (e.target.closest('details.discuss')) return; if (c._undoShown) { c._undoShown = false; showClear(); } };
    c.addEventListener('change', onEdit);
    c.addEventListener('input', onEdit);
    showClear();
  }

  // ───────────── review (open approval gate) ─────────────

  let review = null;

  /** One rendered stage document, collapsible, with a link to the markdown. */
  function artifactDetails(a, open) {
    return h('details', { class: 'artifact', open }, [
      h('summary', {}, [
        h('span', { class: 'artifact-name', text: a.name }),
        h('button', {
          class: 'link', text: 'Open markdown',
          onclick: (e) => { e.preventDefault(); vscode.postMessage({ type: 'openArtifact', relPath: a.relPath }); },
        }),
      ]),
      a.html ? h('div', { class: 'md', html: a.html }) : h('p', { class: 'muted', text: a.note || '' }),
    ]);
  }

  function reviewSection() {
    const r = review;
    const feedback = h('textarea', {
      id: 'gate-text', rows: '3',
      placeholder: 'Feedback for the agent: required for "Request changes" and "Send other reply", optional for "Approve"',
      'aria-label': 'Feedback for the ' + r.stageName + ' approval',
    });
    const send = (action) => () => {
      if (action !== 'approve' && !feedback.value.trim()) {
        feedback.focus();
        toast(action === 'changes' ? 'Describe what should change first.' : 'Write your reply first.', 'warn');
        return;
      }
      vscode.postMessage({ type: 'gate', action, text: feedback.value });
    };
    const docs = r.artifacts.length
      ? r.artifacts.map((a, i) => artifactDetails(a, i === 0))
      : [h('p', { class: 'muted', text: 'No document found in this stage\'s folder. The chat message may name what to review.' })];
    return h('section', { class: 'review', id: 'review', 'data-stage': r.stage, 'aria-labelledby': 'review-title' }, [
      h('div', { class: 'card-head' }, [
        h('span', { class: 'pill warn', text: 'Approval needed' }),
        h('h2', { id: 'review-title', text: r.stageName }),
      ]),
      h('p', { class: 'muted', text: 'The agent finished this stage and is waiting for your decision.' + (r.next ? ' If you approve, the workflow continues to ' + r.next + '.' : '') }),
      r.exactLabels ? h('p', { class: 'readonly-note', text: 'Plan Approval at Code Generation only accepts the exact labels shown in the chat menu. If Approve is not accepted, reply in the Kiro chat.' }) : null,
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
  function syncReview(next) {
    const existing = $('#review');
    const typed = existing ? $('#gate-text', existing).value : '';
    const sameStage = existing && next && existing.dataset.stage === next.stage;
    review = next;
    if (sameStage) {
      return; // keep it as is (the person may be typing)
    }
    if (existing) existing.remove();
    if (!next) return;
    const el = reviewSection();
    if (typed) $('#gate-text', el).value = typed;
    main.prepend(el);
    applyLocks();
  }

  function renderDoc() {
    main.textContent = '';
    banner.hidden = true;
    // At an open gate, the stage's own answers are background for the review:
    // fold them into one collapsed, clearly locked section.
    const locked = !!(review && doc && doc.stage === review.stage);
    let container = main;
    if (review) {
      main.append(reviewSection());
    }
    if (locked) {
      const body = h('div', { class: 'locked-body' });
      main.append(h('details', { class: 'locked' }, [
        h('summary', {}, [
          h('span', { class: 'section-heading', text: 'Your answers' }),
          h('span', { class: 'muted', text: '· ' + doc.sections.length + (doc.sections.length === 1 ? ' question' : ' questions') + ' · locked while the stage waits for approval' }),
        ]),
        body,
      ]));
      container = body;
    } else if (review) {
      main.append(h('h2', { class: 'section-heading', text: 'Questions' }));
    }
    container.append(fileBar());
    if (!doc) {
      container.append(h('p', { class: 'muted', text: files.length ? 'Select a questions file.' : 'No questions file in the active intent yet. This tab updates when the agent writes one.' }));
      return;
    }
    if (doc.readOnly && !locked) {
      container.append(h('div', { class: 'readonly-note', role: 'note' }, [
        h('span', { class: 'lock', 'aria-hidden': 'true', text: '🔒' }),
        h('span', { text: doc.readOnly }),
      ]));
    }
    if (doc.preambleHtml) {
      container.append(h('details', { class: 'preamble' }, [
        h('summary', { text: 'Context and sources the agent used' }),
        h('div', { class: 'md', html: doc.preambleHtml }),
      ]));
    }
    initial = {};
    const drafts = Object.assign({}, doc.drafts || {}, pendingLocal || {});
    doc.sections.forEach((s) => {
      if (s.checkpoint) {
        container.append(checkpointCard(s));
        return;
      }
      const c = card(s);
      container.append(c);
      // The baseline is the file as the form shows it; a draft goes on top.
      initial[s.key] = ser(valueOf(c));
      if (drafts[s.key] && !readOnly()) setCardValue(c, drafts[s.key]);
      doc.interstitials.filter((i) => i.afterKey === s.key).forEach((i) => container.append(h('div', { class: 'md interstitial', html: i.html })));
    });
    draftKeys = new Set(Object.keys(doc.drafts || {}));
    lastSent = {};
    conflicts = Object.assign({}, doc.conflicts || {});
    if ((doc.removedDrafts || []).length) {
      banner.textContent = 'The agent removed ' + doc.removedDrafts.join(', ') + ', so your answer to it was dropped.';
      banner.hidden = false;
    }
    const editable = !doc.readOnly && doc.sections.some((s) => !s.checkpoint);
    // A file holding only a checkpoint (Plan Approval) has nothing to save.
    if (editable) {
      const missing = h('textarea', { rows: '2', placeholder: 'A decision the agent should ask about but did not…', 'aria-label': 'Missing question' });
      main.append(
        h('section', { class: 'card missing' }, [
          h('h2', { text: 'Missing a question?' }),
          missing,
          h('div', { class: 'row' }, [h('button', {
            class: 'secondary', 'data-send': '1',
            onclick: () => {
              if (!missing.value.trim()) { missing.focus(); return; }
              vscode.postMessage({ type: 'missing', text: missing.value });
              missing.value = '';
            },
            text: 'Suggest to the agent as Q' + doc.nextNumber,
          })]),
        ])
      );
    }
    const firstOpen = () => {
      const c = cardsEl().find((x) => !isAnswered(x));
      if (c) { c.scrollIntoView({ behavior: 'smooth', block: 'center' }); const i = $('input[data-opt]', c); if (i) i.focus(); }
    };
    main.append(h('footer', { class: 'footer' }, [
      h('button', { class: 'secondary', onclick: () => vscode.postMessage({ type: 'openFile' }), text: 'Open markdown' }),
      h('button', { class: 'secondary', onclick: () => { pendingLocal = null; vscode.postMessage({ type: 'refresh' }); }, text: 'Reload' }),
      editable ? h('button', { id: 'footer-count', class: 'link', onclick: firstOpen }) : null,
      h('span', { id: 'footer-status', class: 'muted', role: 'status', 'aria-live': 'polite' }),
      editable ? h('button', {
        id: 'btn-continue',
        onclick: () => { sendDrafts(); vscode.postMessage({ type: 'continue' }); },
        text: 'Continue workflow',
      }) : null,
    ]));
    pendingLocal = null;
    showConflicts();
    updateFooter(true);
    applyLocks();
    // Send drafts the form holds that the extension does not have yet (typed before a redraw).
    if (editable) scheduleDrafts();
  }

  /** Edits typed but not yet sent when a redraw comes in, re-applied after it. */
  let pendingLocal = null;

  // ───────────── messages ─────────────

  window.addEventListener('message', (event) => {
    const m = event.data;
    switch (m.type) {
      case 'render': {
        files = m.files || [];
        agent = m.agent || agent;
        if (doc && m.doc && doc.relPath === m.doc.relPath && !readOnly()) {
          pendingLocal = {};
          cardsEl().forEach((c) => { if (ser(valueOf(c)) !== initial[c.dataset.key]) pendingLocal[c.dataset.key] = valueOf(c); });
        } else {
          pendingLocal = null;
        }
        doc = m.doc;
        const typed = $('#gate-text') ? $('#gate-text').value : '';
        const sameGate = review && m.review && review.stage === m.review.stage;
        review = m.review || null;
        renderHeader(m.header);
        renderDoc();
        if (sameGate && typed && $('#gate-text')) $('#gate-text').value = typed;
        if (m.scrollTop) window.scrollTo(0, 0);
        break;
      }
      case 'meta':
        files = m.files || files;
        agent = m.agent || agent;
        renderHeader(m.header);
        syncReview(m.review || null);
        break;
      case 'gateSent':
        if ($('#gate-text')) $('#gate-text').value = '';
        break;
      case 'agent':
        agent = m.agent;
        renderAgent();
        break;
      case 'saveStatus': {
        saveState = m;
        if (m.conflicts) {
          conflicts = Object.assign({}, m.conflicts);
          showConflicts();
        }
        (m.savedKeys || []).forEach((key) => {
          const c = cardByKey(key);
          draftKeys.delete(key);
          if (!c) return;
          // The file now holds what was sent; edits made since stay pending.
          if (lastSent[key] === undefined || ser(valueOf(c)) === lastSent[key]) initial[key] = ser(valueOf(c));
          delete lastSent[key];
          c.classList.add('answered');
          const st = $('.state', c);
          if (st) st.textContent = 'answered in file';
        });
        updateFooter(true);
        break;
      }
      case 'empty':
        agent = m.agent || agent;
        header.textContent = '';
        main.textContent = '';
        main.append(h('p', { class: 'muted', text: m.message }));
        break;
      case 'toast':
        toast(m.text, m.level);
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
