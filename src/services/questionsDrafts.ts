/**
 * Per-question drafts for the AIDLC Questions tab, and how they are merged into
 * a questions file that may have changed under them (the agent edits the file
 * from the chat while the person fills in the form).
 *
 * A draft remembers what the person saw when they answered: a fingerprint of
 * the question (title, context, options) and the `[Answer]:` value in the file.
 * Merging re-reads the file and, question by question:
 * - writes the draft when the question and its answer line are as they were;
 * - keeps the draft but reports a conflict when the agent changed the
 *   question, changed the answer line, or removed the question.
 *
 * No `vscode` import, so this can be exercised from Node directly.
 */
import { createHash } from 'crypto';
import { applyAnswers, formatAnswer, parseQuestions, QuestionSection } from './questionsParser';

export interface AnswerValue {
  letters: string[];
  other: string;
  comment: string;
}

export interface Draft extends AnswerValue {
  /** Fingerprint of the question when the person started answering it. */
  baseFp: string;
  /** The `[Answer]:` value in the file at that time. */
  baseRaw: string;
  updatedAt: number;
}

export type DraftState = 'ok' | 'question-changed' | 'answer-changed' | 'deleted';

export interface MergeResult {
  text: string;
  /** Drafts written into `text`. */
  written: string[];
  /** Drafts the file already matches (nothing to write). */
  settled: string[];
  /** Drafts kept because the file changed under them. */
  conflicts: Record<string, DraftState>;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** What the person sees of a question; the answer line is not part of it. */
export function questionFingerprint(s: QuestionSection): string {
  const parts = [s.kind, norm(s.title), norm(s.body), ...s.options.map((o) => `${o.letter ?? ''}|${norm(o.text)}`)];
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

export function draftValue(section: QuestionSection, d: AnswerValue): string {
  return formatAnswer(section, d.letters, d.other, d.comment);
}

/** How a draft relates to the question as it is now in the file. */
export function evaluateDraft(d: Draft, section: QuestionSection | undefined): DraftState {
  if (!section || section.checkpoint) {
    return 'deleted';
  }
  if (questionFingerprint(section) !== d.baseFp) {
    return 'question-changed';
  }
  const raw = section.answer.raw;
  if (raw !== d.baseRaw && raw !== draftValue(section, d)) {
    return 'answer-changed';
  }
  return 'ok';
}

export function mergeDrafts(text: string, drafts: Record<string, Draft>): MergeResult {
  const doc = parseQuestions(text);
  const byKey = new Map(doc.sections.map((s) => [s.key, s]));
  const values: Record<string, string> = {};
  const settled: string[] = [];
  const conflicts: Record<string, DraftState> = {};
  for (const [key, d] of Object.entries(drafts)) {
    const section = byKey.get(key);
    const state = evaluateDraft(d, section);
    if (state !== 'ok' || !section) {
      conflicts[key] = state;
      continue;
    }
    const value = draftValue(section, d);
    if (value === section.answer.raw) {
      settled.push(key);
    } else {
      values[key] = value;
    }
  }
  const written = Object.keys(values);
  return { text: written.length ? applyAnswers(text, values) : text, written, settled, conflicts };
}
