import { describe, expect, it } from 'vitest';
import { AuditEvent, boldFields, describeWait, groupTimeline, parseAuditEvents, waitingSince, WaitInput } from './intentInfo';

const ev = (timestamp: string, event: string, fields: Record<string, string> = {}): AuditEvent =>
  ({ title: event, timestamp, event, fields: { Event: event, Timestamp: timestamp, ...fields } });

describe('boldFields', () => {
  it('reads `- **Key**: value` lines, first occurrence wins', () => {
    const text = '# State\n- **Current Stage**: reqs\n  - **Status**: Running\n- **Current Stage**: other\n- **Empty**:\nplain line';
    expect(boldFields(text)).toEqual({ 'Current Stage': 'reqs', Status: 'Running', Empty: '' });
  });
});

describe('parseAuditEvents', () => {
  it('keeps blocks that have an Event and a Timestamp', () => {
    const text = [
      '# Audit',
      '## Stage started',
      '**Event**: STAGE_STARTED',
      '**Timestamp**: 2026-12-01T10:00:00Z',
      '**Stage**: requirements-analysis',
      '',
      '## No timestamp',
      '**Event**: STAGE_COMPLETED',
      '',
      '## Gate',
      '**Timestamp**: 2026-12-01T11:00:00Z',
      '**Event**: GATE_APPROVED',
    ].join('\n');
    const events = parseAuditEvents(text);
    expect(events.map((e) => [e.title, e.event])).toEqual([['Stage started', 'STAGE_STARTED'], ['Gate', 'GATE_APPROVED']]);
    expect(events[0].fields.Stage).toBe('requirements-analysis');
  });

  it('returns nothing for text without blocks', () => {
    expect(parseAuditEvents('')).toEqual([]);
  });
});

describe('waitingSince', () => {
  it('returns the latest wait for that stage', () => {
    const events = [
      ev('2026-12-01T10:00:00Z', 'STAGE_AWAITING_APPROVAL', { Stage: 'a' }),
      ev('2026-12-02T10:00:00Z', 'STAGE_AWAITING_APPROVAL', { Stage: 'a' }),
      ev('2026-12-03T10:00:00Z', 'STAGE_AWAITING_APPROVAL', { Stage: 'b' }),
    ];
    expect(waitingSince(events, 'a')).toBe('2026-12-02T10:00:00Z');
    expect(waitingSince(events, 'c')).toBeUndefined();
  });
});

describe('describeWait', () => {
  const base: WaitInput = { refusals: [], openQuestions: [], isActive: true, currentStage: 'requirements-analysis' };

  it('puts an engine block first, with its recovery options', () => {
    const w = describeWait({
      ...base,
      gateStage: 'requirements-analysis',
      directive: {
        kind: 'ask', ask_type: 'guard-recovery', stage: 'code-generation',
        remedies: [{ action: 'Re-run the stage', interaction: 'human-input' }, { op: 'noop' }, { action: 'Skip' }],
      },
      refusals: [{ stage: 'other', userMessage: 'nope' }, { stage: 'code-generation', userMessage: 'Source work missing' }],
    });
    expect(w.kind).toBe('blocked');
    expect(w.title).toContain('Code Generation');
    expect(w.detail).toBe('Source work missing');
    expect(w.options).toEqual([{ text: 'Re-run the stage', needsYou: true }, { text: 'Skip', needsYou: false }]);
  });

  it('then completion, plan approval, gate approval, open questions', () => {
    expect(describeWait({ ...base, status: 'Completed', gateStage: 'x' }).kind).toBe('done');
    expect(describeWait({ ...base, planApprovalPending: 'code-generation', gateStage: 'x' }).kind).toBe('plan-approval');
    const gate = describeWait({ ...base, gateStage: 'user-stories', gateSince: 't' });
    expect(gate).toMatchObject({ kind: 'approval', stage: 'user-stories', since: 't', title: 'Your approval for User Stories' });
    const q = describeWait({ ...base, openQuestions: [{ stage: 'other', open: 3 }, { stage: 'requirements-analysis', open: 1 }] });
    expect(q).toMatchObject({ kind: 'questions', title: '1 open question for Requirements Analysis' });
  });

  it('reports a working agent, otherwise idle with a next step', () => {
    expect(describeWait({ ...base, agentStatus: 'in_progress' }).kind).toBe('working');
    expect(describeWait({ ...base, agentStatus: 'in_progress', isActive: false }).kind).toBe('idle');
    expect(describeWait({ ...base, isActive: false }).detail).toMatch(/not the active intent/);
    expect(describeWait({ ...base, currentStage: undefined }).title).toBe('Not started');
  });
});

describe('groupTimeline', () => {
  it('groups events by stage run, newest first, with stage outcomes', () => {
    const events = [
      ev('2026-12-01T09:00:00Z', 'WORKFLOW_STARTED', { Scope: 'express' }),
      ev('2026-12-01T10:00:00Z', 'STAGE_STARTED', { Stage: 'reqs', Agent: 'product' }),
      // No Stage field: belongs to the stage running at the time.
      ev('2026-12-01T10:30:00Z', 'QUESTION_ANSWERED', { Details: 'Q1 = A' }),
      ev('2026-12-01T10:40:00Z', 'SENSOR_FIRED', { Stage: 'reqs' }),
      ev('2026-12-01T11:00:00Z', 'GATE_APPROVED', { Stage: 'reqs' }),
      ev('2026-12-01T11:01:00Z', 'STAGE_COMPLETED', { Stage: 'reqs' }),
      ev('2026-12-01T11:02:00Z', 'PHASE_STARTED', { Phase: 'construction' }),
      ev('2026-12-01T12:00:00Z', 'STAGE_STARTED', { Stage: 'code' }),
      ev('2026-12-01T13:00:00Z', 'STAGE_STARTED', { Stage: 'reqs' }),
    ];
    const groups = groupTimeline(events);
    expect(groups.map((g) => [g.stage, g.outcome])).toEqual([
      ['reqs', 'in-progress'],
      ['code', 'in-progress'],
      ['reqs', 'approved'],
      [undefined, undefined],
    ]);
    const reqs = groups[2];
    expect(reqs.start).toBe('2026-12-01T10:00:00Z');
    expect(reqs.end).toBe('2026-12-01T11:01:00Z');
    // Machinery (sensors) and phase starts are dropped; entries newest first.
    expect(reqs.entries.map((e) => e.text)).toEqual(['Completed', 'Approved', 'Answered: Q1 = A', 'Started (product)']);
    expect(groups[3].entries[0]).toMatchObject({ kind: 'phase', text: 'Workflow started (scope express)' });
  });

  it('opens a new group for the target of a stage jump', () => {
    const groups = groupTimeline([
      ev('2026-12-01T10:00:00Z', 'STAGE_STARTED', { Stage: 'code' }),
      ev('2026-12-01T11:00:00Z', 'STAGE_JUMPED', { Direction: 'BACKWARD', Source: 'code', Target: 'reqs' }),
      ev('2026-12-01T11:05:00Z', 'QUESTION_ANSWERED', { Details: 'Q2 = B' }),
    ]);
    expect(groups.map((g) => g.stage)).toEqual(['reqs', 'code']);
    expect(groups[0].entries.map((e) => e.text)).toEqual(['Answered: Q2 = B', 'Jump backward from Code to Reqs']);
  });

  it('keeps phase skips and returns nothing for no events', () => {
    const groups = groupTimeline([ev('2026-12-01T09:00:00Z', 'PHASE_SKIPPED', { Phase: 'operation', Reason: 'scope' })]);
    expect(groups[0].entries[0].text).toBe('Operation phase skipped: scope');
    expect(groupTimeline([])).toEqual([]);
  });
});
