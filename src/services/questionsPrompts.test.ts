import { describe, expect, it } from 'vitest';
import { continuePrompt, discussPrompt, missingQuestionPrompt } from './questionsPrompts';

const FILE = 'aidlc/spaces/default/intents/x/inception/requirements-analysis/requirements-analysis-questions.md';

describe('discussPrompt', () => {
  it('asks for an explanation and holds the workflow', () => {
    const p = discussPrompt('clarify', FILE, { key: 'Q2', title: 'Which  repos?' }, 'why this?');
    expect(p).toContain('Q2 in `' + FILE + '` ("Which repos?")');
    expect(p).toContain('My question: why this?');
    expect(p).toMatch(/do not continue the workflow yet/);
  });

  it('asks to re-check and fix the question in place', () => {
    const p = discussPrompt('challenge', FILE, { key: 'Q2', title: 'Which repos?' }, 'deployment is out of scope');
    expect(p).toContain('wrong or incomplete');
    expect(p).toContain('keep its number');
    expect(p).toContain('`X. Other (please specify)`');
  });
});

describe('missingQuestionPrompt', () => {
  it('names the next free number', () => {
    expect(missingQuestionPrompt(FILE, 13, 'rollout window')).toContain('`## Q13.`');
  });
});

describe('continuePrompt', () => {
  it('continues when everything is answered', () => {
    const p = continuePrompt(FILE, ['Q1', 'Q2'], []);
    expect(p).toContain('answered: Q1, Q2');
    expect(p).toMatch(/continue the workflow/);
  });

  it('asks only about open questions otherwise', () => {
    expect(continuePrompt(FILE, ['Q1'], ['Q2'])).toContain('Still unanswered: Q2');
  });
});
