/**
 * Messages between the AIDLC Questions panel (extension host) and its page
 * (webview). Types only: both `src/views/questionsPanel.ts` and
 * `src/webview/questions.ts` import them, so neither side can drift.
 */

export type AgentStatus = 'idle' | 'in_progress' | 'failed' | 'unknown';
export type DeliveryMode = 'direct' | 'prefill' | 'clipboard';

export interface AgentState {
  sessionId?: string;
  status: AgentStatus;
  mode: DeliveryMode;
  reason?: string;
}

export interface HeaderView {
  workspace: string;
  intent: string;
  scope?: string;
  currentStage?: string;
  status?: string;
  completed: number;
  total: number;
  phases: { name: string; stages: { name: string; status: string }[] }[];
}

export interface FileEntry {
  relPath: string;
  stage: string;
  open: number;
  total: number;
  readOnly: boolean;
  current: boolean;
}

export interface AnswerValue {
  letters: string[];
  other: string;
  comment: string;
}

export interface OptionView {
  letter?: string;
  /** Raw option text; the value sent for unlettered confirmation options. */
  label: string;
  html: string;
  isOther: boolean;
}

export interface SectionView {
  key: string;
  kind: 'question' | 'confirmation';
  number?: number;
  trade?: string;
  titleHtml: string;
  bodyHtml: string;
  notesHtml: string;
  multi: boolean;
  options: OptionView[];
  answered: boolean;
  answer: AnswerValue & { raw: string };
  checkpoint?: 'plan-approval';
}

export interface ArtifactView {
  relPath: string;
  name: string;
  html: string | null;
  note?: string;
}

export type DraftState = 'ok' | 'question-changed' | 'answer-changed' | 'deleted';

export interface DocView {
  relPath: string;
  stage: string;
  /** Why the file is read-only, when it is. */
  readOnly?: string;
  checkpointReady: boolean;
  checkpointChoice?: string;
  checkpointDocs: ArtifactView[];
  preambleHtml: string;
  sections: SectionView[];
  interstitials: { afterKey: string; html: string }[];
  openCount: number;
  nextNumber: number;
  drafts: Record<string, AnswerValue>;
  conflicts: Record<string, DraftState>;
  removedDrafts: string[];
}

export interface ReviewView {
  stage: string;
  stageName: string;
  next?: string;
  artifacts: ArtifactView[];
  exactLabels: boolean;
}

export type SaveState = 'saved' | 'saving' | 'paused' | 'readonly' | 'conflict' | 'error';

export interface SaveStatus {
  state: SaveState;
  at?: string;
  message?: string;
  savedKeys?: string[];
  conflicts?: Record<string, DraftState>;
}

export type DiscussKind = 'clarify' | 'challenge';
export type GateAction = 'approve' | 'changes' | 'other';

/** Panel → page. */
export type ToPage =
  | { type: 'render'; header: HeaderView; files: FileEntry[]; agent: AgentState; doc: DocView | null; review: ReviewView | null; scrollTop?: boolean }
  | { type: 'meta'; header: HeaderView; files: FileEntry[]; agent: AgentState; review: ReviewView | null }
  | { type: 'agent'; agent: AgentState }
  | ({ type: 'saveStatus' } & SaveStatus)
  | { type: 'gateSent' }
  | { type: 'empty'; message: string; agent?: AgentState }
  | { type: 'toast'; text: string; level: 'info' | 'warn' | 'error' };

/** Page → panel. */
export type FromPage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'selectFile'; relPath: string }
  | { type: 'openFile' }
  | { type: 'drafts'; relPath: string; values: Record<string, AnswerValue | null> }
  | { type: 'resolve'; key: string; action: 'keep' | 'useFile' }
  | { type: 'continue' }
  | { type: 'discuss'; kind: DiscussKind; key: string; text: string }
  | { type: 'missing'; text: string }
  | { type: 'gate'; action: GateAction; text: string }
  | { type: 'checkpoint'; key: string; choice: string }
  | { type: 'openArtifact'; relPath: string };
