import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Task, WorkspaceState } from '../src/lib/types.ts';
import { createState, inferTaskStage as serverStage } from '../server/seed.ts';
import { inferTaskStage as missionStage } from '../src/mission-map.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

function withRole(role: string, work: Task): WorkspaceState {
  return { ...createState('live', now), agents: [{ id: 'agent-role', name: 'Role', role, departmentId: work.departmentId, provider: 'codex', enabled: true }], tasks: [work] };
}

test('the server and the mission view infer the same stage for every task', () => {
  const cases: [string, Partial<Task>, string][] = [
    ['Product engineer', { title: 'Finish the first-run integration' }, 'build'],
    ['Product engineer', { title: 'Add acceptance tests for checkout' }, 'verify'],
    ['Product engineer', { title: 'Test the signup flow' }, 'verify'],
    ['Product engineer', { title: 'Review the first-run acceptance checks' }, 'verify'],
    ['Product engineer', { title: 'Identify how to verify the first change' }, 'verify'],
    ['Product engineer', { title: 'Ship the change', handoff: 'delivery' }, 'verify'],
    ['Product engineer', { title: 'Ship the change', runType: 'audit' }, 'operations'],
    ['Product engineer', { title: 'Ship the change', stage: 'idea' }, 'idea'],
    ['Quality engineer', { title: 'Ship the change' }, 'verify'],
    ['QA lead', { title: 'Ship the change' }, 'verify'],
    ['Software tester', { title: 'Ship the change' }, 'verify'],
    ['Verification engineer', { title: 'Ship the change' }, 'verify'],
    ['Attestation engineer', { title: 'Ship the change' }, 'build'],
    ['Campaign writer', { title: 'Write the launch tests', departmentId: 'marketing' }, 'launch'],
  ];
  for (const [role, changes, expected] of cases) {
    const work = task('work', { departmentId: 'engineering', agentId: 'agent-role', ...changes });
    const label = `${role} · ${work.title} · ${JSON.stringify(changes)}`;
    assert.equal(serverStage(work, role), missionStage(work, withRole(role, work)), label);
    assert.equal(missionStage(work, withRole(role, work)), expected, label);
  }
});

test('the automatic QA handoff goes to exactly the engineering roles whose work infers the verify stage', async (t) => {
  for (const [role, quality] of [['Verification engineer', true], ['Software tester', true], ['QA lead', true], ['Attestation engineer', false], ['Release manager', false]] as const) {
    assert.equal(serverStage({ departmentId: 'engineering', title: 'Ship the change' }, role), quality ? 'verify' : 'build', role);
    const { engine, calls } = await fixture(t, { tasks: [task('implementation', { departmentId: 'engineering', agentId: 'agent-engineer' })], run: async () => ({ exitCode: 0, stdout: 'Delivered.', stderr: '', workspacePath: '/retained/implementation', worktreeChanged: false }) });
    await engine.dispatch({ type: 'update_agent', agentId: 'agent-qa', role });
    await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'implementation', action: 'start' });
    await waitFor(() => engine.getState().tasks[0]!.status === 'review');
    const qa = engine.getState().tasks.find((item) => item.id !== 'implementation');
    assert.equal(!!qa, quality, role);
    if (qa) { assert.equal(qa.agentId, 'agent-qa'); assert.equal(qa.stage, 'verify'); await waitFor(() => calls.length === 2); }
  }
});
