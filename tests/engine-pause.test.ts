import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceState } from '../src/lib/types.ts';
import { WorkspaceEngine } from '../server/engine.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

const openDecisionFor = (state: WorkspaceState, taskId: string) => state.decisions.find((decision) => decision.status === 'open' && decision.taskIds.includes(taskId));
const statusOf = (engine: WorkspaceEngine, taskId: string) => engine.getState().tasks.find((item) => item.id === taskId)?.status;

test('A1: answering a decision does not restore a task the founder paused, while engine-paused tasks are restored', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('campaign', { status: 'queued' }), task('launch', { status: 'queued' })] });
  await engine.dispatch({ type: 'task_action', taskId: 'campaign', action: 'pause' });
  await engine.dispatch({ type: 'set_mission', mission: 'Focus on documentation maintainers.' });
  const decision = openDecisionFor(engine.getState(), 'launch')!; assert.deepEqual(decision.taskIds.sort(), ['campaign', 'launch']);
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'resolve_decision', decisionId: decision.id, optionId: 'continue' });
  await waitFor(() => statusOf(engine, 'launch') === 'review');
  await engine.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(statusOf(engine, 'campaign'), 'paused', 'a founder pause outlasts the answered decision');
  assert.deepEqual(calls.map((call) => call.task.id), ['launch'], 'no provider job starts for the founder-paused task');
  const campaign = engine.getState().tasks.find((item) => item.id === 'campaign')!; assert.equal(campaign.requiresDirection, false); assert.equal(campaign.missionRevision, 2);
  await engine.dispatch({ type: 'task_action', taskId: 'campaign', action: 'resume' });
  await waitFor(() => statusOf(engine, 'campaign') === 'review');
  assert.deepEqual(calls.map((call) => call.task.id), ['launch', 'campaign']);
});

test('A1: a founder-paused repo finding stays paused after its direction is answered', async (t) => {
  const findings = [{ key: 'docs', title: 'Clarify the setup guide', description: 'The setup guide needs a direction.', departmentId: 'marketing' as const, priority: 'medium' as const, requiresDirection: true, evidence: [] }];
  const { engine, calls } = await fixture(t, { findings });
  await engine.dispatch({ type: 'inspect_repo' });
  const finding = engine.getState().tasks.find((item) => item.title === 'Clarify the setup guide')!; assert.equal(finding.status, 'waiting');
  await engine.dispatch({ type: 'task_action', taskId: finding.id, action: 'pause' });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), finding.id)!.id, answer: 'Lead with the quick start.' });
  await engine.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(statusOf(engine, finding.id), 'paused'); assert.equal(calls.length, 0);
});

test('A1: the founder-pause marker persists across a restart and is cleared on resume and dismiss', async (t) => {
  const { engine, store, adapters } = await fixture(t, { tasks: [task('campaign', { status: 'queued' }), task('extra', { status: 'proposed' })] });
  await engine.dispatch({ type: 'task_action', taskId: 'campaign', action: 'pause' });
  await engine.dispatch({ type: 'set_mission', mission: 'Focus on documentation maintainers.' });
  await engine.close(); const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  await restarted.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(restarted.getState(), 'campaign')!.id, optionId: 'continue' });
  assert.equal(statusOf(restarted, 'campaign'), 'paused'); assert.equal(statusOf(restarted, 'extra'), 'proposed');
  await restarted.dispatch({ type: 'task_action', taskId: 'campaign', action: 'resume' });
  assert.equal(statusOf(restarted, 'campaign'), 'queued');
  // Once resumed, a later engine pause for a mission change is restored by the decision as before.
  await restarted.dispatch({ type: 'set_mission', mission: 'Focus on platform teams.' });
  assert.equal(statusOf(restarted, 'campaign'), 'paused');
  await restarted.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(restarted.getState(), 'campaign')!.id, optionId: 'continue' });
  assert.equal(statusOf(restarted, 'campaign'), 'queued');
  await restarted.dispatch({ type: 'task_action', taskId: 'extra', action: 'pause' });
  await restarted.dispatch({ type: 'task_action', taskId: 'extra', action: 'dismiss' });
  assert.equal(statusOf(restarted, 'extra'), 'dismissed');
  assert.ok(restarted.getState().tasks.every((item) => item.pausedByFounder === undefined));
  await restarted.close();
});

test('A1: a task paused before founder pauses were marked keeps the previous restore on decision release', async (t) => {
  const { engine, store, adapters } = await fixture(t, { tasks: [task('legacy', { status: 'paused', requiresDirection: true })] });
  await engine.close();
  const saved = await store.load(); saved.pausedFrom.legacy = 'queued';
  saved.live.decisions.unshift({ id: 'legacy-decision', title: 'Direction needed: legacy', context: 'Saved by an earlier version.', departmentId: 'marketing', options: [{ id: 'continue', label: 'Continue with my direction', description: 'Shared with subsequent jobs.' }], recommendationId: null, taskIds: ['legacy'], status: 'open', answer: null, source: 'founder', createdAt: now, answeredAt: null });
  await store.save(saved);
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  await restarted.dispatch({ type: 'resolve_decision', decisionId: 'legacy-decision', optionId: 'continue' });
  assert.equal(statusOf(restarted, 'legacy'), 'queued');
  await restarted.close();
});

test('A2: resuming a task whose prerequisites were accepted while it was paused re-evaluates it', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('parent', { status: 'review' }), task('child', { status: 'waiting', dependsOn: ['parent'] })] });
  await engine.dispatch({ type: 'task_action', taskId: 'child', action: 'pause' });
  await engine.dispatch({ type: 'task_action', taskId: 'parent', action: 'accept' });
  assert.equal(statusOf(engine, 'child'), 'paused');
  await engine.dispatch({ type: 'task_action', taskId: 'child', action: 'resume' });
  assert.equal(statusOf(engine, 'child'), 'queued');
});

test('A2: resuming a task whose direction was answered while it was paused re-evaluates it and lets it run once started', async (t) => {
  const findings = [{ key: 'docs', title: 'Clarify the setup guide', description: 'The setup guide needs a direction.', departmentId: 'marketing' as const, priority: 'medium' as const, requiresDirection: true, evidence: [] }];
  const { engine, calls } = await fixture(t, { findings });
  await engine.dispatch({ type: 'inspect_repo' });
  const finding = engine.getState().tasks.find((item) => item.title === 'Clarify the setup guide')!;
  await engine.dispatch({ type: 'task_action', taskId: finding.id, action: 'pause' });
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), finding.id)!.id, answer: 'Lead with the quick start.' });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'task_action', taskId: finding.id, action: 'resume' });
  // A never-started finding leaves 'waiting' but still needs an explicit Start.
  assert.equal(statusOf(engine, finding.id), 'proposed'); assert.equal(calls.length, 0);
  await engine.dispatch({ type: 'task_action', taskId: finding.id, action: 'start' });
  await waitFor(() => statusOf(engine, finding.id) === 'review');
  assert.equal(calls.length, 1);
});

test('A2: a resumed founder-created task with unmet prerequisites waits, then returns to proposed once they are accepted', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('parent', { status: 'review' })] });
  await engine.dispatch({ type: 'create_task', title: 'Follow-up', description: 'Use the accepted brief.', departmentId: 'marketing', dependsOn: ['parent'], requiresDirection: true });
  const created = engine.getState().tasks.at(-1)!;
  await engine.dispatch({ type: 'task_action', taskId: created.id, action: 'pause' });
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), created.id)!.id, answer: 'Keep it short.' });
  await engine.dispatch({ type: 'task_action', taskId: created.id, action: 'resume' });
  assert.equal(statusOf(engine, created.id), 'waiting');
  await engine.dispatch({ type: 'task_action', taskId: 'parent', action: 'accept' });
  assert.equal(statusOf(engine, created.id), 'proposed');
});

test('A3: switching repositories away and back keeps the original pausedFrom of already-paused repo tasks', async (t) => {
  const { engine, repo } = await fixture(t, { tasks: [task('repo-queued', { source: 'repo', status: 'queued' }), task('repo-proposed', { source: 'repo', status: 'proposed' })] });
  const other = await mkdtemp(join(tmpdir(), 'startup-other-repo-')); t.after(() => rm(other, { recursive: true, force: true }));
  await engine.dispatch({ type: 'task_action', taskId: 'repo-proposed', action: 'pause' });
  await engine.dispatch({ type: 'connect_repo', path: other });
  assert.equal(statusOf(engine, 'repo-queued'), 'paused'); assert.equal(statusOf(engine, 'repo-proposed'), 'paused');
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'task_action', taskId: 'repo-queued', action: 'resume' });
  await engine.dispatch({ type: 'task_action', taskId: 'repo-proposed', action: 'resume' });
  assert.equal(statusOf(engine, 'repo-queued'), 'queued'); assert.equal(statusOf(engine, 'repo-proposed'), 'proposed');
});

test('A1: a held handoff of a founder-paused task survives a prerequisite reopening before resume', async (t) => {
  // "sibling" runs in first's worktree and changes it, which sends the accepted "first" back to review.
  const { engine, calls } = await fixture(t, {
    tasks: [task('first', { status: 'done', workspacePath: '/retained/first' }), task('second', { status: 'done', workspacePath: '/retained/second' }), task('combined', { status: 'queued', dependsOn: ['first', 'second'] }), task('sibling', { status: 'proposed', dependsOn: ['first'] })],
    run: async (input) => ({ exitCode: 0, stdout: 'Draft', stderr: '', ...(input.upstreamWorkspacePath ? { workspacePath: input.upstreamWorkspacePath } : {}), worktreeChanged: input.task.id === 'sibling' }),
  });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => statusOf(engine, 'combined') === 'waiting');
  await engine.dispatch({ type: 'task_action', taskId: 'combined', action: 'pause' });
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), 'combined')!.id, optionId: 'handoff:hold' });
  assert.equal(statusOf(engine, 'combined'), 'paused');
  await engine.dispatch({ type: 'task_action', taskId: 'sibling', action: 'start' });
  await waitFor(() => statusOf(engine, 'sibling') === 'review' && statusOf(engine, 'first') === 'review');
  await engine.dispatch({ type: 'task_action', taskId: 'combined', action: 'resume' });
  assert.equal(statusOf(engine, 'combined'), 'proposed', 'the hold is kept although a prerequisite is back in review');
  await engine.dispatch({ type: 'task_action', taskId: 'first', action: 'accept' });
  await engine.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(statusOf(engine, 'combined'), 'proposed', 're-accepting the prerequisite does not re-queue the held task');
  assert.equal(openDecisionFor(engine.getState(), 'combined'), undefined, 'the handoff question is not asked again');
  assert.deepEqual(calls.map((call) => call.task.id), ['sibling']);
});

test('A3: a saved pausedFrom of paused from an earlier version is restored as queued on the first resume or decision release', async (t) => {
  const { engine, store, adapters } = await fixture(t, { tasks: [task('resumed', { source: 'repo', status: 'paused' }), task('released', { source: 'repo', status: 'paused', requiresDirection: true })] });
  await engine.close();
  const saved = await store.load(); saved.pausedFrom.resumed = 'paused'; saved.pausedFrom.released = 'paused';
  saved.live.decisions.unshift({ id: 'legacy-decision', title: 'Direction needed: released', context: 'Saved by an earlier version.', departmentId: 'marketing', options: [{ id: 'continue', label: 'Continue with my direction', description: 'Shared with subsequent jobs.' }], recommendationId: null, taskIds: ['released'], status: 'open', answer: null, source: 'repo', createdAt: now, answeredAt: null });
  await store.save(saved);
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  await restarted.dispatch({ type: 'task_action', taskId: 'resumed', action: 'resume' });
  assert.equal(statusOf(restarted, 'resumed'), 'queued');
  await restarted.dispatch({ type: 'resolve_decision', decisionId: 'legacy-decision', optionId: 'continue' });
  assert.equal(statusOf(restarted, 'released'), 'queued');
  await restarted.close();
});
