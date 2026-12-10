/**
 * Pure helpers for the Intent view: parse what the AI-DLC engine writes for an
 * intent (state fields, audit trail, active directive, guard refusals) and turn
 * it into a plain-language picture of where the work stands.
 *
 * No `vscode` import, so these can be exercised from Node directly.
 */

export interface AuditEvent {
  title: string;
  timestamp: string;
  event: string;
  fields: Record<string, string>;
}

export interface TimelineEntry {
  timestamp: string;
  kind: 'stage' | 'gate' | 'answer' | 'decision' | 'phase' | 'problem' | 'other';
  text: string;
  stage?: string;
}

export type WaitKind = 'blocked' | 'approval' | 'plan-approval' | 'questions' | 'working' | 'idle' | 'done';

export interface WaitInfo {
  kind: WaitKind;
  title: string;
  detail?: string;
  stage?: string;
  since?: string;
  /** Ways out the engine offers (recovery asks). */
  options?: { text: string; needsYou: boolean }[];
}

export interface DirectiveInfo {
  kind?: string;
  ask_type?: string;
  stage?: string;
  remedies?: { op?: string; action?: string; interaction?: string }[];
}

export interface GuardRefusal {
  code?: string;
  blockedAction?: string;
  stage?: string;
  userMessage?: string;
}

/** Every `- **Key**: value` line of a markdown file (first occurrence wins). */
export function boldFields(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^\s*-\s*\*\*([^*]+)\*\*:[ \t]*(.*)$/gm)) {
    const key = m[1].trim();
    if (!(key in out)) {
      out[key] = m[2].trim();
    }
  }
  return out;
}

/** Splits an audit shard into its `## Title` blocks with `**Key**: value` fields. */
export function parseAuditEvents(text: string): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const block of text.split(/^## /m).slice(1)) {
    const lines = block.split('\n');
    const title = lines[0].trim();
    const fields: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const m = line.match(/^\*\*([^*]+)\*\*:[ \t]*(.*)$/);
      if (m && !(m[1].trim() in fields)) {
        fields[m[1].trim()] = m[2].trim();
      }
    }
    if (fields.Event && fields.Timestamp) {
      events.push({ title, timestamp: fields.Timestamp, event: fields.Event, fields });
    }
  }
  return events;
}

const slugName = (slug?: string) =>
  (slug ?? '').split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

const short = (s: string | undefined, n = 140) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** When the latest STAGE_AWAITING_APPROVAL for `stage` was written. */
export function waitingSince(events: AuditEvent[], stage: string): string | undefined {
  return events
    .filter((e) => e.event === 'STAGE_AWAITING_APPROVAL' && e.fields.Stage === stage)
    .map((e) => e.timestamp)
    .sort()
    .pop();
}

export interface WaitInput {
  status?: string;
  currentStage?: string;
  gateStage?: string;
  gateSince?: string;
  directive?: DirectiveInfo;
  refusals: GuardRefusal[];
  openQuestions: { stage: string; open: number }[];
  planApprovalPending?: string;
  agentStatus?: 'idle' | 'in_progress' | 'failed' | 'unknown';
  isActive: boolean;
}

/** One sentence on what the workflow is waiting for, most blocking first. */
export function describeWait(i: WaitInput): WaitInfo {
  const stageName = slugName(i.currentStage);
  if (i.directive?.kind === 'ask' && i.directive.ask_type === 'guard-recovery') {
    const refusal = i.refusals.find((r) => !i.directive?.stage || !r.stage || r.stage === i.directive.stage) ?? i.refusals[0];
    return {
      kind: 'blocked',
      stage: i.directive.stage,
      title: `Blocked by an engine check at ${slugName(i.directive.stage) || stageName}`,
      detail: refusal?.userMessage ?? 'The engine refused the last step and is waiting for a recovery choice.',
      options: (i.directive.remedies ?? [])
        .filter((r) => r.action)
        .map((r) => ({ text: r.action as string, needsYou: r.interaction === 'human-input' })),
    };
  }
  if (/^complet/i.test(i.status ?? '')) {
    return { kind: 'done', title: 'Workflow completed' };
  }
  if (i.planApprovalPending) {
    return { kind: 'plan-approval', stage: i.planApprovalPending, title: `Your plan approval for ${slugName(i.planApprovalPending)}` };
  }
  if (i.gateStage) {
    return { kind: 'approval', stage: i.gateStage, since: i.gateSince, title: `Your approval for ${slugName(i.gateStage)}` };
  }
  const open = i.openQuestions.find((q) => q.stage === i.currentStage && q.open > 0);
  if (open) {
    return { kind: 'questions', stage: open.stage, title: `${open.open} open question${open.open > 1 ? 's' : ''} for ${slugName(open.stage)}` };
  }
  if (i.isActive && i.agentStatus === 'in_progress') {
    return { kind: 'working', stage: i.currentStage, title: `The agent is working on ${stageName}` };
  }
  return {
    kind: 'idle',
    stage: i.currentStage,
    title: i.currentStage ? `At ${stageName}, nothing pending from you` : 'Not started',
    detail: i.isActive
      ? 'Send /aidlc in the workflow chat to carry on.'
      : 'This is not the active intent. Switch to it to carry on.',
  };
}

// ───────────────────── timeline grouped by stage ─────────────────────

export type StageOutcome = 'approved' | 'completed' | 'awaiting-approval' | 'skipped' | 'changes-requested' | 'in-progress';

export interface TimelineGroup {
  /** Stage slug, or undefined for workflow-level events (start, phase moves). */
  stage?: string;
  start: string;
  end: string;
  outcome?: StageOutcome;
  /** Events of this group, newest first; texts are relative to the stage. */
  entries: TimelineEntry[];
}

const STAGE_RELATIVE: Record<string, (f: Record<string, string>) => string | null> = {
  STAGE_STARTED: (f) => `Started${f.Agent ? ` (${f.Agent})` : ''}`,
  STAGE_COMPLETED: () => 'Completed',
  STAGE_SKIPPED: (f) => `Skipped${f.Reason ? `: ${short(f.Reason, 120)}` : ''}`,
  STAGE_AWAITING_APPROVAL: () => 'Waiting for approval',
  GATE_APPROVED: () => 'Approved',
  GATE_REJECTED: (f) => `Changes requested${f.Details ? `: ${short(f.Details, 120)}` : ''}`,
  CHANGES_REQUESTED: (f) => `Changes requested${f.Details ? `: ${short(f.Details, 120)}` : ''}`,
  PLAN_APPROVAL_RECORDED: (f) => `Plan approval: ${f.Details ?? 'recorded'}`,
  SUMMARY_CONFIRMATION_RECORDED: (f) => `Summary confirmed${f.Details ? `: ${short(f.Details, 60)}` : ''}`,
  QUESTION_ANSWERED: (f) => `Answered: ${short(f.Details, 140)}`,
  DECISION_RECORDED: (f) => `Asked: ${short(f.Decision, 140)}`,
  CHANGE_ACCEPTED: (f) => `Changed input accepted${f.Details ? `: ${short(f.Details, 100)}` : ''}`,
  ARTIFACT_REUSED: (f) => `Reused existing ${short(f.Artifacts, 80) || 'artifacts'}`,
  ERROR_LOGGED: (f) => `Error: ${short(f.Error, 160)}`,
  REVIEW_COMPLETED: (f) => `Review completed${f.Verdict ? ` (${f.Verdict})` : ''}`,
  REVIEW_REQUESTED: () => 'Review requested',
  STAGE_JUMPED: (f) => `Jump ${(f.Direction ?? '').toLowerCase()} from ${slugName(f.Source)} to ${slugName(f.Target)}`,
};

const KIND: Record<string, TimelineEntry['kind']> = {
  STAGE_STARTED: 'stage', STAGE_COMPLETED: 'stage', STAGE_SKIPPED: 'stage',
  STAGE_AWAITING_APPROVAL: 'gate', GATE_APPROVED: 'gate', GATE_REJECTED: 'gate', CHANGES_REQUESTED: 'gate',
  PLAN_APPROVAL_RECORDED: 'gate', SUMMARY_CONFIRMATION_RECORDED: 'gate',
  QUESTION_ANSWERED: 'answer', DECISION_RECORDED: 'decision', CHANGE_ACCEPTED: 'decision', ARTIFACT_REUSED: 'decision',
  ERROR_LOGGED: 'problem', REVIEW_COMPLETED: 'other', REVIEW_REQUESTED: 'other', STAGE_JUMPED: 'phase',
};

const OUTCOME: Record<string, StageOutcome> = {
  STAGE_STARTED: 'in-progress', STAGE_AWAITING_APPROVAL: 'awaiting-approval', GATE_APPROVED: 'approved',
  STAGE_COMPLETED: 'completed', STAGE_SKIPPED: 'skipped', GATE_REJECTED: 'changes-requested', CHANGES_REQUESTED: 'changes-requested',
};

/**
 * Groups the human-relevant events by the stage they belong to, in runs: a
 * stage reopened later gets a second group. Events without a `Stage` field are
 * given to the stage running at the time. Groups come newest first.
 */
export function groupTimeline(events: AuditEvent[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  let running: string | undefined;
  let current: TimelineGroup | undefined;
  const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  for (const e of sorted) {
    const f = e.fields;
    if (e.event === 'STAGE_STARTED' && f.Stage) {
      running = f.Stage;
    }
    if (e.event === 'STAGE_JUMPED' && f.Target) {
      // The jump opens a new run of its target stage.
      running = f.Target;
      current = undefined;
    }
    let stage: string | undefined = e.event === 'STAGE_JUMPED' ? f.Target : f.Stage ?? running;
    let text: string | null;
    let kind = KIND[e.event];
    if (STAGE_RELATIVE[e.event]) {
      text = STAGE_RELATIVE[e.event](f);
    } else if (e.event === 'WORKFLOW_STARTED' || e.event === 'WORKSPACE_INITIALISED') {
      stage = current?.stage;
      kind = 'phase';
      text = `Workflow started${f.Scope ? ` (scope ${f.Scope})` : ''}`;
    } else if (e.event === 'PHASE_STARTED' || e.event === 'PHASE_SKIPPED' || e.event === 'PHASE_COMPLETED') {
      // Phase moves are shown by the group headers; keep only skips.
      if (e.event !== 'PHASE_SKIPPED') {
        continue;
      }
      stage = current?.stage;
      kind = 'phase';
      text = `${slugName(f.Phase)} phase skipped${f.Reason ? `: ${short(f.Reason, 80)}` : ''}`;
    } else {
      continue;
    }
    if (!text) {
      continue;
    }
    if (!current || current.stage !== stage) {
      current = { stage, start: e.timestamp, end: e.timestamp, entries: [] };
      groups.push(current);
    }
    current.end = e.timestamp;
    current.entries.push({ timestamp: e.timestamp, kind: kind ?? 'other', text, stage });
    if (stage && OUTCOME[e.event]) {
      // Approved/completed wins over a later "completed" restating it.
      if (!(current.outcome === 'approved' && OUTCOME[e.event] === 'completed')) {
        current.outcome = OUTCOME[e.event];
      }
    }
    if (e.event === 'STAGE_COMPLETED' || e.event === 'STAGE_SKIPPED') {
      if (running === f.Stage) {
        running = undefined;
      }
    }
  }
  for (const g of groups) {
    g.entries.reverse();
  }
  return groups.reverse();
}
