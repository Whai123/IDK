import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ProviderStatus, WorkspaceState } from '../src/lib/types.ts';
import { WorkspaceEngine } from '../server/engine.ts';
import type { PersistedWorkspace, WorkspaceStore } from '../server/store.ts';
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

test('a scheduled inspection rejected by shutdown writes nothing after close', async (t) => {
  let clock = Date.parse(now);
  const { engine, store } = await fixture(t, { now: () => new Date(clock) });
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  clock = Date.parse(engine.getState().runtime.nextCycleAt!) + 1;
  const cycle = engine.tick(); const closing = engine.close();
  await Promise.all([cycle, closing]);
  const saved = await store.load();
  assert.equal(saved.history!.live.checkpoints[0].kind, 'shutdown');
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
  const cycle = engine.tick(); await waitFor(() => !!fail);
  const closing = engine.close(); fail!(new Error('Repository went away.'));
  await Promise.all([cycle, closing]);
  const saved = await store.load();
  assert.equal(saved.history!.live.checkpoints[0].kind, 'shutdown');
  assert.equal(saved.live.runtime.nextCycleAt, null); assert.equal(saved.live.runtime.error, null);
  assert.equal(engine.getState().runtime.nextCycleAt, null); assert.equal(engine.getState().runtime.error, null);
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
