import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Decision, WorkspaceState } from '../src/lib/types.ts';
import { WorkspaceEngine } from '../server/engine.ts';
import type { EngineAdapters } from '../server/engine.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

type Finding = Awaited<ReturnType<EngineAdapters['inspectRepository']>>['findings'][number];
const openDecisionFor = (state: WorkspaceState, taskId: string) => state.decisions.find((decision) => decision.status === 'open' && decision.taskIds.includes(taskId));
const statusOf = (engine: WorkspaceEngine, taskId: string) => engine.getState().tasks.find((item) => item.id === taskId)?.status;
const finding = (key: string, title: string, extra: Partial<Finding> = {}): Finding => ({ key, title, description: `${title}.`, departmentId: 'marketing', priority: 'medium', evidence: [], ...extra });
// Resolves true if the promise settles within a short time, false while it is still pending (for example, blocked behind the engine lock).
const settles = (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 300); })]);
function gate(): { wait: Promise<void>; open: () => void } { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; }
async function otherRepo(t: TestContext): Promise<string> { const path = await realpath(await mkdtemp(join(tmpdir(), 'startup-other-repo-'))); t.after(() => rm(path, { recursive: true, force: true })); return path; }

test('S1: a slow inspect_repo scan does not block other actions, and its findings are applied afterwards', async (t) => {
  const { engine, adapters } = await fixture(t);
  const scan = gate(); let scans = 0;
  adapters.inspectRepository = async (path) => { scans++; await scan.wait; return { repoPath: path, summary: 'Slow scan.', findings: [finding('docs', 'Clarify the setup guide')] }; };
  const inspecting = engine.dispatch({ type: 'inspect_repo' });
  await waitFor(() => scans === 1);
  let sent: boolean;
  try { sent = await settles(engine.dispatch({ type: 'send_message', text: 'Sent while the repository is scanned.' })); } finally { scan.open(); }
  await inspecting;
  assert.equal(sent, true, 'send_message completes while the inspection is still in progress');
  const state = engine.getState();
  assert.ok(state.messages.some((message) => message.text === 'Sent while the repository is scanned.'));
  assert.equal(state.tasks.find((item) => item.title === 'Clarify the setup guide')?.status, 'proposed');
  assert.ok(state.runtime.lastCycleAt);
});

test('S1: connect_repo scans the repository and checks providers before taking the lock', async (t) => {
  const { engine, adapters } = await fixture(t);
  const other = await otherRepo(t);
  const scan = gate(), check = gate(); let scanning = false, checking = false;
  const providers = adapters.checkProviders;
  adapters.inspectRepository = async (path) => { scanning = true; await scan.wait; return { repoPath: path, summary: 'Slow scan.', findings: [finding('docs', 'Clarify the setup guide')] }; };
  adapters.checkProviders = async () => { checking = true; await check.wait; return providers(); };
  const connecting = engine.dispatch({ type: 'connect_repo', path: other });
  let duringScan: boolean, duringCheck: boolean;
  try {
    await waitFor(() => scanning);
    duringScan = await settles(engine.dispatch({ type: 'send_message', text: 'Sent during the scan.' }));
    scan.open(); await waitFor(() => checking);
    duringCheck = await settles(engine.dispatch({ type: 'send_message', text: 'Sent during the provider check.' }));
  } finally { scan.open(); check.open(); }
  const response = await connecting;
  assert.equal(duringScan, true, 'an action completes while connect_repo scans the repository');
  assert.equal(duringCheck, true, 'an action completes while connect_repo checks providers');
  assert.equal(response.state.company.repoPath, other);
  assert.ok(response.state.tasks.some((item) => item.title === 'Clarify the setup guide'));
  assert.ok(response.state.providers.length > 0);
});

test('S1: an inspection overtaken by a repository switch is refused and adds nothing to the new repository', async (t) => {
  const { engine, adapters, repo } = await fixture(t);
  const other = await otherRepo(t);
  const scan = gate(); let scanning = false;
  adapters.inspectRepository = async (path) => {
    if (path === repo) { scanning = true; await scan.wait; return { repoPath: path, summary: 'Old repository.', findings: [finding('old', 'Old repository proposal')] }; }
    return { repoPath: path, summary: 'New repository.', findings: [finding('new', 'New repository proposal')] };
  };
  const inspecting = engine.dispatch({ type: 'inspect_repo' });
  inspecting.catch(() => {});
  await waitFor(() => scanning);
  let switched: boolean;
  try { switched = await settles(engine.dispatch({ type: 'connect_repo', path: other })); } finally { scan.open(); }
  await assert.rejects(inspecting, (error: Error & { status?: number }) => error.status === 409 && /repository changed/.test(error.message));
  assert.equal(switched, true, 'connect_repo completes while the old repository is still being scanned');
  const state = engine.getState();
  assert.equal(state.company.repoPath, other);
  assert.ok(state.tasks.some((item) => item.title === 'New repository proposal'));
  assert.equal(state.tasks.some((item) => item.title === 'Old repository proposal'), false, 'findings of the old repository are discarded');
});

test('S1: connect_repo re-checks the running-job guard after its scan', async (t) => {
  const run = gate();
  const { engine, adapters, calls, repo } = await fixture(t, { tasks: [task('job')], run: async () => { await run.wait; return { exitCode: 0, stdout: 'Draft', stderr: '' }; } });
  t.after(() => run.open());
  const other = await otherRepo(t);
  const scan = gate(); let scanning = false;
  adapters.inspectRepository = async (path) => { if (path === other) { scanning = true; await scan.wait; } return { repoPath: path, summary: 'Scan.', findings: [] }; };
  const connecting = engine.dispatch({ type: 'connect_repo', path: other });
  connecting.catch(() => {});
  await waitFor(() => scanning);
  let started: boolean;
  try { started = await settles(engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }).then(() => engine.dispatch({ type: 'task_action', taskId: 'job', action: 'start' }))); if (started) await waitFor(() => calls.length === 1); } finally { scan.open(); }
  assert.equal(started, true, 'a job can start while connect_repo scans');
  await assert.rejects(connecting, (error: Error & { status?: number }) => error.status === 409 && /running provider job/.test(error.message));
  assert.equal(engine.getState().company.repoPath, repo);
  assert.equal(statusOf(engine, 'job'), 'running');
  run.open(); await waitFor(() => statusOf(engine, 'job') === 'review');
});

test('S1: a scheduled inspection scans outside the lock, does not overlap itself, and is discarded after a repository switch', async (t) => {
  let clock = Date.parse(now);
  const { engine, adapters, repo } = await fixture(t, { now: () => new Date(clock) });
  const other = await otherRepo(t);
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  const scan = gate(); let scans = 0;
  adapters.inspectRepository = async (path) => {
    if (path === repo) { scans++; await scan.wait; return { repoPath: path, summary: 'Old repository.', findings: [finding('old', 'Old repository proposal')] }; }
    return { repoPath: path, summary: 'New repository.', findings: [] };
  };
  clock = Date.parse(engine.getState().runtime.nextCycleAt!) + 1;
  const cycle = engine.tick(); await waitFor(() => scans === 1);
  let sent: boolean, ticked = false, switched: boolean;
  try {
    sent = await settles(engine.dispatch({ type: 'send_message', text: 'Sent during a scheduled scan.' }));
    if (sent) ticked = await settles(engine.tick());
    switched = await settles(engine.dispatch({ type: 'connect_repo', path: other }));
  } finally { scan.open(); }
  await cycle;
  assert.equal(sent, true, 'an action completes during a scheduled scan');
  assert.equal(ticked, true); assert.equal(scans, 1, 'a later tick does not start a second scan while one is in progress');
  assert.equal(switched, true, 'connect_repo completes during a scheduled scan');
  const state = engine.getState();
  assert.equal(state.company.repoPath, other);
  assert.equal(state.tasks.some((item) => item.title === 'Old repository proposal'), false);
  assert.equal(state.runtime.error, null, 'the overtaken scheduled scan records no error');
  assert.equal(engine.getHistory().entries.some((entry) => entry.kind === 'inspection_error'), false);
});

test('S1: concurrent connect_repo requests are applied in request order, whichever scan finishes first', async (t) => {
  const { engine, adapters } = await fixture(t);
  const first = await otherRepo(t), second = await otherRepo(t);
  const scan = gate(); let scanning = false;
  adapters.inspectRepository = async (path) => {
    if (path === first && !scanning) { scanning = true; await scan.wait; return { repoPath: path, summary: 'First.', findings: [finding('first', 'First repository proposal')] }; }
    return { repoPath: path, summary: 'Second.', findings: [finding('second', 'Second repository proposal')] };
  };
  const connectingFirst = engine.dispatch({ type: 'connect_repo', path: first });
  connectingFirst.catch(() => {});
  await waitFor(() => scanning);
  try { await engine.dispatch({ type: 'connect_repo', path: second }); } finally { scan.open(); }
  await assert.rejects(connectingFirst, (error: Error & { status?: number }) => error.status === 409 && /later repository connection/.test(error.message));
  const state = engine.getState();
  assert.equal(state.company.repoPath, second, 'the connection requested last wins');
  assert.equal(state.tasks.find((item) => item.title === 'Second repository proposal')?.status, 'proposed', 'the earlier request does not pause the later repository’s findings');
  assert.equal(state.tasks.some((item) => item.title === 'First repository proposal'), false);
  await engine.dispatch({ type: 'connect_repo', path: first });
  assert.equal(engine.getState().company.repoPath, first, 'a new request is applied afterwards');
});

test('S1: an inspection overtaken by switching away and back, or by a reconnect, is refused and a scheduled one is discarded', async (t) => {
  let clock = Date.parse(now);
  const { engine, adapters, repo } = await fixture(t, { now: () => new Date(clock) });
  const other = await otherRepo(t);
  let hold: ReturnType<typeof gate> | null = null, held = 0;
  adapters.inspectRepository = async (path) => {
    const current = hold; hold = null;
    if (current) { held++; await current.wait; return { repoPath: path, summary: 'Stale scan.', findings: [finding('stale', 'Stale proposal')] }; }
    return { repoPath: path, summary: 'Fresh scan.', findings: [] };
  };
  const manual = gate(); hold = manual;
  const inspecting = engine.dispatch({ type: 'inspect_repo' });
  inspecting.catch(() => {});
  await waitFor(() => held === 1);
  try { await engine.dispatch({ type: 'connect_repo', path: other }); await engine.dispatch({ type: 'connect_repo', path: repo }); } finally { manual.open(); }
  await assert.rejects(inspecting, (error: Error & { status?: number }) => error.status === 409 && /repository changed/.test(error.message));
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  clock = Date.parse(engine.getState().runtime.nextCycleAt!) + 1;
  const scheduled = gate(); hold = scheduled;
  const cycle = engine.tick(); await waitFor(() => held === 2);
  try { await engine.dispatch({ type: 'connect_repo', path: repo }); } finally { scheduled.open(); }
  await cycle;
  const state = engine.getState();
  assert.equal(state.company.repoPath, repo);
  assert.equal(state.tasks.some((item) => item.title === 'Stale proposal'), false, 'a scan older than the latest connect adds nothing');
  assert.equal(state.runtime.error, null, 'the overtaken scheduled scan records no error');
  assert.equal(engine.getHistory().entries.some((entry) => entry.kind === 'inspection_error'), false);
});

test('S2: a repository finding that needs direction returns to proposed after the answer and needs an explicit start', async (t) => {
  const { engine, store, adapters, calls } = await fixture(t, { findings: [finding('docs', 'Clarify the setup guide', { requiresDirection: true })] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'inspect_repo' });
  const created = engine.getState().tasks.find((item) => item.title === 'Clarify the setup guide')!; assert.equal(created.status, 'waiting');
  await engine.close();
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    await restarted.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(restarted.getState(), created.id)!.id, answer: 'Lead with the quick start.' });
    await restarted.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(statusOf(restarted, created.id), 'proposed', 'answering the direction does not queue the finding');
    assert.equal(calls.length, 0, 'no provider job starts without an explicit Start');
    await restarted.dispatch({ type: 'task_action', taskId: created.id, action: 'start' });
    await waitFor(() => statusOf(restarted, created.id) === 'review');
    assert.deepEqual(calls.map((call) => call.task.id), [created.id]);
  } finally { await restarted.close(); }
});

test('S2: a direction finding paused by a mission change also returns to proposed once released', async (t) => {
  const { engine, calls } = await fixture(t, { findings: [finding('docs', 'Clarify the setup guide', { requiresDirection: true })] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'inspect_repo' });
  const created = engine.getState().tasks.find((item) => item.title === 'Clarify the setup guide')!;
  await engine.dispatch({ type: 'set_mission', mission: 'Focus on documentation maintainers.' });
  assert.equal(statusOf(engine, created.id), 'paused');
  for (const decision of engine.getState().decisions.filter((item) => item.status === 'open')) await engine.dispatch({ type: 'resolve_decision', decisionId: decision.id, optionId: 'continue' });
  await engine.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(statusOf(engine, created.id), 'proposed'); assert.equal(calls.length, 0);
});

test('S2: findings saved by older versions that never ran a job also need an explicit start after the answer', async (t) => {
  const { engine, store, adapters, repo, calls } = await fixture(t);
  await engine.close();
  const saved = await store.load();
  const decision = (id: string, taskId: string): Decision => ({ id, title: `Direction needed: ${taskId}`, context: 'Saved by an older version.', departmentId: 'product', options: [{ id: 'continue', label: 'Continue with my direction', description: 'Shared with subsequent jobs.' }], recommendationId: null, taskIds: [taskId], status: 'open', answer: null, source: 'repo', createdAt: now, answeredAt: null });
  // Older versions did not record findings in unstartedTaskIds. 'asked' already ran: its provider asked for direction. A QA handoff is not a finding.
  saved.live.tasks = [
    task('waiting', { source: 'repo', status: 'waiting', requiresDirection: true }),
    task('paused', { source: 'repo', status: 'paused', requiresDirection: true }),
    task('asked', { source: 'repo', status: 'waiting', requiresDirection: true, evidence: [{ id: 'result', label: 'claude job result', detail: 'Exit code: 0.', kind: 'command', source: 'agent', recordedAt: now }] }),
    task('parent', { source: 'repo', status: 'review', departmentId: 'engineering', agentId: 'agent-engineer', workspacePath: join(repo, 'retained') }),
    task('qa', { source: 'repo', status: 'waiting', departmentId: 'engineering', agentId: 'agent-engineer', dependsOn: ['parent'], handoff: 'delivery' }),
  ];
  saved.findingTaskIds = { [`${repo}\0product:define-first-outcome`]: 'waiting', [`${repo}\0engineering:confirm-project-stack`]: 'paused', [`${repo}\0marketing:draft-project-preview`]: 'asked', [`${repo}\0qa:parent`]: 'qa' };
  saved.pausedFrom = { paused: 'waiting' };
  saved.live.decisions = [decision('d-waiting', 'waiting'), decision('d-paused', 'paused'), decision('d-asked', 'asked')];
  saved.live.config.allowProviderRuns = true; delete saved.unstartedTaskIds;
  await store.save(saved);
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    for (const id of ['d-waiting', 'd-paused', 'd-asked']) await restarted.dispatch({ type: 'resolve_decision', decisionId: id, answer: 'Lead with the quick start.' });
    await waitFor(() => statusOf(restarted, 'asked') === 'review' && statusOf(restarted, 'qa') === 'review');
    await restarted.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(statusOf(restarted, 'waiting'), 'proposed'); assert.equal(statusOf(restarted, 'paused'), 'proposed');
    assert.deepEqual(calls.map((call) => call.task.id).sort(), ['asked', 'qa'], 'only the finding that already ran a job, and the QA handoff, continue on their own');
  } finally { await restarted.close(); }
});

test('S2: paused findings saved by the original version with pausedFrom paused or none also need an explicit start after an answer or resume', async (t) => {
  const { engine, store, adapters, repo, calls } = await fixture(t);
  await engine.close();
  const saved = await store.load();
  // The original connect_repo overwrote pausedFrom of tasks that were already paused, so switching repositories away and back saved 'paused' there;
  // resuming or answering such a task then deleted the entry and left it paused. 'ran' already ran a provider job. None is in unstartedTaskIds.
  const agentResult = { id: 'result', label: 'claude job result', detail: 'Exit code: 0.', kind: 'command' as const, source: 'agent' as const, recordedAt: now };
  saved.live.tasks = [
    task('direction', { source: 'repo', status: 'paused', departmentId: 'product', agentId: 'agent-product', requiresDirection: true }),
    task('plain', { source: 'repo', status: 'paused' }),
    task('unrecorded', { source: 'repo', status: 'paused' }),
    task('ran', { source: 'repo', status: 'paused', evidence: [agentResult] }),
  ];
  saved.findingTaskIds = { [`${repo}\0product:define-first-outcome`]: 'direction', [`${repo}\0support:document-quickstart`]: 'plain', [`${repo}\0marketing:draft-project-preview`]: 'unrecorded', [`${repo}\0engineering:locate-verification`]: 'ran' };
  saved.pausedFrom = { direction: 'paused', plain: 'paused', ran: 'paused' };
  saved.live.decisions = [{ id: 'd-direction', title: 'Direction needed: Define the first outcome', context: 'Saved by the original version.', departmentId: 'product', options: [{ id: 'continue', label: 'Continue with my direction', description: 'Shared with subsequent jobs.' }], recommendationId: null, taskIds: ['direction'], status: 'open', answer: null, source: 'repo', createdAt: now, answeredAt: null }];
  saved.live.config.allowProviderRuns = true; delete saved.unstartedTaskIds;
  await store.save(saved);
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    const opened = await store.load();
    assert.deepEqual(opened.unstartedTaskIds?.sort(), ['direction', 'plain', 'unrecorded']);
    assert.deepEqual(opened.pausedFrom, { direction: 'proposed', plain: 'proposed', unrecorded: 'proposed', ran: 'paused' });
    await restarted.dispatch({ type: 'resolve_decision', decisionId: 'd-direction', answer: 'Lead with the quick start.' });
    for (const id of ['plain', 'unrecorded', 'ran']) await restarted.dispatch({ type: 'task_action', taskId: id, action: 'resume' });
    await waitFor(() => statusOf(restarted, 'ran') === 'review');
    await restarted.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
    for (const id of ['direction', 'plain', 'unrecorded']) assert.equal(statusOf(restarted, id), 'proposed', `${id} waits for an explicit Start`);
    assert.deepEqual(calls.map((call) => call.task.id), ['ran'], 'only the finding that already ran a job continues on its own');
    await restarted.dispatch({ type: 'task_action', taskId: 'plain', action: 'start' });
    await waitFor(() => statusOf(restarted, 'plain') === 'review');
    assert.deepEqual(calls.map((call) => call.task.id), ['ran', 'plain']);
  } finally { await restarted.close(); }
});

test('S3: a founder task created while a repository is connected is paused on a switch and cannot be resumed on the other repository', async (t) => {
  const { engine, repo } = await fixture(t);
  const other = await otherRepo(t);
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'create_task', title: 'Draft the launch post', description: 'For this repository.', departmentId: 'marketing' });
  const created = engine.getState().tasks.at(-1)!; assert.equal(created.source, 'founder');
  await engine.dispatch({ type: 'connect_repo', path: other });
  assert.equal(statusOf(engine, created.id), 'paused', 'a repository switch pauses the founder task like repo tasks');
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: created.id, action: 'resume' }), /Reconnect this task’s repository before resuming it/);
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'task_action', taskId: created.id, action: 'resume' });
  assert.equal(statusOf(engine, created.id), 'proposed');
});

test('S3: a founder task from another repository cannot be started, run there or used as a dependency there', async (t) => {
  const { engine, repo, calls } = await fixture(t, { run: async () => ({ exitCode: 2, stdout: 'Partial draft', stderr: 'Failed check' }) });
  const other = await otherRepo(t);
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'create_task', title: 'Draft the launch post', description: 'For this repository.', departmentId: 'marketing' });
  const created = engine.getState().tasks.at(-1)!;
  const emitted: WorkspaceState[] = []; engine.subscribe((state) => emitted.push(state));
  await engine.dispatch({ type: 'task_action', taskId: created.id, action: 'start' });
  // Like a client, act on the emitted result; the job slot is released right after it is emitted.
  await waitFor(() => emitted.some((state) => state.tasks.find((item) => item.id === created.id)?.status === 'failed')); await new Promise<void>((resolve) => setImmediate(resolve));
  await engine.dispatch({ type: 'connect_repo', path: other });
  assert.equal(statusOf(engine, created.id), 'failed');
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: created.id, action: 'start' }), /Reconnect this task’s repository before starting it/);
  await assert.rejects(engine.dispatch({ type: 'create_task', title: 'Follow-up', description: 'Builds on the post.', departmentId: 'marketing', dependsOn: [created.id] }), /this workspace and repository/);
  await engine.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((call) => call.repoPath), [repo], 'no job runs against the other repository');
  await engine.dispatch({ type: 'connect_repo', path: repo });
  await engine.dispatch({ type: 'create_task', title: 'Follow-up', description: 'Builds on the post.', departmentId: 'marketing', dependsOn: [created.id] });
});

test('S3: founder tasks created with no repository connected, and saved by older versions, keep matching any repository', async (t) => {
  const { engine, store, adapters, repo } = await fixture(t, { tasks: [task('legacy')] });
  await engine.close();
  const saved = await store.load(); saved.live.company.repoPath = null; await store.save(saved);
  const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  try {
    await restarted.dispatch({ type: 'create_task', title: 'Draft the launch post', description: 'Before any repository.', departmentId: 'marketing' });
    const created = restarted.getState().tasks.at(-1)!;
    await restarted.dispatch({ type: 'connect_repo', path: repo });
    const other = await otherRepo(t);
    await restarted.dispatch({ type: 'connect_repo', path: other });
    assert.equal(statusOf(restarted, created.id), 'proposed'); assert.equal(statusOf(restarted, 'legacy'), 'proposed');
    await restarted.dispatch({ type: 'create_task', title: 'Follow-up', description: 'Builds on both.', departmentId: 'marketing', dependsOn: [created.id, 'legacy'] });
    await restarted.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
    await restarted.dispatch({ type: 'task_action', taskId: created.id, action: 'start' });
    await waitFor(() => statusOf(restarted, created.id) === 'review');
  } finally { await restarted.close(); }
});
