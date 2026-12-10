import { describe, expect, it } from 'vitest';
import { Stage, StageStatus, WorkflowState } from '../types';
import { openGate, parseStateHeader, phaseProgress, pickDefaultFile, readOnlyReason, stagesInScope, stageStatus } from './questionsStatus';

const stage = (slug: string, phase: number, status: StageStatus, skipReason?: string): Stage =>
  ({ id: slug, slug, name: slug, phase, leadAgent: 'product', status, artifacts: [], skipReason }) as Stage;

const state = (stages: Stage[]) => ({ stages }) as unknown as WorkflowState;

describe('parseStateHeader', () => {
  it('reads the fields the tab shows', () => {
    const text = [
      '# AI-DLC State',
      '- **Current Stage**: requirements-analysis',
      '- **Next Stage**: user-stories',
      '- **Status**: Running',
      '  - **Total Stages**: 7',
      '- **Completed**: 3',
    ].join('\n');
    expect(parseStateHeader(text)).toEqual({ stage: 'requirements-analysis', next: 'user-stories', status: 'Running', total: 7, completed: 3 });
  });

  it('leaves missing or non-numeric fields undefined', () => {
    expect(parseStateHeader('- **Current Stage**: x\n- **Total Stages**: n/a')).toEqual({
      stage: 'x', next: undefined, status: undefined, total: undefined, completed: undefined,
    });
    expect(parseStateHeader('')).toEqual({});
  });
});

describe('readOnlyReason', () => {
  it('lets active and revised stages be edited', () => {
    expect(readOnlyReason('a', 'active')).toBeUndefined();
    expect(readOnlyReason('a', 'revised')).toBeUndefined();
  });

  it('treats an unknown stage as editable only when it is the current one', () => {
    expect(readOnlyReason('a', undefined, 'a')).toBeUndefined();
    expect(readOnlyReason('a', undefined, 'b')).toMatch(/does not belong/);
  });

  it('explains why other stages are read-only', () => {
    expect(readOnlyReason('a', 'completed')).toMatch(/completed/);
    expect(readOnlyReason('a', 'awaiting-approval')).toMatch(/approval/);
    expect(readOnlyReason('a', 'skipped')).toMatch(/skipped/);
    expect(readOnlyReason('a', 'pending')).toMatch(/not started/);
  });
});

describe('pickDefaultFile', () => {
  const files = [
    { relPath: 'a.md', stage: 'a', open: 0 },
    { relPath: 'b.md', stage: 'b', open: 2 },
    { relPath: 'c.md', stage: 'c', open: 1 },
  ];
  it('prefers the given stage, then the first file with open questions, then the first', () => {
    expect(pickDefaultFile(files, 'c')).toBe('c.md');
    expect(pickDefaultFile(files, 'zzz')).toBe('b.md');
    expect(pickDefaultFile(files.map((f) => ({ ...f, open: 0 })))).toBe('a.md');
    expect(pickDefaultFile([])).toBeUndefined();
  });
});

describe('stage helpers', () => {
  const st = state([
    stage('intent', 0, 'completed'),
    stage('market', 1, 'skipped', 'Scope excludes this stage'),
    stage('reqs', 2, 'awaiting-approval'),
    stage('stories', 2, 'skipped', 'Not needed'),
    stage('code', 3, 'pending'),
  ]);

  it('drops only scope exclusions', () => {
    expect(stagesInScope(st).map((s) => s.slug)).toEqual(['intent', 'reqs', 'stories', 'code']);
    expect(stagesInScope(null)).toEqual([]);
  });

  it('groups in-scope stages by phase and omits empty phases', () => {
    expect(phaseProgress(st).map((p) => [p.name, p.stages.length])).toEqual([
      ['Initialization', 1], ['Inception', 2], ['Construction', 1],
    ]);
  });

  it('finds a stage status and the open gate', () => {
    expect(stageStatus(st, 'code')).toBe('pending');
    expect(stageStatus(st, 'nope')).toBeUndefined();
    expect(openGate(st)?.slug).toBe('reqs');
    expect(openGate(state([stage('x', 0, 'active')]))).toBeUndefined();
  });
});
