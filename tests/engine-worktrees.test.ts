import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionError, validateAction } from '../server/engine.ts';
import type { EngineAdapters } from '../server/engine.ts';
import { ArtifactError } from '../server/artifacts.ts';
import { LIMITS } from '../src/lib/limits.ts';
import { fixture, task, waitFor } from './helpers/engine-fixture.ts';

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
  assert.equal(response.state.tasks.find((item) => item.id === 'parent')?.workspacePath, '/retained/shared', 'a dismissed task’s record is not rewritten');
  const evidence = child.evidence.at(-1)!;
  assert.equal(evidence.label, 'Retained worktree removed'); assert.equal(evidence.source, 'observed'); assert.equal(evidence.kind, 'command'); assert.match(evidence.detail, /\/retained\/shared/);
  assert.match(response.notice ?? '', /removed/i);
  const history = engine.getHistory();
  assert.equal(history.entries.length, checkpoints + 1); assert.equal(history.entries[0].kind, 'remove_worktree'); assert.deepEqual(history.entries[0].taskIds, ['child']);
  assert.equal((await store.load()).live.tasks.find((item) => item.id === 'child')?.workspacePath, undefined, 'the cleared path is saved');
  await engine.dispatch({ type: 'remove_worktree', taskId: 'own' });
  const own = engine.getState().tasks.find((item) => item.id === 'own')!;
  assert.equal(own.workspacePath, undefined); assert.equal(own.handoffWorkspacePath, '/retained/chosen', 'a different chosen handoff worktree is kept');
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'own' }), refused(409, /no retained worktree/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'unknown' }), refused(404));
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
  const { engine, removals } = await fixture(t, { tasks: [task('engineering', { status: 'done', workspacePath: real }), task('qa', { status: 'review', workspacePath: alias })] });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' }), refused(409, /“qa”/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'qa' }), refused(409, /“engineering”/));
  assert.equal(removals.length, 0);
});

test('a refused or failed worktree removal leaves the task record and history unchanged', async (t) => {
  const { engine, removals } = await fixture(t, { tasks: [task('built', { status: 'review', workspacePath: '/retained/built' })], remove: async () => { throw new ArtifactError('The task workspace is not a registered retained worktree of this repository.', 403); } });
  const before = engine.getState(), checkpoints = engine.getHistory().entries.length;
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'built' }), (error: unknown) => error instanceof ArtifactError && error.status === 403);
  assert.equal(removals.length, 1);
  assert.deepEqual(engine.getState().tasks, before.tasks); assert.equal(engine.getHistory().entries.length, checkpoints);
});
