import { Stage, StageStatus, WorkflowState } from '../types';

/**
 * Pure workflow-status helpers for the Questions tab: which stage is current,
 * which questions files are editable, and the progress shown in the header.
 */

const PHASE_NAMES = ['Initialization', 'Ideation', 'Inception', 'Construction', 'Operation'];
const SCOPE_SKIP_REASON = 'Scope excludes this stage';
const EDITABLE_STATUSES: StageStatus[] = ['active', 'revised'];

export interface StateHeader {
  stage?: string;
  next?: string;
  status?: string;
  total?: number;
  completed?: number;
}

/** Reads the `- **Field**: value` lines of `aidlc-state.md` the tab needs. */
export function parseStateHeader(text: string): StateHeader {
  const field = (k: string) => text.match(new RegExp(`^\\s*-\\s*\\*\\*${k}\\*\\*:\\s*(.+)$`, 'im'))?.[1].trim();
  const num = (k: string) => {
    const raw = field(k);
    const v = raw === undefined ? NaN : Number(raw);
    return Number.isFinite(v) ? v : undefined;
  };
  // "Execution Plan Summary" counts only the stages in scope.
  return {
    stage: field('Current Stage'),
    next: field('Next Stage'),
    status: field('Status'),
    total: num('Total Stages'),
    completed: num('Completed'),
  };
}

/** Stages in scope: drops stages the scope excludes, keeps runtime skips ([S]). */
export function stagesInScope(state: WorkflowState | null): Stage[] {
  return state ? state.stages.filter((s) => s.skipReason !== SCOPE_SKIP_REASON) : [];
}

export function stageStatus(state: WorkflowState | null, slug: string): StageStatus | undefined {
  return state?.stages.find((s) => s.slug === slug)?.status;
}

/** Returns why a stage's questions are read-only, or undefined when editable. */
export function readOnlyReason(slug: string, status: StageStatus | undefined, currentStage?: string): string | undefined {
  if (status && EDITABLE_STATUSES.includes(status)) {
    return undefined;
  }
  if (!status && slug === currentStage) {
    return undefined;
  }
  switch (status) {
    case 'completed': return 'This stage is completed. Its answers are shown read-only.';
    case 'awaiting-approval': return 'This stage is waiting for your approval. Answers can no longer be changed here.';
    case 'skipped': return 'This stage was skipped. Its answers are shown read-only.';
    case 'pending': return 'This stage has not started yet.';
    default: return 'This file does not belong to the stage in progress. It is shown read-only.';
  }
}

/** The file to show first: the given stage's, else the first with open questions, else the first. */
export function pickDefaultFile<T extends { stage: string; open: number; relPath: string }>(files: T[], stage?: string): string | undefined {
  const byStage = stage ? files.find((f) => f.stage === stage) : undefined;
  return (byStage ?? files.find((f) => f.open > 0) ?? files[0])?.relPath;
}

/** In-scope stages grouped by phase, for the header's progress strip. */
export function phaseProgress(state: WorkflowState | null): { name: string; stages: { name: string; status: StageStatus }[] }[] {
  const stages = stagesInScope(state);
  return PHASE_NAMES.map((name, id) => ({
    name,
    stages: stages.filter((s) => s.phase === id).map((s) => ({ name: s.name, status: s.status })),
  })).filter((p) => p.stages.length > 0);
}

/** The stage whose approval gate is open, if any. */
export function openGate(state: WorkflowState | null): Stage | undefined {
  return state?.stages.find((s) => s.status === 'awaiting-approval' && !!s.slug);
}
