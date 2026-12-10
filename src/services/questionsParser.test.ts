import { describe, expect, it } from 'vitest';
import { applyAnswers, formatAnswer, parseAnswer, parseQuestions } from './questionsParser';

const FILE = `# Requirements Analysis — Questions
Initial description: make the mapping fail closed. [desc]
## Knowledge Used
| Source | Why |
|---|---|
| codekb | context |
## Q1. [Developer] How should the app tell a deployed environment from local development?
Today nothing marks the phase.
- A. Fail closed by default; local development opts out
- B. Fail open by default; deployments opt in
- C. Infer it from \`PAAS_NAME\`
- X. Other (please specify)
[Answer]:
## Q2. Which repos are in scope? (select all that apply)
- A. agents
- B. deployment
- X. Other (please specify)
[Answer]: A, B
## Q3a. Follow-up: which page holds the requirements?
- A. I'll paste the URL
- B. None after all — analyze from the answers already gathered
- X. Other (please specify)
[Answer]: B. None after all — analyze from the answers already gathered
\`\`\`
## Q9. not a question, inside a code block
[Answer]: ignored
\`\`\`
## Consolidated Summary Confirmation
Summary of the requirements.
- Looks correct
- Request changes
[Answer]:
`;

describe('parseQuestions', () => {
  const doc = parseQuestions(FILE);

  it('finds the answerable sections and keeps the rest as preamble', () => {
    expect(doc.sections.map((s) => s.key)).toEqual(['Q1', 'Q2', 'Q3a', expect.stringMatching(/^S\d+$/)]);
    expect(doc.preamble).toContain('## Knowledge Used');
    expect(doc.openCount).toBe(2);
  });

  it('reads the trade label, body, options and the Other option', () => {
    const q1 = doc.sections[0];
    expect(q1.trade).toBe('Developer');
    expect(q1.title).toBe('How should the app tell a deployed environment from local development?');
    expect(q1.body).toBe('Today nothing marks the phase.');
    expect(q1.options.map((o) => o.letter)).toEqual(['A', 'B', 'C', 'X']);
    expect(q1.options[3].isOther).toBe(true);
    expect(q1.answered).toBe(false);
  });

  it('marks "select all that apply" questions as multi-select', () => {
    expect(doc.sections[1].multiSelect).toBe(true);
    expect(doc.sections[1].answer.letters).toEqual(['A', 'B']);
  });

  it('accepts follow-up numbers and drops an echoed option label', () => {
    const q3a = doc.sections[2];
    expect(q3a.kind).toBe('question');
    expect(q3a.number).toBe(3);
    expect(q3a.answer.letters).toEqual(['B']);
    expect(q3a.answer.otherText).toBe('');
    expect(q3a.answer.comment).toBeUndefined();
  });

  it('treats unlettered options as a summary confirmation', () => {
    const conf = doc.sections[3];
    expect(conf.kind).toBe('confirmation');
    expect(conf.options.map((o) => o.text)).toEqual(['Looks correct', 'Request changes']);
  });

  it('ignores headings and answers inside code blocks', () => {
    expect(doc.sections.some((s) => s.title.includes('inside a code block'))).toBe(false);
  });

  it('marks Plan Approval as a protected checkpoint', () => {
    const plan = parseQuestions(`# Code Generation — Questions
## Plan Approval
Approve this exact plan?
[Approval Fingerprint]: sha256:v3:abc
[Planned Source]: def
- Approve Plan
- Request Changes
[Answer]:
`).sections[0];
    expect(plan.checkpoint).toBe('plan-approval');
    expect(plan.checkpointFingerprint).toBe('sha256:v3:abc');
    expect(plan.body).toBe('Approve this exact plan?');
  });
});

describe('parseAnswer', () => {
  const options = parseQuestions(FILE).sections[0].options;

  it.each([
    ['A', ['A'], '', undefined],
    ['A, C', ['A', 'C'], '', undefined],
    ['C and X: hi', ['C', 'X'], 'hi', undefined],
    ['B - because prod, really', ['B'], '', 'because prod, really'],
    ['X: use PAAS_NAME, but also K8S', ['X'], 'use PAAS_NAME, but also K8S', undefined],
    ['I prefer B', ['X'], 'I prefer B', undefined],
  ])('%s', (raw, letters, other, comment) => {
    const a = parseAnswer(raw, options, 'question');
    expect(a.letters).toEqual(letters);
    expect(a.otherText).toBe(other);
    expect(a.comment).toBe(comment);
  });

  it('matches a confirmation label loosely', () => {
    const conf = parseQuestions(FILE).sections[3];
    expect(parseAnswer('Looks correct.', conf.options, 'confirmation').label).toBe('Looks correct');
  });
});

describe('formatAnswer', () => {
  const q1 = parseQuestions(FILE).sections[0];

  it('orders letters as in the file and puts Other last', () => {
    expect(formatAnswer(q1, ['X', 'C', 'A'], 'my, other', 'note')).toBe('A, C, X: my, other - note');
  });

  it('adds a note after a single letter', () => {
    expect(formatAnswer(q1, ['B'], '', 'why')).toBe('B - why');
  });

  it('round-trips through parseAnswer', () => {
    const raw = formatAnswer(q1, ['A', 'X'], 'see FOO-1', '');
    expect(parseAnswer(raw, q1.options, 'question')).toMatchObject({ letters: ['A', 'X'], otherText: 'see FOO-1' });
  });
});

describe('applyAnswers', () => {
  it('rewrites only the given answer lines', () => {
    const out = applyAnswers(FILE, { Q1: 'A' });
    const changed = FILE.split('\n').filter((line, i) => line !== out.split('\n')[i]);
    expect(changed).toEqual(['[Answer]:']);
    expect(parseQuestions(out).sections[0].answer.letters).toEqual(['A']);
  });

  it('keeps Windows line endings', () => {
    const crlf = FILE.replace(/\n/g, '\r\n');
    const out = applyAnswers(crlf, { Q1: 'B' });
    expect(out.split('\r\n')).toHaveLength(crlf.split('\r\n').length);
  });

  it('never writes a Plan Approval answer', () => {
    const plan = `## Plan Approval
[Approval Fingerprint]: sha256:v3:abc
- Approve Plan
- Request Changes
[Answer]:
`;
    const key = parseQuestions(plan).sections[0].key;
    expect(applyAnswers(plan, { [key]: 'Approve Plan' })).toBe(plan);
  });
});
