import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../src/lib/types.ts';
import { WorkspaceEngine, validateAction, validateTemplate } from '../server/engine.ts';
import { inspectRepository } from '../server/inspector.ts';
import { runCommand } from '../server/providers.ts';
import type { EngineAdapters } from '../server/engine.ts';
import { appendCheckpoint, createCheckpoint, HISTORY_BYTE_LIMIT, HISTORY_RETAINED_LIMIT, freshWorkspace } from '../server/store.ts';
import type { HistoryEntry, WorkspaceState } from '../src/lib/types.ts';
import { LIMITS } from '../src/lib/limits.ts';
import { PROVIDER_IDS, providerLabels } from '../src/lib/provider-labels.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

test('demo is a clearly sourced ten-role replay and never invokes a native provider', async (t) => {
  const { engine, calls } = await fixture(t);
  await engine.dispatch({ type: 'reset_demo' }); const state = engine.getState();
  assert.equal(state.agents.length, 10); assert.equal(state.agents.filter((agent) => agent.provider === 'claude').length, 5);
  assert.equal(state.agents.filter((agent) => agent.provider === 'codex').length, 5); assert.equal(state.departments.length, 7);
  assert.ok(state.agents.filter((agent) => agent.departmentId === 'marketing').length >= 3);
  await engine.dispatch({ type: 'run_demo_cycle' });
  assert.ok(engine.getState().tasks.every((item) => item.source === 'sample' && item.evidence.every((evidence) => evidence.source === 'sample')));
  assert.equal(calls.length, 0);
  await assert.rejects(engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }), /sample replay/);
});

test('a shared sample decision releases its channel task while QA dependencies remain blocked', async (t) => {
  const { engine } = await fixture(t); await engine.dispatch({ type: 'reset_demo' });
  await engine.dispatch({ type: 'resolve_decision', decisionId: 'demo-launch-channel', optionId: 'community' });
  const state = engine.getState(); assert.equal(state.tasks.find((item) => item.id === 'demo-channel')?.status, 'queued');
  assert.equal(state.tasks.find((item) => item.id === 'demo-email')?.requiresDirection, false);
  assert.equal(state.tasks.find((item) => item.id === 'demo-email')?.status, 'waiting');
  await engine.dispatch({ type: 'task_action', taskId: 'demo-engineering', action: 'pause' });
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: 'demo-engineering', action: 'accept' }), /awaiting review/);
  assert.ok(state.messages.some((message) => message.role === 'founder' && message.text.includes('Developer communities')));
});

test('mission revisions pause mission work and preserve independent audits until founder direction', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('campaign'), task('audit', { runType: 'audit', status: 'queued', departmentId: 'operations' })] });
  await engine.dispatch({ type: 'set_mission', mission: 'Focus on documentation maintainers.' }); const state = engine.getState();
  assert.equal(state.company.missionRevision, 2); assert.equal(state.tasks[0].status, 'paused'); assert.equal(state.tasks[1].status, 'queued');
  assert.equal(state.decisions.length, 1); assert.deepEqual(state.decisions[0].taskIds, ['campaign']);
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: 'campaign', action: 'resume' }), /direction/);
  await engine.dispatch({ type: 'resolve_decision', decisionId: state.decisions[0].id, optionId: 'continue', answer: 'Explain the current docs workflow first.' });
  assert.equal(engine.getState().tasks[0].status, 'proposed'); assert.equal(engine.getState().tasks[0].missionRevision, 2);
});

test('demo reset and editing preserve separate live company, tasks and decisions', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('live-plan')] });
  await engine.dispatch({ type: 'set_mission', mission: 'A deliberate live mission.' }); const live = engine.getState();
  await engine.dispatch({ type: 'reset_demo' }); await engine.dispatch({ type: 'rename_company', name: 'Sample sandbox' });
  await engine.dispatch({ type: 'set_mode', mode: 'live' }); const restored = engine.getState();
  assert.deepEqual(restored.company, live.company); assert.deepEqual(restored.tasks, live.tasks); assert.deepEqual(restored.decisions, live.decisions);
});

test('inspection direction is enforced and dismissed findings remain deduplicated after restart', async (t) => {
  const { engine, store, adapters, repo } = await fixture(t, { findings: [{ key: 'product-scope', title: 'Define intended users', description: 'The README provides no product direction.', departmentId: 'product', priority: 'high', requiresDirection: true, evidence: [{ label: 'README missing', detail: 'Observed file absence.', kind: 'file' }] }, { key: 'quickstart', title: 'Write quickstart', description: 'Setup docs are missing.', departmentId: 'support', priority: 'medium', evidence: [] }] });
  await engine.dispatch({ type: 'connect_repo', path: repo }); const state = engine.getState(); const directionTask = state.tasks.find((item) => item.title === 'Define intended users')!;
  assert.equal(directionTask.requiresDirection, true); assert.ok(state.decisions.some((decision) => decision.taskIds.includes(directionTask.id)));
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: directionTask.id, action: 'start' }), /current status|direction/);
  const dismiss = state.tasks.find((item) => item.title === 'Write quickstart')!; await engine.dispatch({ type: 'task_action', taskId: dismiss.id, action: 'dismiss' });
  await engine.dispatch({ type: 'inspect_repo' }); assert.equal(engine.getState().tasks.length, state.tasks.length);
  await engine.close(); const reopened = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  await reopened.dispatch({ type: 'inspect_repo' }); assert.equal(reopened.getState().tasks.filter((item) => item.title === 'Write quickstart').length, 1);
  assert.equal(reopened.getState().tasks.find((item) => item.id === dismiss.id)?.status, 'dismissed'); await reopened.close();
});

test('template validation rejects credentials and invalid roles; export contains only portable team fields', async (t) => {
  const { engine } = await fixture(t); const template = engine.getTemplate();
  assert.deepEqual(Object.keys(template).sort(), ['agents', 'mission', 'name', 'schemaVersion']);
  assert.ok(template.agents.every((agent) => !('id' in agent))); assert.equal(validateTemplate(template).agents.length, 10);
  assert.throws(() => validateTemplate({ ...template, repoPath: '/private' }), /Unknown/);
  assert.throws(() => validateTemplate({ ...template, agents: [{ ...template.agents[0], provider: 'untrusted' }] }), /provider/);
  assert.throws(() => validateAction({ type: 'set_config', config: { allowProviderRuns: 'true' } }), /boolean/);
  await engine.dispatch({ type: 'import_template', template: { ...template, name: 'Portable company' } });
  assert.equal(engine.getState().company.name, 'Portable company'); assert.equal(engine.getState().config.allowProviderRuns, false);
  await engine.dispatch({ type: 'import_template', template: { ...template, mission: '' } });
  const unconfiguredTemplate = engine.getTemplate();
  assert.equal(validateTemplate(unconfiguredTemplate).mission, '');
  await engine.dispatch({ type: 'import_template', template: unconfiguredTemplate });
  await assert.rejects(engine.dispatch({ type: 'set_mission', mission: '' }), /nonempty/);
});

test('native jobs are opt-in, serialized, and failures preserve output instead of claiming review', async (t) => {
  let active = 0, maximum = 0; let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { engine, calls } = await fixture(t, { tasks: [task('one'), task('two')], run: async (input) => { active++; maximum = Math.max(maximum, active); if (input.task.id === 'one') await gate; active--; return input.task.id === 'one' ? { exitCode: 3, stdout: 'Partial draft preserved', stderr: 'Actual failed command' } : { exitCode: 0, stdout: 'Second draft', stderr: '' }; } });
  await assert.rejects(engine.dispatch({ type: 'task_action', taskId: 'one', action: 'start' }), /Enable native/);
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'task_action', taskId: 'one', action: 'start' }); await waitFor(() => calls.length === 1);
  await engine.dispatch({ type: 'task_action', taskId: 'two', action: 'start' }); assert.equal(calls.length, 1);
  release(); await waitFor(() => engine.getState().tasks.every((item) => ['failed', 'review'].includes(item.status)));
  assert.equal(maximum, 1); assert.equal(engine.getState().tasks[0].status, 'failed'); assert.match(engine.getState().tasks[0].artifact, /Partial draft preserved/);
  assert.equal(engine.getState().tasks[1].status, 'review');
});

test('output-limit errors cannot become successful deliverables even with a zero exit code', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('limited')], run: async () => ({ exitCode: 0, stdout: 'Incomplete output', stderr: '', error: 'Output was truncated.', truncated: true }) });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'limited', action: 'start' });
  await waitFor(() => engine.getState().tasks[0].status === 'failed'); assert.match(engine.getState().tasks[0].artifact, /truncated/);
});

test('queued execution rechecks permission when pause, disable, or demo switch wins the queue', async (t) => {
  const changes = [
    { type: 'set_config', config: { allowProviderRuns: false } },
    { type: 'set_config', config: { paused: true } },
    { type: 'set_mode', mode: 'demo' },
    { type: 'reset_demo' },
  ];
  for (const change of changes) {
    const { engine, calls } = await fixture(t, { tasks: [task('reserved')] });
    await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
    const start = engine.dispatch({ type: 'task_action', taskId: 'reserved', action: 'start' });
    const revoke = engine.dispatch(change);
    await Promise.all([start, revoke]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 0, `No native run after ${JSON.stringify(change)}`);
    const saved = await engine.store.load();
    assert.equal(saved.live.tasks[0].status, 'queued');
  }
});

test('a reserved job cannot run with a role disabled before its preparation', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('reserved-role', { departmentId: 'sales', agentId: 'agent-sales' })] });
  const role = engine.getState().agents.find((agent) => agent.departmentId === 'sales')!;
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await Promise.all([
    engine.dispatch({ type: 'task_action', taskId: 'reserved-role', action: 'start' }),
    engine.dispatch({ type: 'update_agent', agentId: role.id, enabled: false }),
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0); assert.equal(engine.getState().tasks[0].status, 'queued');
});

test('mission interruption retains stale provider evidence without overwriting the paused task', async (t) => {
  let finish!: () => void; const gate = new Promise<void>((resolve) => { finish = resolve; });
  const { engine, calls } = await fixture(t, { tasks: [task('in-flight')], run: async (input) => { await gate; return { exitCode: 0, stdout: 'Retained partial output', stderr: '', interrupted: input.signal.aborted, workspacePath: '/retained/test-worktree' }; } });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'in-flight', action: 'start' }); await waitFor(() => calls.length === 1);
  await engine.dispatch({ type: 'set_mission', mission: 'A materially different direction.' }); assert.equal(calls[0].signal.aborted, true);
  finish(); await waitFor(() => engine.getState().tasks[0].artifact.includes('Retained partial output'));
  assert.equal(engine.getState().tasks[0].status, 'paused'); assert.equal(engine.getState().tasks[0].workspacePath, '/retained/test-worktree'); assert.ok(engine.getState().decisions.some((decision) => decision.status === 'open'));
});

test('native direction requests persist; canonical answers survive chat and resume the same worktree', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('direction')], run: async (_input) => calls.length === 1 ? { exitCode: 0, stdout: 'Needs direction', stderr: '', workspacePath: '/retained/direction', directionRequest: { question: 'Which launch audience should this draft target?' } } : { exitCode: 0, stdout: 'Draft for the chosen audience', stderr: '', workspacePath: '/retained/direction', worktreeChanged: false } });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'direction', action: 'start' });
  await waitFor(() => engine.getState().tasks[0].status === 'waiting'); await engine.dispatch({ type: 'set_config', config: { paused: true } });
  const decision = engine.getState().decisions[0]; await engine.dispatch({ type: 'resolve_decision', decisionId: decision.id, answer: 'Documentation maintainers.' });
  for (let index = 0; index < 25; index++) await engine.dispatch({ type: 'send_message', text: `New context ${index}` });
  await engine.dispatch({ type: 'set_config', config: { paused: false } }); await waitFor(() => calls.length === 2);
  assert.equal(calls[1].upstreamWorkspacePath, '/retained/direction'); assert.ok(calls[1].decisions?.some((item) => item.answer === 'Documentation maintainers.'));
  await waitFor(() => engine.getState().tasks[0].status === 'review');
});

test('engineering delivery creates one QA handoff in its retained worktree before founder acceptance', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('implementation', { departmentId: 'engineering', agentId: 'agent-engineer' })], run: async () => ({ exitCode: 0, stdout: 'Provider output without verification claims', stderr: '', workspacePath: '/retained/implementation', worktreeChanged: false }) });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'implementation', action: 'start' });
  await waitFor(() => calls.length === 2 && engine.getState().tasks.every((item) => item.status === 'review'));
  const qa = engine.getState().tasks.find((item) => item.id !== 'implementation')!;
  assert.equal(qa.handoff, 'delivery'); assert.deepEqual(qa.dependsOn, ['implementation']); assert.equal(calls[1].upstreamWorkspacePath, '/retained/implementation');
  assert.ok(calls[1].messages.some((message) => message.taskId === 'implementation' && message.text.includes('Provider output')));
  assert.equal(engine.getState().tasks.length, 2); assert.equal(engine.getState().tasks[0].status, 'review');
  assert.equal(engine.getHistory().entries.filter((entry) => entry.kind === 'provider_completed').length, 2);
});

test('restart recovers running jobs as interrupted rather than retrying silently', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('lost-job', { status: 'running', artifact: 'Previous partial work', workspacePath: '/retained/old' })] });
  assert.equal(engine.getState().tasks[0].status, 'paused'); assert.equal(engine.getState().runtime.status, 'interrupted');
  assert.match(engine.getState().runtime.error ?? '', /server stopped/); assert.equal(engine.getState().tasks[0].artifact, 'Previous partial work');
});

test('legacy state starts truthful history now; mission decisions produce immutable persisted checkpoints', async (t) => {
  const { engine, store, adapters } = await fixture(t, { tasks: [task('plan')] });
  const baseline = engine.getHistory().entries.find((entry) => entry.kind === 'baseline')!;
  assert.ok(baseline); assert.match(baseline.detail, /No earlier company history/); assert.equal(baseline.source, 'live');
  assert.equal('history' in engine.getState(), false); assert.equal('snapshot' in baseline, false);
  await engine.dispatch({ type: 'set_mission', mission: 'Make onboarding understandable.' });
  const revision = engine.getHistory().entries[0]; assert.equal(revision.kind, 'set_mission'); assert.deepEqual(revision.taskIds, ['plan']); assert.equal(revision.decisionIds.length, 1);
  const frozen = engine.getHistoryCheckpoint(revision.id); assert.equal(frozen.snapshot.tasks[0].status, 'paused'); assert.equal(frozen.missionRevision, 2);
  await engine.dispatch({ type: 'resolve_decision', decisionId: revision.decisionIds[0], optionId: 'continue' });
  assert.equal(engine.getState().tasks[0].status, 'proposed'); assert.equal(engine.getHistoryCheckpoint(revision.id).snapshot.tasks[0].status, 'paused');
  frozen.snapshot.company.mission = 'Caller mutation'; assert.equal(engine.getHistoryCheckpoint(revision.id).snapshot.company.mission, 'Make onboarding understandable.');
  await engine.close(); const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  assert.equal(restarted.getHistoryCheckpoint(revision.id).snapshot.tasks[0].status, 'paused');
  await restarted.dispatch({ type: 'set_mode', mode: 'demo' });
  assert.ok(restarted.getHistory().entries.every((entry) => entry.source === 'sample'));
  assert.throws(() => restarted.getHistoryCheckpoint(revision.id), (error: unknown) => (error as { status: number }).status === 404);
  await restarted.close();
});

test('task authoring validates roles and dependencies and remains proposed after direction with native runs enabled', async (t) => {
  const { engine, calls, store, adapters } = await fixture(t, { tasks: [task('accepted-parent', { status: 'done' })] });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await assert.rejects(engine.dispatch({ type: 'create_task', title: 'Wrong owner', description: 'A scoped proposal.', departmentId: 'marketing', agentId: 'agent-qa' }), /teammate/);
  await assert.rejects(engine.dispatch({ type: 'create_task', title: 'Missing predecessor', description: 'A scoped proposal.', departmentId: 'marketing', dependsOn: ['missing'] }), /dependency/);
  assert.throws(() => validateAction({ type: 'create_task', title: 'Duplicate', description: 'A scoped proposal.', departmentId: 'marketing', dependsOn: ['accepted-parent', 'accepted-parent'] }), /unique/);
  await engine.dispatch({ type: 'create_task', title: 'Draft an onboarding campaign', description: 'Use the accepted brief, then ask the founder about the channel.', departmentId: 'marketing', dependsOn: ['accepted-parent'], requiresDirection: true });
  const created = engine.getState().tasks.at(-1)!; assert.equal(created.source, 'founder'); assert.equal(created.status, 'waiting'); assert.equal(created.stage, 'launch');
  const decision = engine.getState().decisions.find((entry) => entry.taskIds.includes(created.id))!;
  await engine.dispatch({ type: 'resolve_decision', decisionId: decision.id, answer: 'A short community walkthrough.' });
  assert.equal(engine.getState().tasks.at(-1)?.status, 'proposed'); assert.equal(calls.length, 0);
  assert.equal(engine.getHistory().entries.find((entry) => entry.kind === 'create_task')?.taskIds.includes(created.id), true);
  await engine.close(); const restarted = await WorkspaceEngine.open(store, adapters, { scheduler: false });
  await restarted.tick(); assert.equal(calls.length, 0); assert.equal(restarted.getState().tasks.at(-1)?.status, 'proposed'); await restarted.close();
});

test('HTML previews are provided records with size validation, clearing, and immutable historical content', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('preview')] });
  const html = '<!doctype html><button onclick="this.textContent=\'Changed\'">Sample interaction</button>';
  await engine.dispatch({ type: 'set_task_preview', taskId: 'preview', html });
  const checkpoint = engine.getHistory().entries[0];
  assert.equal(engine.getState().tasks[0].preview?.source, 'founder'); assert.equal(engine.getHistoryCheckpoint(checkpoint.id).snapshot.tasks[0].preview?.html, html);
  await assert.rejects(engine.dispatch({ type: 'set_task_preview', taskId: 'preview', html: '€'.repeat(30000) }), /64 KiB/);
  await assert.rejects(engine.dispatch({ type: 'set_task_preview', taskId: 'missing', html }), /Unknown task/);
  await engine.dispatch({ type: 'set_task_preview', taskId: 'preview', html: null }); assert.equal(engine.getState().tasks[0].preview, undefined);
  assert.equal(engine.getHistoryCheckpoint(checkpoint.id).snapshot.tasks[0].preview?.html, html); assert.equal(calls.length, 0);
  await engine.dispatch({ type: 'reset_demo' }); const sample = engine.getState();
  assert.equal(sample.tasks.find((entry) => entry.id === 'demo-engineering')?.preview?.source, 'sample');
  assert.deepEqual(sample.tasks.find((entry) => entry.id === 'demo-design')?.dependsOn, ['demo-positioning']);
  assert.equal(sample.tasks.find((entry) => entry.id === 'demo-qa')?.stage, 'verify');
});

test('history captures real provider start, failure output and recovery rather than fabricated completion', async (t) => {
  const { engine } = await fixture(t, { tasks: [task('job')], run: async () => ({ exitCode: 2, stdout: 'Actual partial draft', stderr: 'Actual failed check' }) });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'job', action: 'start' });
  await waitFor(() => engine.getState().tasks[0].status === 'failed');
  const entries = engine.getHistory().entries; const started = entries.find((entry) => entry.kind === 'provider_started')!; const failed = entries.find((entry) => entry.kind === 'provider_failed')!;
  assert.equal(engine.getHistoryCheckpoint(started.id).snapshot.tasks[0].status, 'running');
  const output = engine.getHistoryCheckpoint(failed.id).snapshot.tasks[0]; assert.equal(output.status, 'failed'); assert.match(output.artifact, /Actual partial draft/);
  assert.equal(entries.some((entry) => entry.kind === 'provider_completed'), false);
  const interrupted = await fixture(t, { tasks: [task('lost', { status: 'running' })] });
  const recovery = interrupted.engine.getHistory().entries.find((entry) => entry.kind === 'recovery')!;
  assert.equal(interrupted.engine.getHistoryCheckpoint(recovery.id).snapshot.tasks[0].status, 'paused');
  const baseline = interrupted.engine.getHistory().entries.find((entry) => entry.kind === 'baseline')!;
  assert.equal(interrupted.engine.getHistoryCheckpoint(baseline.id).snapshot.tasks[0].status, 'running');
});

test('history bounds retain newest snapshots, report dropped entries and clip output without changing current work', async (t) => {
  const { store } = await fixture(t); const data = freshWorkspace();
  const metadata = (id: string): HistoryEntry => ({ id, recordedAt: now, kind: 'test', title: 'Recorded mutation', detail: 'Test checkpoint.', source: 'live', taskIds: [], decisionIds: [], missionRevision: 1, limitations: [] });
  for (let index = 0; index < HISTORY_RETAINED_LIMIT + 5; index++) appendCheckpoint(data, 'live', createCheckpoint(data.live, metadata(`count-${index}`)));
  assert.equal(data.history!.live.checkpoints.length, HISTORY_RETAINED_LIMIT); assert.equal(data.history!.live.droppedCount, 5);
  assert.equal(data.history!.live.checkpoints[0].id, 'count-84');
  data.live.tasks = Array.from({ length: 70 }, (_, index) => task(`large-${index}`, { artifact: 'Large retained output '.repeat(5000) }));
  for (let index = 0; index < 20; index++) appendCheckpoint(data, 'live', createCheckpoint(data.live, metadata(`bytes-${index}`)));
  assert.ok(Buffer.byteLength(JSON.stringify(data.history!.live.checkpoints)) <= HISTORY_BYTE_LIMIT);
  assert.equal(data.history!.live.checkpoints[0].id, 'bytes-19'); assert.ok(data.history!.live.droppedCount > 5);
  const latest = data.history!.live.checkpoints[0]; assert.match(latest.snapshot.tasks[0].artifact, /Historical excerpt clipped/); assert.ok(latest.limitations.some((entry) => entry.includes('excerpts or omissions')));
  assert.equal(data.live.tasks[0].artifact.includes('Historical excerpt clipped'), false);
  await store.save(data); const restored = await store.load(); assert.equal(restored.history!.live.checkpoints[0].id, 'bytes-19'); assert.equal(restored.history!.live.droppedCount, data.history!.live.droppedCount);
});

test('shutdown checkpoints show interruption and retain late partial output without claiming completion', async (t) => {
  const { engine, calls, store } = await fixture(t, { tasks: [task('closing')], run: async (input) => {
    await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }));
    return { exitCode: null, interrupted: true, stdout: 'Partial output retained during shutdown.', stderr: '', workspacePath: '/retained/shutdown' };
  } });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } }); await engine.dispatch({ type: 'task_action', taskId: 'closing', action: 'start' }); await waitFor(() => calls.length === 1);
  await engine.close();
  const history = engine.getHistory().entries; const closed = history.find((entry) => entry.kind === 'shutdown')!;
  assert.equal(engine.getHistoryCheckpoint(closed.id).snapshot.tasks[0].status, 'paused');
  const retained = history.find((entry) => entry.kind === 'provider_interrupted')!;
  assert.match(engine.getHistoryCheckpoint(retained.id).snapshot.tasks[0].artifact, /Partial output retained/);
  assert.equal(history.some((entry) => entry.kind === 'provider_completed'), false);
  assert.equal((await store.load()).live.tasks[0].status, 'paused');
  const length = history.length; await engine.close(); assert.equal(engine.getHistory().entries.length, length);
});

test('a scheduled inspection whose error cannot be saved stays visible in memory instead of rejecting the scheduler', async (t) => {
  let clock = Date.parse(now);
  const { engine, store } = await fixture(t, { now: () => new Date(clock) });
  await engine.dispatch({ type: 'set_config', config: { autoInspect: true } });
  const scheduled = engine.getState().runtime.nextCycleAt; assert.ok(scheduled);
  const emitted: WorkspaceState[] = []; engine.subscribe((state) => emitted.push(state));
  const save = store.save.bind(store); store.save = async () => { throw new Error('No space left on device.'); };
  t.after(() => { store.save = save; });
  clock = Date.parse(scheduled) + 1;
  await engine.tick();
  const state = engine.getState();
  assert.match(state.runtime.error ?? '', /^No space left on device\. The error could not be saved: No space left on device\.$/);
  assert.ok(Date.parse(state.runtime.nextCycleAt!) > clock, 'the next cycle is backed off instead of retrying every second');
  assert.equal(emitted.at(-1)?.runtime.error, state.runtime.error);
  store.save = save; await engine.tick();
  assert.equal(engine.getState().runtime.nextCycleAt, state.runtime.nextCycleAt, 'no inspection runs again before the backed-off cycle');
  await engine.dispatch({ type: 'send_message', text: 'Disk space is back.' });
  assert.equal((await store.load()).live.runtime.error, 'No space left on device.', 'the saved error does not claim it could not be saved');
  assert.equal(engine.getState().runtime.error, 'No space left on device.');
});

function divergentWorktrees(run?: EngineAdapters['runProviderTask']) {
  return { tasks: [task('first', { status: 'done', workspacePath: '/retained/first' }), task('second', { status: 'done', workspacePath: '/retained/second' }), task('combined', { status: 'queued', dependsOn: ['first', 'second'] })], run: run ?? (async (input) => ({ exitCode: 0, stdout: 'Combined draft', stderr: '', ...(input.upstreamWorkspacePath ? { workspacePath: input.upstreamWorkspacePath } : {}), worktreeChanged: false })) };
}
const openDecisionFor = (state: WorkspaceState, taskId: string) => state.decisions.find((decision) => decision.status === 'open' && decision.taskIds.includes(taskId));

test('a divergent worktree handoff asks which prerequisite worktree to continue in and then runs there', async (t) => {
  const { engine, calls } = await fixture(t, divergentWorktrees());
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[2].status === 'waiting');
  const decision = openDecisionFor(engine.getState(), 'combined'); assert.ok(decision);
  assert.equal(decision.title, 'Choose a coherent worktree handoff');
  assert.deepEqual(decision.options.map((option) => option.id), ['handoff:worktree:first', 'handoff:worktree:second', 'handoff:hold']);
  assert.equal(calls.length, 0);
  await engine.dispatch({ type: 'resolve_decision', decisionId: decision.id, optionId: 'handoff:worktree:second' });
  await waitFor(() => engine.getState().tasks[2].status === 'review');
  assert.equal(calls.length, 1); assert.equal(calls[0].upstreamWorkspacePath, '/retained/second');
  assert.equal(engine.getState().tasks[2].workspacePath, '/retained/second');
  assert.equal(engine.getState().tasks[2].handoffWorkspacePath, '/retained/second');
  assert.equal(openDecisionFor(engine.getState(), 'combined'), undefined, 'answering does not re-open the same handoff decision');
  assert.deepEqual(engine.getState().tasks.slice(0, 2).map((item) => item.status), ['done', 'done']);
});

test('holding a divergent worktree handoff parks the task instead of re-queuing it into the same decision', async (t) => {
  const { engine, calls } = await fixture(t, divergentWorktrees());
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[2].status === 'waiting');
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), 'combined')!.id, optionId: 'handoff:hold' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(engine.getState().tasks[2].status, 'proposed'); assert.equal(openDecisionFor(engine.getState(), 'combined'), undefined); assert.equal(calls.length, 0);
  // Starting again asks again; a free-text answer without a worktree choice also parks the task.
  await engine.dispatch({ type: 'task_action', taskId: 'combined', action: 'start' });
  await waitFor(() => engine.getState().tasks[2].status === 'waiting');
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), 'combined')!.id, answer: 'Merge them by hand first.' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(engine.getState().tasks[2].status, 'proposed'); assert.equal(calls.length, 0);
});

test('server validation uses the shared input limits and provider list', () => {
  const create = (title: string) => validateAction({ type: 'create_task', title, description: 'Scoped.', departmentId: 'marketing' });
  assert.equal((create('x'.repeat(LIMITS.taskTitleChars)) as { title: string }).title.length, LIMITS.taskTitleChars);
  assert.throws(() => create('x'.repeat(LIMITS.taskTitleChars + 1)), /Task title/);
  assert.throws(() => validateAction({ type: 'rename_company', name: 'x'.repeat(LIMITS.companyNameChars + 1) }), /Company name/);
  assert.throws(() => validateAction({ type: 'set_config', config: { cycleSeconds: LIMITS.cycleSecondsMax + 1 } }), /cycleSeconds/);
  assert.throws(() => validateAction({ type: 'set_task_preview', taskId: 'one', html: 'é'.repeat(LIMITS.previewHtmlBytes / 2 + 1) }), /HTML preview/);
  for (const provider of PROVIDER_IDS) {
    assert.ok(providerLabels[provider].name && providerLabels[provider].short && providerLabels[provider].symbol);
    validateAction({ type: 'add_agent', name: 'New role', role: 'Scoped work.', departmentId: 'marketing', provider });
  }
  assert.throws(() => validateAction({ type: 'add_agent', name: 'New role', role: 'Scoped work.', departmentId: 'marketing', provider: 'other' }), /provider/);
});

test('connect_repo connects a repository whose path ends in whitespace, never its sibling without the whitespace', async (t) => {
  const { engine, adapters } = await fixture(t);
  adapters.inspectRepository = inspectRepository;
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'startup-engine-space-'))); t.after(() => rm(parent, { recursive: true, force: true }));
  const commit = async (repo: string, text: string) => {
    await mkdir(repo);
    await writeFile(join(repo, 'README.md'), text);
    for (const args of [['init', '-q'], ['add', 'README.md'], ['-c', 'user.name=Engine Test', '-c', 'user.email=engine@example.test', 'commit', '-qm', 'Fixture']]) assert.equal((await runCommand('git', args, { cwd: repo })).exitCode, 0);
  };
  const spaced = join(parent, 'My Project ');
  await commit(spaced, '# The spaced repository\n');
  assert.equal((validateAction({ type: 'connect_repo', path: spaced }) as { path: string }).path, spaced);
  assert.throws(() => validateAction({ type: 'connect_repo', path: ' \t ' }), /Repository path/);
  await engine.dispatch({ type: 'connect_repo', path: spaced });
  assert.equal(engine.getState().company.repoPath, spaced, 'connected without a sibling');
  await commit(join(parent, 'My Project'), '# Another repository\n');
  await engine.dispatch({ type: 'connect_repo', path: spaced });
  assert.equal(engine.getState().company.repoPath, spaced, 'connected the named repository, not its sibling');
});

test('a chosen handoff worktree survives a re-run after the provider reports its canonical path', async (t) => {
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  // The real adapter returns realpath(upstream), e.g. /private/var/... on macOS, a different string for the same directory.
  const { engine, calls } = await fixture(t, divergentWorktrees(async (input) => {
    const canonical = `/canonical${input.upstreamWorkspacePath}`;
    if (calls.length === 1) { await gate; return { exitCode: 0, stdout: 'Needs a choice', stderr: '', workspacePath: canonical, worktreeChanged: false, directionRequest: { question: 'Keep the existing copy?' } }; }
    return { exitCode: 0, stdout: 'Second pass', stderr: '', workspacePath: canonical, worktreeChanged: false };
  }));
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[2].status === 'waiting');
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), 'combined')!.id, optionId: 'handoff:worktree:second' });
  await waitFor(() => calls.length === 1);
  assert.equal(engine.getState().tasks[2].workspacePath, undefined, 'a task that has not run does not show the prerequisite worktree as its own');
  release();
  await waitFor(() => engine.getState().tasks[2].status === 'waiting' && engine.getState().tasks[2].workspacePath === '/canonical/retained/second');
  const direction = openDecisionFor(engine.getState(), 'combined')!; assert.equal(direction.title, 'The team needs your direction');
  await engine.dispatch({ type: 'resolve_decision', decisionId: direction.id, optionId: 'continue' });
  await waitFor(() => engine.getState().tasks[2].status === 'review');
  assert.equal(calls.length, 2); assert.equal(calls[1].upstreamWorkspacePath, '/retained/second');
  assert.ok(!engine.getState().decisions.some((decision) => decision.title === 'Choose a coherent worktree handoff' && decision.status === 'open'));
});

test('holding the handoff of a founder-paused task keeps it paused, then resumes it to proposed rather than re-queuing it', async (t) => {
  const { engine, calls } = await fixture(t, divergentWorktrees());
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[2].status === 'waiting');
  await engine.dispatch({ type: 'task_action', taskId: 'combined', action: 'pause' });
  await engine.dispatch({ type: 'resolve_decision', decisionId: openDecisionFor(engine.getState(), 'combined')!.id, optionId: 'handoff:hold' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(engine.getState().tasks[2].status, 'paused'); assert.equal(engine.getState().tasks[2].handoffWorkspacePath, undefined); assert.equal(calls.length, 0);
  await engine.dispatch({ type: 'task_action', taskId: 'combined', action: 'resume' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(engine.getState().tasks[2].status, 'proposed'); assert.equal(calls.length, 0);
});

const missingWorktree = { exitCode: null, stdout: '', stderr: '', error: 'The inherited task worktree does not exist. It may have been removed outside this workspace; no provider was started.', upstreamMissing: true };

test('a task whose own recorded worktree does not exist forgets it and runs in a fresh worktree on the next Start', async (t) => {
  // Saved before failed worktree adds stopped being recorded: this path was never created.
  const phantom = '/tmp/startup-team-task-legacy-never-created/workspace';
  const { engine, calls } = await fixture(t, { tasks: [task('legacy', { status: 'failed', workspacePath: phantom })], run: async (input) => input.upstreamWorkspacePath ? missingWorktree : { exitCode: 0, stdout: 'Fresh draft', stderr: '', workspacePath: '/retained/fresh', worktreeChanged: true } });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await engine.dispatch({ type: 'task_action', taskId: 'legacy', action: 'start' });
  await waitFor(() => calls.length === 1 && engine.getState().tasks[0].status === 'failed');
  assert.equal(calls[0].upstreamWorkspacePath, phantom); assert.equal(engine.getState().tasks[0].workspacePath, undefined);
  assert.match(engine.getState().runtime.error ?? '', /this task's own retained worktree, so the record was cleared; start the task again/);
  assert.doesNotMatch(engine.getState().runtime.error ?? '', /prerequisite|native CLI/);
  await engine.dispatch({ type: 'task_action', taskId: 'legacy', action: 'start' });
  await waitFor(() => engine.getState().tasks[0].status === 'review');
  assert.equal(calls.length, 2); assert.equal(calls[1].upstreamWorkspacePath, undefined);
  assert.equal(engine.getState().tasks[0].workspacePath, '/retained/fresh');
});

test('a missing prerequisite worktree is not treated as the downstream task\'s own', async (t) => {
  const { engine, calls } = await fixture(t, { tasks: [task('parent', { status: 'done', workspacePath: '/retained/parent' }), task('child', { status: 'queued', dependsOn: ['parent'] })], run: async () => missingWorktree });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[1].status === 'failed');
  assert.equal(calls[0].upstreamWorkspacePath, '/retained/parent'); assert.equal(engine.getState().tasks[0].workspacePath, '/retained/parent');
  assert.equal(engine.getState().runtime.error, missingWorktree.error);
});
