import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionError, validateAction } from '../server/engine.ts';
import type { EngineAdapters } from '../server/engine.ts';
import { ArtifactError } from '../server/artifacts.ts';
import { LIMITS } from '../src/lib/limits.ts';
import { worktreeRemovalBlocker } from '../src/lib/worktrees.ts';
import type { WorkspaceState } from '../src/lib/types.ts';
import { fixture, task, waitFor } from './helpers/engine-fixture.ts';

const openDecisionFor = (state: WorkspaceState, taskId: string) => state.decisions.find((decision) => decision.status === 'open' && decision.taskIds.includes(taskId));
const refused = (status: number, pattern?: RegExp) => (error: unknown) => error instanceof ActionError && error.status === status && (!pattern || pattern.test(error.message));

test('remove_worktree is validated like the other task actions', () => {
  assert.deepEqual(validateAction({ type: 'remove_worktree', taskId: ' built ' }), { type: 'remove_worktree', taskId: 'built' });
  assert.throws(() => validateAction({ type: 'remove_worktree', taskId: 'x'.repeat(LIMITS.idChars + 1) }), /Task ID/);
  assert.throws(() => validateAction({ type: 'remove_worktree' }), /Task ID/);
  assert.throws(() => validateAction({ type: 'remove_worktree', taskId: 'built', path: '/tmp' }), /Unknown action fields/);
});

test('removing a retained worktree clears the task’s paths and records observed evidence and a checkpoint', async (t) => {
  const { engine, store, repo, removals } = await fixture(t, { tasks: [task('parent', { status: 'dismissed', workspacePath: '/retained/shared' }), task('child', { status: 'review', dependsOn: ['parent'], workspacePath: '/retained/shared', handoffWorkspacePath: '/retained/shared' }), task('own', { status: 'failed', workspacePath: '/retained/own', handoffWorkspacePath: '/retained/chosen' })] });
  const checkpoints = engine.getHistory().entries.length;
  const response = await engine.dispatch({ type: 'remove_worktree', taskId: 'child' });
  assert.deepEqual(removals, [{ repoPath: repo, workspacePath: '/retained/shared' }]);
  const child = response.state.tasks.find((item) => item.id === 'child')!;
  assert.equal(child.workspacePath, undefined); assert.equal(child.handoffWorkspacePath, undefined);
  const parent = response.state.tasks.find((item) => item.id === 'parent')!;
  assert.equal(parent.workspacePath, undefined, 'a dismissed task that recorded the same worktree no longer points at the deleted directory');
  assert.equal(parent.evidence.at(-1)?.label, 'Retained worktree removed'); assert.match(parent.evidence.at(-1)?.detail ?? '', /through “child”/);
  assert.equal(worktreeRemovalBlocker(response.state, parent), 'This task has no retained worktree.', 'the UI offers no removal that would always fail');
  const evidence = child.evidence.at(-1)!;
  assert.equal(evidence.label, 'Retained worktree removed'); assert.equal(evidence.source, 'observed'); assert.equal(evidence.kind, 'command'); assert.match(evidence.detail, /\/retained\/shared/);
  assert.match(response.notice ?? '', /removed/i);
  const history = engine.getHistory();
  assert.equal(history.entries.length, checkpoints + 1); assert.equal(history.entries[0].kind, 'remove_worktree'); assert.deepEqual(history.entries[0].taskIds.sort(), ['child', 'parent']);
  assert.equal((await store.load()).live.tasks.find((item) => item.id === 'child')?.workspacePath, undefined, 'the cleared path is saved');
  await engine.dispatch({ type: 'remove_worktree', taskId: 'own' });
  const own = engine.getState().tasks.find((item) => item.id === 'own')!;
  assert.equal(own.workspacePath, undefined); assert.equal(own.handoffWorkspacePath, '/retained/chosen', 'a different chosen handoff worktree is kept');
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'own' }), refused(409, /no retained worktree/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'parent' }), refused(409, /no retained worktree/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'unknown' }), refused(404));
  assert.equal(removals.length, 2);
});

test('an unfinished delivery handoff that has yet to inherit the worktree blocks its removal, so it is never stranded', async (t) => {
  const { engine, removals, calls } = await fixture(t, { tasks: [task('engineering', { status: 'review', workspacePath: '/retained/eng' }), task('qa', { status: 'queued', dependsOn: ['engineering'], handoff: 'delivery' }), task('retry', { status: 'failed', dependsOn: ['engineering'], handoff: 'delivery' }), task('verified', { status: 'done', dependsOn: ['engineering'], handoff: 'delivery' })] });
  const engineering = () => engine.getState().tasks.find((item) => item.id === 'engineering')!;
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' }), refused(409, /“qa”, “retry”\./));
  assert.match(worktreeRemovalBlocker(engine.getState(), engineering()) ?? '', /“qa”, “retry”\./, 'the UI hides the control the server refuses');
  assert.equal(removals.length, 0);
  // The queued QA handoff still starts in the delivered worktree.
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks.find((item) => item.id === 'qa')?.status === 'review');
  assert.equal(calls[0].upstreamWorkspacePath, '/retained/eng');
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: false } });
  await engine.dispatch({ type: 'task_action', taskId: 'qa', action: 'dismiss' }); await engine.dispatch({ type: 'task_action', taskId: 'retry', action: 'dismiss' });
  assert.equal(worktreeRemovalBlocker(engine.getState(), engineering()), null, 'a finished or dismissed delivery handoff does not block');
  await engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' });
  assert.deepEqual(removals.map((item) => item.workspacePath), ['/retained/eng']);
});

test('an open handoff decision that offers the worktree blocks its removal', async (t) => {
  const { engine, removals } = await fixture(t, { tasks: [task('first', { status: 'done', workspacePath: '/retained/first' }), task('second', { status: 'done', workspacePath: '/retained/second' }), task('combined', { status: 'queued', dependsOn: ['first', 'second'] })] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => !!openDecisionFor(engine.getState(), 'combined'));
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: false } });
  for (const id of ['first', 'second']) {
    await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: id }), refused(409, /“combined”/));
    assert.match(worktreeRemovalBlocker(engine.getState(), engine.getState().tasks.find((item) => item.id === id)!) ?? '', /“combined”/);
  }
  assert.equal(removals.length, 0);
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), 'combined')!.id, optionId: 'handoff:hold' });
  await engine.dispatch({ type: 'remove_worktree', taskId: 'first' });
  assert.deepEqual(removals.map((item) => item.workspacePath), ['/retained/first']);
});

test('removal is refused in demo, for queued or running tasks, while a provider job runs, and while other active tasks share the worktree', async (t) => {
  let finish: (() => void) | undefined;
  const run: EngineAdapters['runProviderTask'] = (input) => new Promise((resolve) => { finish = () => resolve({ exitCode: 0, stdout: 'Done.', stderr: '', workspacePath: `/retained/${input.task.id}` }); });
  const { engine, removals } = await fixture(t, { run, tasks: [task('engineering', { status: 'done', workspacePath: '/retained/w' }), task('qa', { status: 'review', dependsOn: ['engineering'], handoff: 'delivery', workspacePath: '/retained/w' }), task('next', { status: 'proposed', dependsOn: ['engineering'], handoffWorkspacePath: '/retained/w' }), task('waiting', { status: 'queued', workspacePath: '/retained/waiting' }), task('idle', { status: 'review', workspacePath: '/retained/idle' })] });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' }), refused(409, /“qa”.*“next”/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'waiting' }), refused(409, /queued or running/));
  await engine.dispatch({ type: 'reset_demo' });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'demo-engineering' }), refused(409, /[Ss]ample/));
  await engine.dispatch({ type: 'set_mode', mode: 'live' });
  // Enabling runs reserves the job at the end of its action; a removal queued behind it runs before the reserved task is marked running.
  const enabling = engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'idle' }), refused(409, /provider job/));
  await enabling;
  await waitFor(() => engine.getState().tasks.find((item) => item.id === 'waiting')?.status === 'running');
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'waiting' }), refused(409, /queued or running/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'idle' }), refused(409, /provider job/));
  finish!(); await waitFor(() => engine.getState().tasks.find((item) => item.id === 'waiting')?.status === 'review');
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: false } });
  assert.equal(removals.length, 0, 'no refused request reaches the worktree adapter');
  await engine.dispatch({ type: 'task_action', taskId: 'qa', action: 'dismiss' }); await engine.dispatch({ type: 'task_action', taskId: 'next', action: 'dismiss' });
  await engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' });
  assert.deepEqual(removals.map((item) => item.workspacePath), ['/retained/w']);
  await engine.dispatch({ type: 'remove_worktree', taskId: 'idle' });
  assert.equal(engine.getState().tasks.find((item) => item.id === 'idle')?.workspacePath, undefined);
});

test('another task that records the same worktree through a symlinked path also blocks removal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'startup-engine-alias-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const real = join(directory, 'workspace'), alias = join(directory, 'alias'); await mkdir(real); await symlink(real, alias);
  const { engine, removals } = await fixture(t, { tasks: [task('engineering', { status: 'done', workspacePath: alias }), task('qa', { status: 'review', workspacePath: real, handoffWorkspacePath: alias })] });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' }), refused(409, /“qa”/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'qa' }), refused(409, /“engineering”/));
  assert.equal(removals.length, 0);
  // Saved spellings are canonicalized when the workspace opens, so the UI's string comparison hides the control the server refuses.
  const state = engine.getState(), canonical = await realpath(real);
  assert.deepEqual(state.tasks.map((item) => [item.workspacePath, item.handoffWorkspacePath]), [[canonical, undefined], [canonical, canonical]]);
  for (const item of state.tasks) assert.match(worktreeRemovalBlocker(state, item) ?? '', /Other tasks still use this worktree/);
});

test('a failed save after Git removed the worktree keeps the cleared record in memory and reports it', async (t) => {
  const { engine, store, removals } = await fixture(t, { tasks: [task('own', { status: 'review', workspacePath: '/retained/own' }), task('other', { status: 'review' })] });
  const save = store.save.bind(store); store.save = async () => { throw new Error('No space left on device.'); };
  t.after(() => { store.save = save; });
  const checkpoints = engine.getHistory().entries.length;
  const response = await engine.dispatch({ type: 'remove_worktree', taskId: 'own' });
  assert.equal(removals.length, 1);
  const own = response.state.tasks.find((item) => item.id === 'own')!;
  assert.equal(own.workspacePath, undefined, 'the record of the deleted worktree is not restored');
  assert.equal(own.evidence.at(-1)?.label, 'Retained worktree removed');
  assert.match(response.state.runtime.error ?? '', /The worktree removal could not be saved: No space left on device\./);
  assert.match(response.notice ?? '', /could not be saved/);
  assert.equal(engine.getHistory().entries.length, checkpoints, 'no checkpoint claims a saved change');
  assert.equal((await store.load()).live.tasks.find((item) => item.id === 'own')?.workspacePath, '/retained/own');
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'own' }), refused(409, /no retained worktree/));
  // The next successful save also saves the removal and clears the report.
  store.save = save;
  await engine.dispatch({ type: 'send_message', text: 'Saved again.' });
  assert.equal((await store.load()).live.tasks.find((item) => item.id === 'own')?.workspacePath, undefined);
  assert.equal(engine.getState().runtime.error, null);
});

test('a refused or failed worktree removal leaves the task record and history unchanged', async (t) => {
  const { engine, removals } = await fixture(t, { tasks: [task('built', { status: 'review', workspacePath: '/retained/built' })], remove: async () => { throw new ArtifactError('The task workspace is not a registered retained worktree of this repository.', 403); } });
  const before = engine.getState(), checkpoints = engine.getHistory().entries.length;
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'built' }), (error: unknown) => error instanceof ArtifactError && error.status === 403);
  assert.equal(removals.length, 1);
  assert.deepEqual(engine.getState().tasks, before.tasks); assert.equal(engine.getHistory().entries.length, checkpoints);
});
