import { describe, expect, it } from 'vitest';
import { Draft, evaluateDraft, mergeDrafts, questionFingerprint } from './questionsDrafts';
import { applyAnswers, parseQuestions } from './questionsParser';

const FILE = `# Questions
## Q1. First?
- A. yes
- B. no
- X. Other (please specify)
[Answer]: A
## Q2. Second?
- A. one
- B. two
- X. Other (please specify)
[Answer]:
## Q3. Third?
- A. left
- B. right
- X. Other (please specify)
[Answer]: B
`;

/** A draft started on the file as given. */
function draft(text: string, key: string, letters: string[], other = '', comment = ''): Draft {
  const s = parseQuestions(text).sections.find((x) => x.key === key);
  if (!s) throw new Error(key);
  return { letters, other, comment, baseFp: questionFingerprint(s), baseRaw: s.answer.raw, updatedAt: 0 };
}

const answers = (text: string) => Object.fromEntries(parseQuestions(text).sections.map((s) => [s.key, s.answer.raw]));

describe('mergeDrafts', () => {
  it('writes drafts into an unchanged file', () => {
    const r = mergeDrafts(FILE, { Q1: draft(FILE, 'Q1', ['B'], '', 'mine'), Q2: draft(FILE, 'Q2', ['A']) });
    expect(r.written.sort()).toEqual(['Q1', 'Q2']);
    expect(r.conflicts).toEqual({});
    expect(answers(r.text)).toEqual({ Q1: 'B - mine', Q2: 'A', Q3: 'B' });
  });

  it('settles a draft the file already matches', () => {
    const r = mergeDrafts(FILE, { Q3: draft(FILE, 'Q3', ['B']) });
    expect(r.settled).toEqual(['Q3']);
    expect(r.text).toBe(FILE);
  });

  it('re-applies a draft when the agent changed other questions', () => {
    const d = { Q1: draft(FILE, 'Q1', ['B']) };
    const agentEdit = FILE.replace('Second?', 'Second, reworded?') + '## Q4. New?\n- A. ok\n- X. Other (please specify)\n[Answer]:\n';
    const r = mergeDrafts(agentEdit, d);
    expect(r.written).toEqual(['Q1']);
    expect(answers(r.text).Q1).toBe('B');
    expect(r.text).toContain('Q4. New?');
  });

  it('keeps a draft and reports a conflict when its question changed', () => {
    const d = { Q2: draft(FILE, 'Q2', ['B']) };
    const r = mergeDrafts(FILE.replace('Second?', 'Second, reworded?'), d);
    expect(r.conflicts).toEqual({ Q2: 'question-changed' });
    expect(r.written).toEqual([]);
  });

  it('keeps a draft and reports a conflict when its answer was written elsewhere', () => {
    const d = { Q2: draft(FILE, 'Q2', ['B']) };
    const r = mergeDrafts(applyAnswers(FILE, { Q2: 'A - from the chat' }), d);
    expect(r.conflicts).toEqual({ Q2: 'answer-changed' });
    expect(answers(r.text).Q2).toBe('A - from the chat');
  });

  it('reports a removed question', () => {
    const withoutQ3 = FILE.slice(0, FILE.indexOf('## Q3.'));
    expect(mergeDrafts(withoutQ3, { Q3: draft(FILE, 'Q3', ['A']) }).conflicts).toEqual({ Q3: 'deleted' });
  });
});

describe('evaluateDraft', () => {
  it('accepts a file that already holds the draft', () => {
    const d = draft(FILE, 'Q2', ['B']);
    const s = parseQuestions(applyAnswers(FILE, { Q2: 'B' })).sections[1];
    expect(evaluateDraft(d, s)).toBe('ok');
  });
});
