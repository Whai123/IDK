import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderStatus, Task, WorkspaceState } from '../src/lib/types.ts';
import { WorkspaceEngine } from '../server/engine.ts';
import type { EngineAdapters } from '../server/engine.ts';
import { runCommand } from '../server/providers.ts';
import type { PersistedWorkspace, WorkspaceStore } from '../server/store.ts';
import { worktreeRemovalBlocker } from '../src/lib/worktrees.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

// Replaces store.save so that a save fails when failing(value) is true, as on a full disk.
function failingSaves(t: TestContext, store: WorkspaceStore, failing: (value: PersistedWorkspace) => boolean): void {
  const save = store.save.bind(store);
  store.save = async (value) => { if (failing(value)) throw new Error('No space left on device.'); return save(value); };
  t.after(() => { store.save = save; });
}
function captureEmits(engine: WorkspaceEngine): WorkspaceState[] { const emitted: WorkspaceState[] = []; engine.subscribe((state) => emitted.push(state)); return emitted; }
const providerChecks = (checkedAt: string): ProviderStatus[] => [{ id: 'claude', installed: true, authenticated: true, detail: 'Fake test provider', checkedAt }, { id: 'codex', installed: true, authenticated: true, detail: 'Fake test provider', checkedAt }];
async function checkpointCounts(store: WorkspaceStore): Promise<{ demo: number; live: number }> { const saved = await store.load(); return { demo: saved.history!.demo.checkpoints.length, live: saved.history!.live.checkpoints.length }; }

test('a provider start that cannot be saved stays visible and reported, and the job still runs', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { engine, store, calls } = await fixture(t, { tasks: [task('first', { status: 'queued' }), task('second', { status: 'queued' })] });
  failingSaves(t, store, (value) => value.live.tasks.find((item) => item.id === 'first')?.status === 'running');
  const emitted = captureEmits(engine);
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => calls.length === 2 && engine.getState().tasks.every((item) => item.status === 'review'));
  const started = emitted.find((item) => item.tasks[0].status === 'running');
  assert.ok(started, 'subscribers see the unsaved start');
  assert.match(started.runtime.error ?? '', /could not be saved: No space left on device\./);
  assert.deepEqual(calls.map((input) => input.task.id), ['first', 'second'], 'the job slot is released after the unsaved start');
  assert.ok(logged.mock.callCount() >= 1, 'the save failure is logged');
  assert.equal((await store.load()).live.tasks[0].status, 'review', 'the next successful save records the result');
});

test('provider results that cannot be saved are kept, reported and emitted, and the queue keeps moving', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  let failing = false;
  const { engine, store, adapters, calls } = await fixture(t, { tasks: [task('first', { status: 'queued' }), task('second', { status: 'queued' })], run: async (input) => { failing = true; return { exitCode: 0, stdout: `Draft for ${input.task.id}`, stderr: '', workspacePath: `/retained/${input.task.id}` }; } });
  failingSaves(t, store, () => failing);
  const emitted = captureEmits(engine);
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => calls.length === 2 && engine.getState().tasks.every((item) => item.status === 'review'));
  const state = engine.getState();
  assert.deepEqual(state.tasks.map((item) => item.status), ['review', 'review'], 'a provider run that already happened is not rolled back');
  assert.match(state.runtime.error ?? '', /could not be saved: No space left on device\./);
  assert.deepEqual(emitted.at(-1)?.tasks.map((item) => item.status), ['review', 'review'], 'subscribers see the unsaved results');
  assert.equal(emitted.at(-1)?.runtime.error, state.runtime.error);
  assert.ok(logged.mock.callCount() >= 3, 'each failed save is logged');
  assert.equal((await store.load()).live.tasks[0].status, 'running', 'the file still holds the last saved state');
  failing = false; await engine.dispatch({ type: 'send_message', text: 'Disk space is back.' });
  const recovered = await store.load();
  assert.deepEqual(recovered.live.tasks.map((item) => item.status), ['review', 'review'], 'the next successful save records the kept results');
  assert.equal(recovered.live.runtime.error, null, 'the saved file does not claim the saved results were not saved');
  assert.equal(engine.getState().runtime.error, null, 'the report is cleared once the results are saved');
  await engine.close();
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try { assert.equal(restarted.getState().runtime.error, null); } finally { await restarted.close(); }
});

test('a provider error whose record cannot be saved is reported and emitted instead of swallowed', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  let failing = false;
  const { engine, store, calls } = await fixture(t, { tasks: [task('crashing', { status: 'queued' }), task('after', { status: 'queued' })], run: async (input) => { if (input.task.id === 'crashing') { failing = true; throw new Error('Provider crashed.'); } return { exitCode: 0, stdout: 'Draft', stderr: '', workspacePath: '/retained/after' }; } });
  failingSaves(t, store, () => failing);
  const emitted = captureEmits(engine);
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[0].status === 'failed' && emitted.some((item) => item.tasks[0].status === 'failed'));
  const failed = emitted.find((item) => item.tasks[0].status === 'failed')!;
  assert.equal(failed.runtime.error, 'Provider crashed. The error could not be saved: No space left on device.');
  assert.ok(logged.mock.callCount() >= 1);
  await waitFor(() => calls.length === 2 && engine.getState().tasks[1].status === 'review');
  failing = false;
});

// Each action stops the running job. If its save fails, the rollback restores the task to 'running', so its job must keep running too.
for (const [name, action] of [
  ['a task pause', { type: 'task_action', taskId: 'first', action: 'pause' }],
  ['a dismissal', { type: 'task_action', taskId: 'first', action: 'dismiss' }],
  ['a team pause', { type: 'set_config', config: { paused: true } }],
  ['turning provider runs off', { type: 'set_config', config: { allowProviderRuns: false } }],
  ['a mission change', { type: 'set_mission', mission: 'Focus on documentation maintainers.' }],
  ['entering the sample replay', { type: 'set_mode', mode: 'demo' }],
  ['a sample replay reset', { type: 'reset_demo' }],
] as const) test(`a failed save of ${name} leaves the job running, so no task is left running without a job`, async (t) => {
  const signals: Record<string, AbortSignal> = {};
  const { engine, store, calls } = await fixture(t, {
    tasks: [task('first', { status: 'queued' }), task('second', { status: 'queued' })],
    run: async (input) => {
      signals[input.task.id] = input.signal;
      await new Promise<void>((resolve) => { if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true }); });
      return { exitCode: null, stdout: `Partial ${input.task.id}`, stderr: '', interrupted: true, workspacePath: `/retained/${input.task.id}` };
    },
  });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => !!signals.first);
  let failing = true; failingSaves(t, store, () => failing);
  await assert.rejects(engine.dispatch(action), /No space left on device/);
  failing = false;
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  const state = engine.getState();
  assert.equal(signals.first.aborted, false, 'the rolled-back action does not stop the job');
  assert.deepEqual(state.tasks.map((item) => item.status), ['running', 'queued']);
  assert.equal(state.runtime.status, 'working'); assert.equal(state.runtime.activeTaskId, 'first');
  assert.deepEqual(calls.map((input) => input.task.id), ['first'], 'no second job starts beside it');
  // Once a save succeeds, the action stops the job and its task does not stay running.
  await engine.dispatch(action);
  assert.equal(signals.first.aborted, true);
  if (engine.getState().mode === 'demo') await engine.dispatch({ type: 'set_mode', mode: 'live' });
  await waitFor(() => engine.getState().tasks[0].artifact.includes('Partial first'));
  const live = engine.getState();
  assert.notEqual(live.tasks[0].status, 'running');
  assert.ok(live.tasks.filter((item) => item.status === 'running').length <= 1);
});

for (const outcome of ['result', 'error'] as const) test(`a job ${outcome} applied after shutdown has invalidated the job pauses its task instead of leaving it running`, async (t) => {
  let finish!: () => void; const finished = new Promise<void>((resolve) => { finish = resolve; });
  const { engine, store, calls } = await fixture(t, { tasks: [task('first', { status: 'queued' })], run: async () => { await finished; if (outcome === 'error') throw new Error('Provider crashed.'); return { exitCode: 0, stdout: 'Draft', stderr: '', workspacePath: '/retained/first' }; } });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => calls.length === 1 && engine.getState().tasks[0].status === 'running');
  // A slow save holds the lock, so the finished job's result waits behind it and close() invalidates the job before the result is applied.
  let unblock!: () => void; const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  const save = store.save.bind(store); store.save = async (value) => { await blocked; return save(value); };
  t.after(() => { store.save = save; });
  const emitted = captureEmits(engine);
  const message = engine.dispatch({ type: 'send_message', text: 'Saved slowly.' });
  finish(); await new Promise<void>((resolve) => setImmediate(resolve));
  const closing = engine.close();
  unblock(); await Promise.all([message, closing]);
  const interrupted = emitted.find((state) => outcome === 'error' ? state.runtime.error === 'Provider crashed.' : state.activity[0]?.title === 'Interrupted output retained');
  assert.ok(interrupted, `the ${outcome} was applied after close() invalidated the job`);
  assert.equal(interrupted.tasks[0].status, 'paused', 'the task is not shown running after its job ended'); assert.equal(interrupted.runtime.activeTaskId, null);
  const saved = await store.load(); assert.equal(saved.live.tasks[0].status, 'paused'); assert.equal(saved.pausedFrom.first, 'queued');
});

test('a scheduled inspection rejected by shutdown writes nothing after close', async (t) => {
  let clock = Date.parse(now);
  const { engine, store } = await fixture(t, { now: () => new Date(clock) });
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  clock = Date.parse(engine.getState().runtime.nextCycleAt!) + 1;
  const checkpoints = engine.getHistory().entries.length;
  const cycle = engine.tick(); const closing = engine.close();
  await Promise.all([cycle, closing]);
  const saved = await store.load();
  assert.equal(saved.history!.live.checkpoints.length, checkpoints, 'neither the rejected inspection nor a close without a job records a checkpoint');
  assert.equal(saved.live.runtime.nextCycleAt, null); assert.equal(saved.live.runtime.error, null);
  assert.equal(engine.getState().runtime.nextCycleAt, null); assert.equal(engine.getState().runtime.error, null);
  assert.equal(engine.getHistory().entries.some((entry) => entry.kind === 'inspection_error'), false);
});

test('a scheduled inspection that fails while the server closes writes nothing after close', async (t) => {
  let clock = Date.parse(now);
  const { engine, store, adapters } = await fixture(t, { now: () => new Date(clock) });
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  let fail: ((error: Error) => void) | undefined;
  adapters.inspectRepository = () => new Promise((_resolve, reject) => { fail = reject; });
  clock = Date.parse(engine.getState().runtime.nextCycleAt!) + 1;
  const checkpoints = engine.getHistory().entries.length;
  const cycle = engine.tick(); await waitFor(() => !!fail);
  const closing = engine.close(); fail!(new Error('Repository went away.'));
  await Promise.all([cycle, closing]);
  const saved = await store.load();
  assert.equal(saved.history!.live.checkpoints.length, checkpoints, 'neither the failed inspection nor a close without a job records a checkpoint');
  assert.equal(saved.live.runtime.nextCycleAt, null); assert.equal(saved.live.runtime.error, null);
  assert.equal(engine.getState().runtime.nextCycleAt, null); assert.equal(engine.getState().runtime.error, null);
  assert.equal(engine.getHistory().entries.some((entry) => entry.kind === 'inspection_error'), false);
});

test('a queued task without an available teammate does not block later runnable tasks', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('unstaffed', { status: 'queued', departmentId: 'sales', agentId: 'agent-sales' }), task('staffed', { status: 'queued' })] });
  await engine.dispatch({ type: 'update_agent', agentId: 'agent-sales', enabled: false });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[1].status === 'review');
  assert.deepEqual(calls.map((input) => input.task.id), ['staffed']); assert.equal(engine.getState().tasks[0].status, 'queued');
  await engine.dispatch({ type: 'update_agent', agentId: 'agent-sales', enabled: true });
  await waitFor(() => engine.getState().tasks[0].status === 'review');
  assert.deepEqual(calls.map((input) => input.task.id), ['staffed', 'unstaffed']);
});

test('a restart that only re-checks providers records no checkpoints but shows the new check time', async (t) => {
  const { engine, store, adapters } = await fixture(t);
  await engine.close();
  const counts = () => checkpointCounts(store);
  for (const checkedAt of ['2026-10-12T00:00:00.000Z', '2026-10-13T00:00:00.000Z']) {
    adapters.checkProviders = async () => providerChecks(checkedAt);
    const before = await counts();
    const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
    try {
      assert.deepEqual(await counts(), before, `no checkpoint for a restart at ${checkedAt}`);
      assert.ok(restarted.getState().providers.every((provider) => provider.checkedAt === checkedAt));
      const saved = await store.load(); assert.ok([...saved.live.providers, ...saved.demo.providers].every((provider) => provider.checkedAt === checkedAt));
      await restarted.dispatch({ type: 'send_message', text: 'Recorded once.' });
      const after = await counts(); assert.deepEqual(after, { demo: before.demo, live: before.live + 1 }, 'the next live action does not record a demo checkpoint for the new check time');
    } finally { await restarted.close(); }
  }
  const saved = await store.load(); saved.live.tasks = [task('lost', { status: 'running' })]; await store.save(saved);
  adapters.checkProviders = async () => providerChecks('2026-10-14T00:00:00.000Z');
  const before = await counts();
  const recovered = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    assert.equal(recovered.getHistory().entries[0].kind, 'recovery');
    assert.deepEqual(await counts(), { demo: before.demo, live: before.live + 1 });
  } finally { await recovered.close(); }
});

test('a restart with continuous inspection on records no checkpoint for the re-armed schedule', async (t) => {
  const { engine, store, adapters } = await fixture(t);
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  await engine.close();
  assert.equal((await store.load()).live.runtime.nextCycleAt, null, 'close() clears the schedule');
  for (const checkedAt of ['2026-10-12T00:00:00.000Z', '2026-10-13T00:00:00.000Z']) {
    adapters.checkProviders = async () => providerChecks(checkedAt);
    const before = await checkpointCounts(store);
    const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
    try {
      assert.deepEqual(await checkpointCounts(store), before, `no checkpoint for a restart at ${checkedAt}`);
      const scheduled = restarted.getState().runtime.nextCycleAt; assert.ok(scheduled, 'the restart re-arms continuous inspection');
      assert.equal((await store.load()).live.runtime.nextCycleAt, scheduled, 'the new schedule is saved');
    } finally { await restarted.close(); }
  }
});

test('closing the workspace kills a provider’s group members that ignore SIGTERM before it returns', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'startup-engine-kill-')), pidFile = join(directory, 'helper.pid');
  t.after(() => rm(directory, { recursive: true, force: true }));
  // A real child process group: the CLI stand-in leaves a helper that ignores SIGTERM and writes to no pipe, then keeps working.
  const { engine } = await fixture(t, { tasks: [task('first', { status: 'queued' })], run: (input) => runCommand('sh', ['-c', '(trap "" TERM; exec sleep 30) </dev/null >/dev/null 2>&1 & echo "$!" > "$1"; sleep 30', 'sh', pidFile], { signal: input.signal, timeoutMs: 10_000 }) });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  let helper = 0; const deadline = Date.now() + 5000;
  while (!(helper = Number(await readFile(pidFile, 'utf8').catch(() => '')))) { if (Date.now() >= deadline) throw new Error('The helper did not start.'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  await engine.close();
  // Well within the 1 s escalation, which the process could otherwise exit before. A killed orphan can stay a zombie when no init reaps it.
  let state = ''; const killedBy = Date.now() + 300;
  do { state = (await runCommand('ps', ['-o', 'stat=', '-p', String(helper)], { timeoutMs: 5000 })).stdout.trim(); } while (state && !state.startsWith('Z') && Date.now() < killedBy);
  assert.ok(!state || state.startsWith('Z'), `the helper is still running: ${state}`);
});

test('a shutdown save that fails still stops the provider job and kills its SIGTERM-ignoring group members before close() rejects', async (t) => {
  t.mock.method(console, 'error', () => {});
  const directory = await mkdtemp(join(tmpdir(), 'startup-engine-kill-')), pidFile = join(directory, 'helper.pid');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { engine, store } = await fixture(t, { tasks: [task('first', { status: 'queued' })], run: (input) => runCommand('sh', ['-c', '(trap "" TERM; exec sleep 30) </dev/null >/dev/null 2>&1 & echo "$!" > "$1"; sleep 30', 'sh', pidFile], { signal: input.signal, timeoutMs: 10_000 }) });
  let failing = false; failingSaves(t, store, () => failing);
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  let helper = 0; const deadline = Date.now() + 5000;
  while (!(helper = Number(await readFile(pidFile, 'utf8').catch(() => '')))) { if (Date.now() >= deadline) throw new Error('The helper did not start.'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  // The disk fills up while the job runs, so close()'s own save fails.
  failing = true;
  await assert.rejects(engine.close(), /No space left on device/);
  // As in the test above, well within the 1 s escalation: a server whose close() rejects exits at once, before that timer could fire.
  let state = ''; const killedBy = Date.now() + 300;
  do { state = (await runCommand('ps', ['-o', 'stat=', '-p', String(helper)], { timeoutMs: 5000 })).stdout.trim(); } while (state && !state.startsWith('Z') && Date.now() < killedBy);
  assert.ok(!state || state.startsWith('Z'), `the helper is still running: ${state}`);
});

test('a clean stop without a running job records no checkpoint, so plain restarts keep the real history', async (t) => {
  const { engine, store, adapters } = await fixture(t);
  await engine.dispatch({ type: 'send_message', text: 'A real founder direction.' });
  await engine.close();
  const before = await store.load();
  assert.equal(before.history!.live.checkpoints[0].kind, 'send_message', 'closing records no shutdown checkpoint');
  for (let index = 0; index < 3; index++) { const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false }); await restarted.close(); }
  const after = await store.load();
  for (const mode of ['demo', 'live'] as const) assert.deepEqual(after.history![mode].checkpoints.map((entry) => entry.id), before.history![mode].checkpoints.map((entry) => entry.id), `plain restarts add no ${mode} checkpoints`);
});

test('opening the workspace removes the temporary files interrupted saves left, and nothing else', async (t) => {
  const { engine, store, adapters } = await fixture(t);
  await engine.close();
  const name = () => `.workspace-${randomUUID()}.tmp`;
  const stale = [join(store.directory, name()), join(store.directory, name())];
  for (const path of stale) await writeFile(path, '{"schemaVersion":1,"partial":');
  const outside = join(dirname(store.directory), 'outside.tmp'); await writeFile(outside, 'Not a workspace save.');
  const linked = join(store.directory, name()); await symlink(outside, linked);
  const folder = join(store.directory, name()); await mkdir(folder);
  const other = join(store.directory, '.workspace-notes.tmp'); await writeFile(other, 'Not a save either.');
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    for (const path of stale) await assert.rejects(lstat(path), { code: 'ENOENT' }, 'a temporary file an interrupted save left is removed');
    assert.ok((await lstat(linked)).isSymbolicLink(), 'a symlink is not a temporary file a save writes'); assert.equal(await readFile(outside, 'utf8'), 'Not a workspace save.');
    assert.ok((await lstat(folder)).isDirectory()); assert.equal(await readFile(other, 'utf8'), 'Not a save either.');
  } finally { await restarted.close(); }
});

// An unclean stop (SIGKILL, a crash, or a closed terminal while SIGHUP was unhandled) ends the server while a provider job runs: nothing after the
// job's last save reaches workspace.json. These tests abandon the first engine mid-job, as such a stop does, and open another on its state directory.
function interruptedRun(workspace: (input: Parameters<EngineAdapters['runProviderTask']>[0]) => string, gitDir?: string) {
  let adopted!: () => void; const recorded = new Promise<void>((resolve) => { adopted = resolve; });
  const run: EngineAdapters['runProviderTask'] = async (input) => {
    await input.onWorkspace?.(workspace(input), gitDir); adopted();
    // The native CLI is still running when the server dies, so this job never reports a result to the abandoned engine.
    return new Promise((resolve) => input.signal.addEventListener('abort', () => resolve({ exitCode: null, stdout: '', stderr: '', interrupted: true, workspacePath: workspace(input), worktreeChanged: true }), { once: true }));
  };
  return { run, recorded };
}

test('an unclean stop mid-job keeps the fresh worktree the job ran in: recovery records it, and resume and removal reach it', async (t) => {
  const retained = '/retained/interrupted';
  const { run, recorded } = interruptedRun(() => retained);
  const { engine, store, adapters } = await fixture(t, { tasks: [task('interrupted')], run });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'interrupted', action: 'start' });
  await recorded;
  const resumed: Parameters<EngineAdapters['runProviderTask']>[0][] = [];
  const restarted = await WorkspaceEngine.open(store, { ...adapters, runProviderTask: async (input) => { resumed.push(input); return { exitCode: 0, stdout: 'Finished in the same worktree.', stderr: '', workspacePath: input.upstreamWorkspacePath, worktreeChanged: true }; } }, { scheduler: false });
  try {
    const state = restarted.getState(), recovered = state.tasks[0];
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.workspacePath, retained, 'the worktree the interrupted job ran in is recorded as the task’s own');
    const evidence = recovered.evidence.find((item) => item.label === 'Interrupted provider job');
    assert.ok(evidence, 'the task’s evidence says an interrupted job ran in that worktree');
    assert.equal(evidence.source, 'observed'); assert.equal(evidence.kind, 'command'); assert.match(evidence.detail, /\/retained\/interrupted/); assert.match(evidence.detail, /not been reviewed/);
    assert.equal(state.runtime.status, 'interrupted'); assert.match(state.runtime.error ?? '', /server stopped/);
    assert.doesNotMatch(state.runtime.error ?? '', /inspect retained evidence/, 'recovery does not promise evidence that may not exist');
    assert.equal(restarted.getHistory().entries[0].kind, 'recovery');
    assert.equal((await store.load()).jobWorkspaces?.interrupted, undefined, 'the recovered job is no longer recorded as running');
    assert.equal(worktreeRemovalBlocker(state, recovered), null, 'the founder can remove the worktree from the workbench');
    await restarted.dispatch({ type: 'task_action', taskId: 'interrupted', action: 'resume' });
    await waitFor(() => restarted.getState().tasks[0].status === 'review');
    assert.equal(resumed.length, 1); assert.equal(resumed[0].upstreamWorkspacePath, retained, 'resume continues in that worktree instead of creating another');
  } finally { await restarted.close(); }
});

test('the registration a job saves with its worktree survives an unclean stop, and resume requires it', async (t) => {
  const retained = '/retained/interrupted', registration = '/repo/.git/worktrees/workspace';
  const { run, recorded } = interruptedRun(() => retained, registration);
  const { engine, store, adapters } = await fixture(t, { tasks: [task('interrupted')], run });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'interrupted', action: 'start' });
  await recorded;
  assert.equal((await store.load()).live.tasks[0].workspaceGitDir, registration, 'the registration is saved with the worktree before the CLI runs');
  const resumed: Parameters<EngineAdapters['runProviderTask']>[0][] = [];
  const restarted = await WorkspaceEngine.open(store, { ...adapters, runProviderTask: async (input) => { resumed.push(input); return { exitCode: 0, stdout: 'Finished.', stderr: '', workspacePath: input.upstreamWorkspacePath, workspaceGitDir: input.upstreamGitDir, worktreeChanged: true }; } }, { scheduler: false });
  try {
    assert.deepEqual([restarted.getState().tasks[0].workspacePath, restarted.getState().tasks[0].workspaceGitDir], [retained, registration]);
    await restarted.dispatch({ type: 'task_action', taskId: 'interrupted', action: 'resume' });
    await waitFor(() => restarted.getState().tasks[0].status === 'review');
    assert.equal(resumed[0].upstreamWorkspacePath, retained); assert.equal(resumed[0].upstreamGitDir, registration);
  } finally { await restarted.close(); }
});

test('an unclean stop mid-job in an inherited worktree sends the done tasks that record it back to review', async (t) => {
  const shared = '/retained/shared';
  const { run, recorded } = interruptedRun((input) => input.upstreamWorkspacePath!);
  const { engine, store, adapters } = await fixture(t, { run, tasks: [
    task('accepted', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: shared }),
    task('verified', { status: 'done', departmentId: 'engineering', agentId: 'agent-qa', dependsOn: ['accepted'], handoff: 'delivery', workspacePath: shared }),
    task('elsewhere', { status: 'done', workspacePath: '/retained/elsewhere' }),
    task('follow-up', { dependsOn: ['accepted'] }),
  ] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'follow-up', action: 'start' });
  await recorded;
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    const byId = (id: string) => restarted.getState().tasks.find((item) => item.id === id)!;
    assert.equal(byId('follow-up').status, 'paused'); assert.equal(byId('follow-up').workspacePath, shared);
    assert.match(byId('follow-up').evidence.find((item) => item.label === 'Interrupted provider job')?.detail ?? '', /\/retained\/shared/);
    for (const id of ['accepted', 'verified']) {
      assert.equal(byId(id).status, 'review', `${id}: prior acceptance does not cover the interrupted job’s changes`);
      const evidence = byId(id).evidence.at(-1)!;
      assert.equal(evidence.label, 'Acceptance needs another review'); assert.equal(evidence.kind, 'diff'); assert.equal(evidence.source, 'observed'); assert.match(evidence.detail, /follow-up/);
    }
    assert.equal(byId('elsewhere').status, 'done', 'a task with another worktree keeps its acceptance');
  } finally { await restarted.close(); }
});

test('a job that changes an inherited worktree re-reviews the same done tasks whether it completes or the server stops uncleanly', async (t) => {
  const shared = '/retained/shared';
  const scenarios: Record<string, Task[]> = {
    // A delivery QA task records the worktree it verified; the follow-up depends only on the delivery.
    qa: [
      task('accepted', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: shared }),
      task('verified', { status: 'done', departmentId: 'engineering', agentId: 'agent-qa', dependsOn: ['accepted'], handoff: 'delivery', workspacePath: shared }),
      task('elsewhere', { status: 'done', workspacePath: '/retained/elsewhere' }),
      task('follow-up', { dependsOn: ['accepted'] }),
    ],
    // A chain in one worktree: the follow-up depends only on B, whose own prerequisite A records the same worktree.
    chain: [task('A', { status: 'done', workspacePath: shared }), task('B', { status: 'done', dependsOn: ['A'], workspacePath: shared }), task('elsewhere', { status: 'done', workspacePath: '/retained/elsewhere' }), task('follow-up', { dependsOn: ['B'] })],
  };
  // Each earlier task's status and its re-review entries, which name the job's task in both paths.
  const outcome = (state: WorkspaceState) => Object.fromEntries(state.tasks.filter((item) => item.id !== 'follow-up').map((item) => {
    const entries = item.evidence.filter((entry) => entry.label === 'Acceptance needs another review');
    return [item.id, `${item.status}: ${entries.length} re-review${entries.every((entry) => entry.source === 'observed' && entry.kind === 'diff' && /“follow-up”/.test(entry.detail)) ? '' : ' (unexpected wording)'}`];
  }));
  for (const [name, tasks] of Object.entries(scenarios)) {
    const completed = await fixture(t, { tasks: structuredClone(tasks), run: async (input) => ({ exitCode: 0, stdout: 'Draft', stderr: '', workspacePath: input.upstreamWorkspacePath, worktreeChanged: true }) });
    await completed.engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await completed.engine.dispatch({ type: 'task_action', taskId: 'follow-up', action: 'start' });
    await waitFor(() => completed.engine.getState().tasks.find((item) => item.id === 'follow-up')!.status === 'review' && completed.engine.getState().runtime.activeTaskId === null);
    const afterResult = outcome(completed.engine.getState());
    const { run, recorded } = interruptedRun((input) => input.upstreamWorkspacePath!);
    const interrupted = await fixture(t, { tasks: structuredClone(tasks), run });
    await interrupted.engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await interrupted.engine.dispatch({ type: 'task_action', taskId: 'follow-up', action: 'start' });
    await recorded;
    const restarted = await WorkspaceEngine.open(interrupted.store, interrupted.adapters, { scheduler: false });
    let afterRecovery: Record<string, string>;
    try { afterRecovery = outcome(restarted.getState()); } finally { await restarted.close(); }
    assert.deepEqual(afterResult, afterRecovery, `${name}: the job's result and recovery agree`);
    const [first, second] = name === 'qa' ? ['accepted', 'verified'] : ['A', 'B'];
    assert.deepEqual(afterResult, { [first]: 'review: 1 re-review', [second]: 'review: 1 re-review', elsewhere: 'done: 0 re-review' }, `${name}: every done task recording the changed worktree is re-reviewed`);
  }
});

// A pause or dismiss is saved first and then aborts the job, which keeps tearing down (the process-group kill and its SIGKILL escalation, then the
// diff and snapshot) until its result is saved. This job adopts a worktree and, once aborted, waits for finish() as such a teardown would.
function teardownRun(workspace: (input: Parameters<EngineAdapters['runProviderTask']>[0]) => string) {
  let adopted!: () => void; const recorded = new Promise<void>((resolve) => { adopted = resolve; });
  let aborted!: () => void; const abortSeen = new Promise<void>((resolve) => { aborted = resolve; });
  let finish!: () => void; const finished = new Promise<void>((resolve) => { finish = resolve; });
  const run: EngineAdapters['runProviderTask'] = async (input) => {
    await input.onWorkspace?.(workspace(input)); adopted();
    await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }));
    aborted(); await finished;
    return { exitCode: null, stdout: '', stderr: '', interrupted: true, workspacePath: workspace(input), worktreeChanged: true };
  };
  return { run, recorded, abortSeen, finish };
}

test('a task dismissed while its aborted job tears down is recovered after an unclean stop without resume wording', async (t) => {
  const shared = '/retained/shared';
  const { run, recorded, abortSeen, finish } = teardownRun((input) => input.upstreamWorkspacePath!);
  const { engine, store, adapters } = await fixture(t, { run, tasks: [task('accepted', { status: 'done', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: shared }), task('follow-up', { dependsOn: ['accepted'] })] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'follow-up', action: 'start' });
  await recorded;
  await engine.dispatch({ type: 'task_action', taskId: 'follow-up', action: 'pause' }); await abortSeen;
  await engine.dispatch({ type: 'task_action', taskId: 'follow-up', action: 'dismiss' });
  const saved = await store.load();
  assert.equal(saved.live.tasks.find((item) => item.id === 'follow-up')?.status, 'dismissed'); assert.equal(saved.jobWorkspaces?.['follow-up'], shared, 'the job is still recorded while it tears down');
  // The server stops uncleanly before the job's result is saved.
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    const state = restarted.getState(), byId = (id: string) => state.tasks.find((item) => item.id === id)!;
    assert.equal(byId('follow-up').status, 'dismissed'); assert.equal(byId('follow-up').workspacePath, shared, 'removal still reaches the worktree');
    const evidence = byId('follow-up').evidence.find((item) => item.label === 'Interrupted provider job');
    assert.ok(evidence); assert.match(evidence.detail, /make sure it has stopped, then review the worktree\.$/); assert.doesNotMatch(evidence.detail, /resum/i, 'a dismissed task cannot be resumed');
    assert.equal(state.runtime.status, 'interrupted'); assert.match(state.runtime.error ?? '', /server stopped/); assert.doesNotMatch(state.runtime.error ?? '', /paused|resum/i);
    assert.equal(byId('accepted').status, 'review', 'a done task recording the worktree is still re-reviewed');
  } finally { await restarted.close(); finish(); }
});

test('a task resumed while its aborted job tears down is held after an unclean stop until the founder resumes it again', async (t) => {
  const retained = '/retained/resumed';
  const { run, recorded, abortSeen, finish } = teardownRun(() => retained);
  const { engine, store, adapters } = await fixture(t, { tasks: [task('resumed')], run });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'resumed', action: 'start' });
  await recorded;
  await engine.dispatch({ type: 'task_action', taskId: 'resumed', action: 'pause' }); await abortSeen;
  await engine.dispatch({ type: 'task_action', taskId: 'resumed', action: 'resume' });
  const saved = await store.load();
  assert.equal(saved.live.tasks[0].status, 'queued'); assert.equal(saved.jobWorkspaces?.resumed, retained, 'the job is still recorded while it tears down');
  // The server stops uncleanly before the job's result is saved; its CLI may still be running in the worktree.
  const runs: Parameters<EngineAdapters['runProviderTask']>[0][] = [];
  const restarted = await WorkspaceEngine.open(store, { ...adapters, runProviderTask: async (input) => { runs.push(input); return { exitCode: 0, stdout: 'Finished in the same worktree.', stderr: '', workspacePath: input.upstreamWorkspacePath, worktreeChanged: true }; } }, { scheduler: false });
  try {
    const state = restarted.getState(), recovered = state.tasks[0];
    assert.equal(recovered.status, 'paused', 'the founder confirms after checking the worktree, as for a running task');
    assert.equal((await store.load()).pausedFrom.resumed, 'queued');
    assert.match(recovered.evidence.find((item) => item.label === 'Interrupted provider job')?.detail ?? '', /Resuming continues in this worktree\./);
    assert.match(state.runtime.error ?? '', /Its task is paused/);
    await restarted.tick(); await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(runs.length, 0, 'no provider starts in the worktree on the first scheduler tick'); assert.equal(restarted.getState().tasks[0].status, 'paused');
    await restarted.dispatch({ type: 'task_action', taskId: 'resumed', action: 'resume' });
    await waitFor(() => restarted.getState().tasks[0].status === 'review');
    assert.equal(runs.length, 1); assert.equal(runs[0].upstreamWorkspacePath, retained, 'resume continues in that worktree');
  } finally { await restarted.close(); finish(); }
});

test('the worktree a job adopts is saved before its CLI runs, and forgotten again when the job reports it gone', async (t) => {
  const vanished = '/retained/vanished';
  let during: { live?: string; saved?: string; job?: string } = {};
  const opened = await fixture(t, { tasks: [task('vanishing')], run: async (input) => {
    await input.onWorkspace?.(vanished);
    const saved = await opened.store.load();
    during = { live: opened.engine.getState().tasks[0].workspacePath, saved: saved.live.tasks[0].workspacePath, job: saved.jobWorkspaces?.vanishing };
    return { exitCode: null, stdout: '', stderr: '', error: 'The isolated task worktree no longer exists. It may have been removed outside this workspace while the task ran.' };
  } });
  const { engine, store, adapters } = opened;
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'vanishing', action: 'start' });
  await waitFor(() => engine.getState().tasks[0].status === 'failed');
  assert.deepEqual(during, { live: vanished, saved: vanished, job: vanished }, 'the running task shows and saves its worktree');
  assert.equal(engine.getState().tasks[0].workspacePath, undefined, 'a worktree the job reports gone is not kept as retained');
  await engine.close(); // waits for the job's save
  assert.equal((await store.load()).jobWorkspaces?.vanishing, undefined, 'a reported result ends the job’s record');
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    assert.equal(restarted.getState().tasks[0].evidence.some((item) => item.label === 'Interrupted provider job'), false, 'a finished job is not recovered as interrupted');
    assert.notEqual(restarted.getHistory().entries[0].kind, 'recovery');
  } finally { await restarted.close(); }
});
