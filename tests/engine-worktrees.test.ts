import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ActionError, validateAction, WorkspaceEngine } from '../server/engine.ts';
import type { EngineAdapters } from '../server/engine.ts';
import { ArtifactError } from '../server/artifacts.ts';
import { runCommand, runProviderTask } from '../server/providers.ts';
import type { CommandRunner } from '../server/providers.ts';
import { removeTaskWorktree } from '../server/worktrees.ts';
import { LIMITS } from '../src/lib/limits.ts';
import { worktreeRemovalBlocker } from '../src/lib/worktrees.ts';
import type { WorkspaceState } from '../src/lib/types.ts';
import { fixture, task, waitFor } from './helpers/engine-fixture.ts';
import { commitSubmodule } from './helpers/git-escape.ts';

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

test('a worktree shared by a task and its QA handoff can be removed once both are done, clearing both records', async (t) => {
  const { engine, repo, removals } = await fixture(t, { tasks: [task('engineering', { status: 'done', departmentId: 'engineering', workspacePath: '/retained/shared' }), task('qa', { status: 'review', departmentId: 'engineering', dependsOn: ['engineering'], handoff: 'delivery', workspacePath: '/retained/shared', handoffWorkspacePath: '/retained/shared' }), task('elsewhere', { status: 'done', workspacePath: '/retained/other' })] });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' }), refused(409, /Other tasks still use this worktree: “qa”\./));
  await engine.dispatch({ type: 'task_action', taskId: 'qa', action: 'accept' });
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: 'qa', action: 'dismiss' }), refused(409, /already closed/));
  for (const item of engine.getState().tasks.filter((entry) => entry.id !== 'elsewhere')) assert.equal(worktreeRemovalBlocker(engine.getState(), item), null, 'the UI offers the removal the server accepts');
  const checkpoints = engine.getHistory().entries.length;
  const response = await engine.dispatch({ type: 'remove_worktree', taskId: 'qa' });
  assert.deepEqual(removals, [{ repoPath: repo, workspacePath: '/retained/shared' }]);
  for (const id of ['engineering', 'qa']) {
    const item = response.state.tasks.find((entry) => entry.id === id)!, evidence = item.evidence.at(-1)!;
    assert.equal(item.workspacePath, undefined); assert.equal(item.handoffWorkspacePath, undefined);
    assert.equal(evidence.label, 'Retained worktree removed'); assert.equal(evidence.source, 'observed'); assert.equal(evidence.kind, 'command'); assert.match(evidence.detail, /\/retained\/shared/);
  }
  assert.match(response.state.tasks.find((entry) => entry.id === 'engineering')!.evidence.at(-1)!.detail, /through “qa”/);
  assert.equal(response.state.tasks.find((entry) => entry.id === 'elsewhere')?.workspacePath, '/retained/other', 'a different worktree is kept');
  assert.equal(engine.getHistory().entries.length, checkpoints + 1); assert.deepEqual(engine.getHistory().entries[0].taskIds.sort(), ['engineering', 'qa']);
});

test('a task worktree deleted outside the app is cleared, with its done sharers, by pruning its registration', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'startup-team-task-')), gone = join(parent, 'workspace'); t.after(() => rm(parent, { recursive: true, force: true }));
  const { engine, repo } = await fixture(t, { remove: (input) => removeTaskWorktree(input), tasks: [task('engineering', { status: 'done', departmentId: 'engineering', workspacePath: gone }), task('qa', { status: 'done', departmentId: 'engineering', dependsOn: ['engineering'], handoff: 'delivery', workspacePath: gone }), task('kept', { status: 'review', workspacePath: '/retained/kept' })] });
  const git = async (args: string[]) => { const result = await runCommand('git', args, { cwd: repo, timeoutMs: 5000 }); assert.equal(result.exitCode, 0, result.stderr); return result.stdout; };
  await git(['init', '-q']); await git(['-c', 'user.name=Worktree Fixture', '-c', 'user.email=worktree@example.test', 'commit', '-q', '--allow-empty', '-m', 'Fixture']);
  await git(['worktree', 'add', '--detach', gone, 'HEAD']);
  await rm(parent, { recursive: true, force: true }); // Deleted outside the app: only the records and the registration remain.
  const response = await engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' });
  for (const id of ['engineering', 'qa']) {
    const item = response.state.tasks.find((entry) => entry.id === id)!, evidence = item.evidence.at(-1)!;
    assert.equal(item.workspacePath, undefined);
    assert.equal(evidence.label, 'Retained worktree already missing'); assert.equal(evidence.source, 'observed'); assert.equal(evidence.kind, 'command');
    assert.ok(evidence.detail.includes(gone)); assert.match(evidence.detail, /already missing/); assert.match(evidence.detail, /[Nn]othing was deleted/);
  }
  assert.match(response.notice ?? '', /already missing/);
  assert.deepEqual((await git(['worktree', 'list', '--porcelain'])).split('\n').filter((line) => line.startsWith('worktree ')), [`worktree ${await realpath(repo)}`], 'the stale registration is pruned');
  assert.equal(await access(join(repo, '.git')).then(() => true, () => false), true, 'the connected checkout is untouched');
  assert.equal(response.state.tasks.find((entry) => entry.id === 'kept')?.workspacePath, '/retained/kept');
});

test('removing the worktree of a task from another repository is refused before any Git work', async (t) => {
  const { engine, repo, removals } = await fixture(t);
  const other = await realpath(await mkdtemp(join(tmpdir(), 'startup-other-repo-'))); t.after(() => rm(other, { recursive: true, force: true }));
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'create_task', title: 'Draft the launch post', description: 'For this repository.', departmentId: 'marketing' });
  const created = engine.getState().tasks.at(-1)!;
  const emitted: WorkspaceState[] = []; engine.subscribe((state) => emitted.push(state));
  await engine.dispatch({ type: 'task_action', taskId: created.id, action: 'start' });
  // Like a client, act on the emitted result; the job slot is released right after it is emitted.
  await waitFor(() => emitted.some((state) => state.tasks.find((item) => item.id === created.id)?.status === 'review')); await new Promise<void>((resolve) => setImmediate(resolve));
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: false } });
  await engine.dispatch({ type: 'connect_repo', path: other });
  assert.ok(engine.getState().tasks.find((item) => item.id === created.id)?.workspacePath);
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: created.id }), refused(409, /^Reconnect this task’s repository before removing its worktree\.$/));
  assert.equal(removals.length, 0, 'the worktree adapter is not called');
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'remove_worktree', taskId: created.id });
  assert.equal(removals.length, 1);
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

test('a failed task cannot remove the worktree it continues from a done prerequisite, so it can still be retried there', async (t) => {
  const { engine, removals, calls } = await fixture(t, { tasks: [task('engineering', { status: 'done', departmentId: 'engineering', workspacePath: '/retained/shared' }), task('qa', { status: 'failed', departmentId: 'engineering', dependsOn: ['engineering'], handoff: 'delivery', workspacePath: '/retained/shared' }), task('parent', { status: 'done', workspacePath: '/retained/inherited' }), task('follow', { status: 'failed', dependsOn: ['parent'], workspacePath: '/retained/inherited' })] });
  const find = (id: string) => engine.getState().tasks.find((item) => item.id === id)!;
  for (const [id, prerequisite, other] of [['qa', 'engineering', 'qa'], ['follow', 'parent', 'follow']]) {
    // Removing it would clear the done prerequisite's record: a delivery handoff could never start again, and a follow-up would only be offered a hold.
    await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: id }), refused(409, new RegExp(`^This task continues from the worktree of its done prerequisite “${prerequisite}”\\. .*could never be retried`)));
    assert.match(worktreeRemovalBlocker(engine.getState(), find(id)) ?? '', /could never be retried/, 'the UI hides the control the server refuses');
    await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: prerequisite }), refused(409, new RegExp(`Other tasks still use this worktree: “${other}”\\.`)));
  }
  assert.equal(removals.length, 0);
  // The failed QA handoff is retried in the delivered worktree.
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'task_action', taskId: 'qa', action: 'start' });
  await waitFor(() => find('qa').status === 'review');
  assert.equal(calls[0].upstreamWorkspacePath, '/retained/shared');
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: false } });
  // Once the follow-up is dismissed, the worktree can be removed through either task.
  await engine.dispatch({ type: 'task_action', taskId: 'follow', action: 'dismiss' });
  assert.equal(worktreeRemovalBlocker(engine.getState(), find('follow')), null); assert.equal(worktreeRemovalBlocker(engine.getState(), find('parent')), null);
  await engine.dispatch({ type: 'remove_worktree', taskId: 'follow' });
  assert.deepEqual(removals.map((item) => item.workspacePath), ['/retained/inherited']);
  assert.equal(find('parent').workspacePath, undefined); assert.equal(find('follow').workspacePath, undefined);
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
  // A symlinked tmpdir() (/var on macOS): the directory that holds the mkdtemp directory has two spellings.
  const directory = await mkdtemp(join(tmpdir(), 'startup-engine-alias-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const holder = join(directory, 'tmp'), alias = join(directory, 'tmp-alias'); await symlink(holder, alias);
  const real = join(holder, 'startup-team-task-AbC123', 'workspace'), aliased = join(alias, 'startup-team-task-AbC123', 'workspace'); await mkdir(real, { recursive: true });
  const { engine, removals } = await fixture(t, { tasks: [task('engineering', { status: 'failed', workspacePath: aliased }), task('qa', { status: 'review', workspacePath: real, handoffWorkspacePath: aliased })] });
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'engineering' }), refused(409, /“qa”/));
  await assert.rejects(engine.dispatch({ type: 'remove_worktree', taskId: 'qa' }), refused(409, /“engineering”/));
  assert.equal(removals.length, 0);
  // Saved spellings are canonicalized when the workspace opens, so the UI's string comparison hides the control the server refuses.
  const state = engine.getState(), canonical = await realpath(real);
  assert.deepEqual(state.tasks.map((item) => [item.workspacePath, item.handoffWorkspacePath]), [[canonical, undefined], [canonical, canonical]]);
  for (const item of state.tasks) assert.match(worktreeRemovalBlocker(state, item) ?? '', /Other tasks still use this worktree/);
});

test('opening the workspace never follows a symlink planted at a recorded worktree or its mkdtemp directory, also for an interrupted job', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'startup-engine-planted-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const holder = join(directory, 'tmp'), alias = join(directory, 'tmp-alias'), founder = join(directory, 'founder-feature'), elsewhere = join(directory, 'elsewhere');
  await mkdir(join(holder, 'startup-team-task-AbC123'), { recursive: true }); await mkdir(join(holder, 'startup-team-task-GhI789', 'workspace'), { recursive: true });
  await mkdir(founder); await mkdir(join(elsewhere, 'workspace'), { recursive: true }); await symlink(holder, alias);
  // An agent that can write tmpdir() replaced its worktree, or the mkdtemp directory holding it, with a symlink to another directory.
  const leaf = join(holder, 'startup-team-task-AbC123', 'workspace'), parent = join(holder, 'startup-team-task-DeF456', 'workspace');
  await symlink(founder, leaf); await symlink(elsewhere, dirname(parent));
  const { engine } = await fixture(t, {
    tasks: [task('leaf', { status: 'review', workspacePath: leaf, handoffWorkspacePath: leaf }), task('interrupted', { status: 'running', workspacePath: parent }), task('aliased', { status: 'review', workspacePath: join(alias, 'startup-team-task-GhI789', 'workspace') })],
    jobWorkspaces: { interrupted: parent },
  });
  const state = engine.getState(), canonical = await realpath(holder), byId = (id: string) => state.tasks.find((item) => item.id === id)!;
  assert.deepEqual([byId('leaf').workspacePath, byId('leaf').handoffWorkspacePath], [join(canonical, 'startup-team-task-AbC123', 'workspace'), join(canonical, 'startup-team-task-AbC123', 'workspace')], 'the task is not rebound to the symlink’s target');
  assert.equal(byId('interrupted').workspacePath, join(canonical, 'startup-team-task-DeF456', 'workspace'), 'recovery keeps the recorded worktree, not the target of a symlinked mkdtemp directory');
  const evidence = byId('interrupted').evidence.find((item) => item.label === 'Interrupted provider job')!;
  assert.ok(evidence.detail.includes(join(canonical, 'startup-team-task-DeF456', 'workspace'))); assert.ok(!evidence.detail.includes(elsewhere));
  assert.equal(byId('aliased').workspacePath, join(canonical, 'startup-team-task-GhI789', 'workspace'), 'a symlinked tmpdir() is still resolved');
});

test('with the real provider runner, a symlink present at restart and removed later never makes a handoff run in another worktree', async (t) => {
  const { engine, store, adapters, repo } = await fixture(t, { tasks: [task('build', { status: 'review', departmentId: 'engineering', agentId: 'agent-engineer' }), task('verify', { departmentId: 'engineering', agentId: 'agent-qa', dependsOn: ['build'], handoff: 'delivery' })] });
  const vcs = async (args: string[]) => { const result = await runCommand('git', args, { cwd: repo, timeoutMs: 5000 }); assert.equal(result.exitCode, 0, result.stderr); };
  await vcs(['init', '-q']); await writeFile(join(repo, 'README.md'), '# Fixture\n'); await vcs(['add', 'README.md']);
  await vcs(['-c', 'user.name=Worktree Fixture', '-c', 'user.email=worktree@example.test', 'commit', '-qm', 'Fixture']);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'startup-team-task-'))), worktree = join(base, 'workspace'); t.after(() => rm(base, { recursive: true, force: true }));
  const founder = join(dirname(repo), 'founder-feature'); await vcs(['worktree', 'add', '-q', '-b', 'feature', founder]); await writeFile(join(founder, 'precious.txt'), 'Uncommitted founder work.\n');
  await vcs(['worktree', 'add', '--detach', worktree, 'HEAD']);
  await engine.close();
  const saved = await store.load(); saved.live.tasks[0].workspacePath = worktree; await store.save(saved);
  // The task's worktree is swapped for a symlink to the founder's worktree while the server is down.
  await rename(worktree, `${worktree}-moved`); await symlink(founder, worktree);
  const launched: string[] = [];
  const restarted = await WorkspaceEngine.open(store, { ...adapters, runProviderTask: (input) => runProviderTask({ ...input, commandRunner: stubProviders(() => true, async (_command, _args, options) => { launched.push(options!.cwd!); await writeFile(join(options!.cwd!, 'qa.txt'), 'QA notes\n'); return { exitCode: 0, stdout: '', stderr: '' }; }) }) }, { scheduler: false });
  // Closed here rather than in a later hook, which would run after the fixture removed its directory and save it again.
  try {
    assert.equal(restarted.getState().tasks[0].workspacePath, worktree, 'the restart keeps the recorded worktree');
    await rm(worktree);
    await restarted.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await restarted.dispatch({ type: 'task_action', taskId: 'verify', action: 'start' });
    await waitFor(() => restarted.getState().tasks[1].status === 'failed' && restarted.getState().runtime.activeTaskId === null);
    assert.deepEqual(launched, [], 'no provider CLI started'); assert.equal(await access(join(founder, 'qa.txt')).then(() => true, () => false), false);
    assert.match(restarted.getState().tasks[1].artifact, /inherited task worktree does not exist/);
    assert.equal(await access(join(founder, 'precious.txt')).then(() => true, () => false), true);
  } finally { await restarted.close(); }
});

test('a provider run’s worktree registration is recorded with its worktree and required by inherited runs and removal', async (t) => {
  const registration = '/repo/.git/worktrees/workspace';
  const { engine, calls, removals } = await fixture(t, {
    tasks: [task('build'), task('verify', { dependsOn: ['build'] }), task('legacy', { status: 'failed', workspacePath: '/retained/legacy' })],
    run: async (input) => {
      if (input.upstreamWorkspacePath) return { exitCode: 0, stdout: 'Verified.', stderr: '', workspacePath: input.upstreamWorkspacePath, workspaceGitDir: input.upstreamGitDir, worktreeChanged: false };
      await input.onWorkspace?.('/retained/build', registration);
      assert.equal(engine.getState().tasks[0].workspaceGitDir, registration, 'the registration is recorded with the worktree before the CLI runs');
      return { exitCode: 0, stdout: 'Built.', stderr: '', workspacePath: '/retained/build', workspaceGitDir: registration };
    },
  });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'build', action: 'start' });
  await waitFor(() => engine.getState().tasks[0].status === 'review' && engine.getState().runtime.activeTaskId === null);
  assert.equal(engine.getState().tasks[0].workspaceGitDir, registration);
  await engine.dispatch({ type: 'task_action', taskId: 'build', action: 'accept' }); await engine.dispatch({ type: 'task_action', taskId: 'verify', action: 'start' });
  await waitFor(() => engine.getState().tasks[1].status === 'review' && engine.getState().runtime.activeTaskId === null);
  assert.equal(calls[1].upstreamWorkspacePath, '/retained/build'); assert.equal(calls[1].upstreamGitDir, registration, 'an inherited run requires the registration its source recorded');
  assert.equal(engine.getState().tasks[1].workspaceGitDir, registration);
  await engine.dispatch({ type: 'task_action', taskId: 'verify', action: 'accept' });
  await engine.dispatch({ type: 'remove_worktree', taskId: 'verify' });
  assert.deepEqual(removals[0], { repoPath: engine.getState().company.repoPath, workspacePath: '/retained/build', workspaceGitDir: registration });
  assert.deepEqual(engine.getState().tasks.slice(0, 2).map((item) => [item.workspacePath, item.workspaceGitDir]), [[undefined, undefined], [undefined, undefined]], 'removal clears the registration with the path');
  // A record saved without a registration still works through the existing checks.
  await engine.dispatch({ type: 'remove_worktree', taskId: 'legacy' });
  assert.deepEqual(removals[1], { repoPath: engine.getState().company.repoPath, workspacePath: '/retained/legacy' });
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

type RunResult = Awaited<ReturnType<EngineAdapters['runProviderTask']>>;
const rereviews = (state: WorkspaceState, id: string) => state.tasks.find((item) => item.id === id)!.evidence.filter((item) => item.label === 'Acceptance needs another review');

test('a follow-up refused before it adopts the prerequisite worktree keeps the prerequisite accepted, with no re-review evidence', async (t) => {
  // What runProviderTask returns when it refuses before adopting the inherited worktree: no workspacePath, so worktreeChanged is undefined.
  const refusals: RunResult[] = [
    { exitCode: null, stdout: '', stderr: '', error: 'Commit or move uncommitted changes first. Provider tasks start from a clean committed repository so their isolated worktree contains your current work.', evidence: [], interrupted: false },
    { exitCode: null, stdout: '', stderr: '', error: 'Sign in using the native CLI on this server.', evidence: [], interrupted: false },
    { exitCode: null, stdout: '', stderr: '', error: 'Task interrupted before launch.', evidence: [], interrupted: true },
    { exitCode: null, stdout: '', stderr: '', error: 'The inherited task worktree does not exist. It may have been removed outside this workspace; no provider was started.', evidence: [], interrupted: false, upstreamMissing: true },
    { exitCode: null, stdout: '', stderr: '', error: 'The inherited workspace is not a worktree of the connected repository.', evidence: [], interrupted: false },
  ];
  const { engine, calls } = await fixture(t, { tasks: [task('build', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: '/retained/build' }), task('docs', { dependsOn: ['build'] })], run: async () => refusals[calls.length - 1] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  for (const [index, refusal] of refusals.entries()) {
    // The refused follow-up can be started again at once: its prerequisite is still accepted.
    await engine.dispatch({ type: 'task_action', taskId: 'docs', action: 'start' });
    await waitFor(() => calls.length === index + 1 && engine.getState().tasks[1].status === 'failed' && engine.getState().runtime.activeTaskId === null);
    const state = engine.getState();
    assert.equal(calls[index].upstreamWorkspacePath, '/retained/build');
    assert.equal(state.tasks[0].status, 'done', `“${refusal.error}” does not revoke the acceptance`);
    assert.deepEqual(rereviews(state, 'build'), []);
    assert.ok(!state.activity.some((item) => item.title === 'Prior acceptance invalidated'));
  }
});

test('a follow-up that adopted the prerequisite worktree sends it back to review unless it proves the contents unchanged', async (t) => {
  // Each follow-up continues in build's worktree. An adopted run reports that worktree as its workspacePath, also when it then fails.
  // Only an observed change is worded as one: an incomplete comparison (checked-out submodule content), or a run that failed after its CLI started, is not.
  const results: Record<string, Omit<RunResult, 'workspacePath'>> = {
    unproven: { exitCode: 0, stdout: 'Draft', stderr: '' },
    changed: { exitCode: 0, stdout: 'Draft', stderr: '', worktreeChanged: true },
    incomplete: { exitCode: 0, stdout: 'Draft', stderr: '', worktreeChanged: true, comparisonIncomplete: true },
    crashed: { exitCode: null, stdout: '', stderr: '', error: 'Task runner failed. Any created worktree was retained for inspection.', worktreeChanged: true, comparisonIncomplete: true },
    unchanged: { exitCode: 0, stdout: 'Draft', stderr: '', worktreeChanged: false },
  };
  const { engine, calls } = await fixture(t, {
    tasks: [task('build', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: '/retained/build' }), ...Object.keys(results).map((id) => task(id, { dependsOn: ['build'] }))],
    run: async (input) => ({ ...results[input.task.id], workspacePath: input.upstreamWorkspacePath }),
  });
  const build = () => engine.getState().tasks[0];
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  for (const [index, [id, detail]] of ([['unproven', /without a complete unchanged-content proof/], ['changed', /changed this retained worktree/], ['incomplete', /without a complete unchanged-content proof/], ['crashed', /without a complete unchanged-content proof/]] as const).entries()) {
    await engine.dispatch({ type: 'task_action', taskId: id, action: 'start' });
    await waitFor(() => build().status === 'review' && engine.getState().runtime.activeTaskId === null);
    assert.equal(calls.at(-1)?.upstreamWorkspacePath, '/retained/build');
    const evidence = rereviews(engine.getState(), 'build');
    assert.equal(evidence.length, index + 1, `${id} adds one re-review entry`);
    assert.match(evidence[index].detail, detail); assert.doesNotMatch(evidence[index].detail, id === 'changed' ? /unchanged-content proof/ : /changed this/); assert.equal(evidence[index].source, 'observed'); assert.equal(evidence[index].kind, 'diff');
    // Re-accepting lets the next follow-up start.
    await engine.dispatch({ type: 'task_action', taskId: 'build', action: 'accept' });
  }
  assert.equal(engine.getState().activity.filter((item) => item.title === 'Prior acceptance invalidated').length, 4);
  await engine.dispatch({ type: 'task_action', taskId: 'unchanged', action: 'start' });
  await waitFor(() => engine.getState().tasks.find((item) => item.id === 'unchanged')!.status === 'review');
  assert.equal(build().status, 'done', 'a run that proves the worktree unchanged keeps the acceptance');
  assert.equal(rereviews(engine.getState(), 'build').length, 4);
});

// Answers the provider CLI's version and auth checks, forwards other commands to the real runner, and calls `execute` in place of a model CLI.
function stubProviders(signedIn: () => boolean, execute: CommandRunner): CommandRunner {
  return async (command, args, options) => {
    if (command !== 'claude' && command !== 'codex') return runCommand(command, args, options);
    if (args[0] === '--version') return { exitCode: 0, stdout: 'fixture-cli 1.0', stderr: '' };
    if (args[0] === 'auth') return { exitCode: 0, stdout: JSON.stringify({ loggedIn: signedIn() }), stderr: '' };
    if (args[0] === 'login') return { exitCode: 0, stdout: '', stderr: signedIn() ? 'Logged in using ChatGPT' : 'Not logged in' };
    return execute(command, args, options);
  };
}

test('with the real provider runner, pre-launch refusals keep the prerequisite accepted and an adopted run that edits its worktree reopens it', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'startup-team-task-'))), worktree = join(base, 'workspace'); t.after(() => rm(base, { recursive: true, force: true }));
  const { engine, adapters, repo } = await fixture(t, { tasks: [task('build', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: worktree }), task('docs', { dependsOn: ['build'] })] });
  const vcs = async (args: string[]) => { const result = await runCommand('git', args, { cwd: repo, timeoutMs: 5000 }); assert.equal(result.exitCode, 0, result.stderr); };
  await vcs(['init', '-q']); await writeFile(join(repo, 'README.md'), '# Fixture\n'); await vcs(['add', 'README.md']);
  await vcs(['-c', 'user.name=Worktree Fixture', '-c', 'user.email=worktree@example.test', 'commit', '-qm', 'Fixture']);
  await vcs(['worktree', 'add', '--detach', worktree, 'HEAD']);
  let signedIn = true, runs = 0, executions = 0;
  adapters.runProviderTask = (input) => { runs++; return runProviderTask({ ...input, commandRunner: stubProviders(() => signedIn, async (_command, _args, options) => { executions++; await writeFile(join(options!.cwd!, 'NOTES.md'), 'Follow-up notes\n'); return { exitCode: 0, stdout: '', stderr: '' }; }) }); };
  const find = (id: string) => engine.getState().tasks.find((item) => item.id === id)!;
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  const attempt = async (status: string) => { const before = runs; await engine.dispatch({ type: 'task_action', taskId: 'docs', action: 'start' }); await waitFor(() => runs === before + 1 && find('docs').status === status && engine.getState().runtime.activeTaskId === null); };
  // An uncommitted file in the connected checkout, then a signed-out CLI: both are refused before the inherited worktree is adopted.
  await writeFile(join(repo, 'scratch.txt'), 'Uncommitted\n');
  await attempt('failed');
  assert.match(find('docs').artifact, /Commit or move uncommitted changes first/);
  await rm(join(repo, 'scratch.txt')); signedIn = false;
  await attempt('failed');
  assert.match(find('docs').artifact, /Sign in using the native CLI/);
  assert.equal(executions, 0); assert.equal(find('build').status, 'done'); assert.deepEqual(rereviews(engine.getState(), 'build'), []);
  // Signed in again, but the worktree's .git file no longer names its registered gitdir (an earlier agent rewrote it, or the repository folder moved).
  // That is refused after the worktree is adopted and before any CLI starts in it, so the prerequisite keeps its acceptance on every retry.
  signedIn = true;
  const pointer = await readFile(join(worktree, '.git'), 'utf8');
  await writeFile(join(worktree, '.git'), `gitdir: ${join(base, 'elsewhere')}\n`);
  for (let retry = 0; retry < 2; retry++) {
    await attempt('failed');
    assert.match(engine.getState().runtime.error ?? '', /does not point to the Git directory registered for it/);
    assert.equal(find('build').status, 'done', `retry ${retry} keeps the acceptance`);
  }
  assert.equal(executions, 0); assert.deepEqual(rereviews(engine.getState(), 'build'), []);
  assert.ok(!engine.getState().activity.some((item) => item.title === 'Prior acceptance invalidated'));
  // Once the .git file is repaired, the follow-up runs in the inherited worktree and adds a file there.
  await writeFile(join(worktree, '.git'), pointer);
  await attempt('review');
  assert.equal(executions, 1); assert.equal(find('docs').workspacePath, worktree);
  assert.equal(find('build').status, 'review');
  const evidence = rereviews(engine.getState(), 'build'); assert.equal(evidence.length, 1); assert.match(evidence[0].detail, /changed this retained worktree/);
});

test('with the real provider runner, a pause after a follow-up adopts the prerequisite worktree and before its CLI launches keeps the prerequisite accepted', async (t) => {
  // build's worktree has checked-out submodule content, so no before/after comparison of it is complete: only a CLI that never launched leaves it unchanged.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'startup-team-task-'))), worktree = join(base, 'workspace'); t.after(() => rm(base, { recursive: true, force: true }));
  const outside = await mkdtemp(join(tmpdir(), 'startup-outside-test-')); t.after(() => rm(outside, { recursive: true, force: true }));
  const { engine, adapters, repo } = await fixture(t, { tasks: [task('build', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: worktree }), task('docs', { dependsOn: ['build'] })] });
  const vcs = async (args: string[], cwd = repo) => { const result = await runCommand('git', args, { cwd, timeoutMs: 5000 }); assert.equal(result.exitCode, 0, result.stderr); };
  await vcs(['init', '-q']); await writeFile(join(repo, 'README.md'), '# Fixture\n'); await vcs(['add', 'README.md']);
  await vcs(['-c', 'user.name=Worktree Fixture', '-c', 'user.email=worktree@example.test', 'commit', '-qm', 'Fixture']);
  await commitSubmodule(repo, join(outside, 'library'));
  await vcs(['worktree', 'add', '--detach', worktree, 'HEAD']);
  await vcs(['clone', '-q', `--separate-git-dir=${join(worktree, '.subgit')}`, join(outside, 'library'), join(worktree, 'sub')], worktree);
  let runs = 0, finished = 0, executions = 0;
  // The founder pauses docs once the engine has saved the adopted worktree, while the run checks and snapshots it.
  adapters.runProviderTask = async (input) => {
    runs++;
    const result = await runProviderTask({ ...input, onWorkspace: async (path) => { await input.onWorkspace!(path); await engine.dispatch({ type: 'task_action', taskId: 'docs', action: 'pause' }); }, commandRunner: stubProviders(() => true, async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; }) });
    finished++; return result;
  };
  const find = (id: string) => engine.getState().tasks.find((item) => item.id === id)!;
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'task_action', taskId: 'docs', action: 'start' });
  await waitFor(() => finished === 1 && engine.getState().runtime.activeTaskId === null && engine.getState().activity.some((item) => item.title === 'Interrupted output retained'));
  assert.equal(runs, 1); assert.equal(executions, 0, 'no CLI was launched');
  assert.equal(find('docs').status, 'paused');
  assert.equal(find('build').status, 'done');
  assert.deepEqual(rereviews(engine.getState(), 'build'), []);
  assert.ok(!engine.getState().activity.some((item) => item.title === 'Prior acceptance invalidated'));
});
