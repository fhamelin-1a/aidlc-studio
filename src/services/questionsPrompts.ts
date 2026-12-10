/**
 * Prompt texts AIDLC Studio sends to the agent about a questions file.
 *
 * They follow the core stage protocol: an existing questions file is never
 * renumbered, a new question takes the next unused number, every ordinary
 * question ends with `X. Other (please specify)`, and `[Answer]:` tags written
 * by the agent start blank. Discussion prompts explicitly ask the agent not to
 * answer for the person and not to move the workflow on.
 */

import type { DiscussKind } from '../types/questionsProtocol';

/**
 * Discussion kinds:
 * - clarify: "Ask about this question" - explain it; no edit expected.
 * - challenge: "This question is wrong or incomplete" - re-check its
 *   assumptions and fix it (covers both "your premise is wrong" and
 *   "change it like this").
 */
export type { DiscussKind };

export interface QuestionRef {
  key: string;
  title: string;
}

const HOLD =
  'Do not answer the question for me, do not log an answer, and do not continue the workflow yet; ' +
  'I will answer from AIDLC Studio.';

const EDIT_RULES =
  'If the question or its options need to change, edit that question in place in the file: keep its number, ' +
  'keep `X. Other (please specify)` as the last option and leave its `[Answer]:` blank. Do not renumber or reorder other questions.';

const quote = (s: string) => s.replace(/\s+/g, ' ').trim();

export function discussPrompt(kind: DiscussKind, file: string, q: QuestionRef, text: string): string {
  const ref = `${q.key} in \`${file}\` ("${quote(q.title)}")`;
  const user = text.trim();
  switch (kind) {
    case 'clarify':
      return [
        `[AIDLC Studio] Clarification request about ${ref}.`,
        user ? `My question: ${user}` : 'Please explain why this question is asked.',
        'Explain why this question matters for this stage, what each option implies for the work, and which sources or assumptions led to it.',
        EDIT_RULES,
        HOLD,
      ].join('\n\n');
    case 'challenge':
      return [
        `[AIDLC Studio] I think ${ref} is wrong or incomplete.`,
        `What I think is wrong, or what I would change: ${user || '(no details given)'}`,
        'Re-check the assumptions behind this question and its options against the sources you used, and say which hold and which do not. ' +
          'If I asked for a specific change, apply it unless it conflicts with the sources (then explain). ' +
          'If the question is unnecessary, say so; if it is wrong or incomplete, fix it.',
        EDIT_RULES,
        'Tell me briefly what you changed in the file, if anything.',
        HOLD,
      ].join('\n\n');
  }
}

export function missingQuestionPrompt(file: string, nextNumber: number, text: string): string {
  return [
    `[AIDLC Studio] A question seems to be missing from \`${file}\`.`,
    `What I think is missing: ${text.trim()}`,
    `If it is relevant for this stage, add it at the end of the file as \`## Q${nextNumber}.\` (the next unused number), ` +
      'with the trade label, short context, lettered options ending with `X. Other (please specify)`, and a blank `[Answer]:`. ' +
      'If you think it is not needed, explain why instead.',
    HOLD,
  ].join('\n\n');
}

export function continuePrompt(file: string, answeredKeys: string[], openKeys: string[]): string {
  const answered = answeredKeys.length ? answeredKeys.join(', ') : 'none';
  return [
    `[AIDLC Studio] I answered the questions in \`${file}\` directly in the file (answered: ${answered}).`,
    openKeys.length
      ? `Still unanswered: ${openKeys.join(', ')}. Read the file, then ask me only about those.`
      : 'Read the answers from the file, check them for ambiguity or contradictions as the stage protocol requires, and continue the workflow.',
  ].join('\n\n');
}
