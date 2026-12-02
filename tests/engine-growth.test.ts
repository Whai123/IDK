import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Message } from '../src/lib/types.ts';
import { ARTIFACT_RETAINED_CHARS, MESSAGES_RETAINED_LIMIT, WorkspaceEngine } from '../server/engine.ts';
import type { PersistedWorkspace } from '../server/store.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

const jobSeparator = '\n\n--- Native job output ---\n\n';
const clippedMarker = /^\[Earlier output clipped: (\d+) earlier characters[^\n]*\]\n\n/;
// Splits a clipped artifact into the number of characters its marker reports and the retained text after the marker.
function clipped(artifact: string): { count: number; body: string } {
  const marker = clippedMarker.exec(artifact); assert.ok(marker, 'a clipped artifact starts with a visible marker');
  return { count: Number(marker[1]), body: artifact.slice(marker[0].length) };
}
const message = (id: string): Message => ({ id, author: 'Founder', role: 'founder', text: `Saved message ${id}`, taskId: null, source: 'live', createdAt: now });
// Closes the fixture's engine, changes its saved workspace (as an older, oversized workspace.json would be) and opens it again.
async function reopen(fx: Awaited<ReturnType<typeof fixture>>, change: (saved: PersistedWorkspace) => void): Promise<WorkspaceEngine> {
  await fx.engine.close(); const saved = await fx.store.load(); change(saved); await fx.store.save(saved);
  return WorkspaceEngine.open(fx.store, fx.adapters, { scheduler: false });
}

test('provider output keeps only the most recent artifact characters behind a marker, including an oversized saved artifact', async (t) => {
  const existing = `${'Early saved output. '.repeat(60_000)}Recent saved tail.`;
  const stdout = 'Final report: the newest provider output.';
  const { engine, store } = await fixture(t, { tasks: [task('long', { status: 'queued', artifact: existing })], run: async () => ({ exitCode: 0, stdout, stderr: '', workspacePath: '/retained/long' }) });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[0].status === 'review');
  const full = `${existing}${jobSeparator}${stdout}`, current = engine.getState().tasks[0];
  const { count, body } = clipped(current.artifact);
  assert.equal(count, full.length - ARTIFACT_RETAINED_CHARS, 'the marker counts the clipped earlier characters');
  assert.equal(body, full.slice(-ARTIFACT_RETAINED_CHARS), 'the most recent output is kept, up to the cap');
  assert.ok(body.endsWith(`Recent saved tail.${jobSeparator}${stdout}`));
  assert.equal(current.workspacePath, '/retained/long', 'the retained worktree is unaffected');
  assert.equal(current.evidence.length, 1, 'job evidence is still recorded');
  await engine.close(); // waits for the job's save
  assert.equal((await store.load()).live.tasks[0].artifact, current.artifact, 'the bounded artifact is what is saved');
});

test('repeated jobs and job errors keep one marker that counts every clipped character', async (t) => {
  const existing = 'B'.repeat(ARTIFACT_RETAINED_CHARS - 10);
  const firstOutput = 'C'.repeat(200_000);
  let runs = 0;
  const { engine } = await fixture(t, { tasks: [task('repeat', { status: 'queued', artifact: existing })], run: async () => { runs++; if (runs === 1) return { exitCode: 1, stdout: firstOutput, stderr: '', workspacePath: '/retained/repeat' }; throw new Error('Provider crashed after output.'); } });
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[0].status === 'failed');
  const afterFirst = `${existing}${jobSeparator}${firstOutput}`;
  const first = clipped(engine.getState().tasks[0].artifact);
  assert.equal(first.count, afterFirst.length - ARTIFACT_RETAINED_CHARS); assert.equal(first.body, afterFirst.slice(-ARTIFACT_RETAINED_CHARS));
  await engine.dispatch({ type: 'task_action', taskId: 'repeat', action: 'start' });
  await waitFor(() => runs === 2 && engine.getState().tasks[0].status === 'failed' && engine.getState().tasks[0].artifact.endsWith('Provider crashed after output.'));
  const afterSecond = `${afterFirst}\n\nJob failed: Provider crashed after output.`, artifact = engine.getState().tasks[0].artifact;
  const second = clipped(artifact);
  assert.equal(artifact.match(/Earlier output clipped/g)?.length, 1, 'an earlier marker is replaced, not kept as output');
  assert.equal(second.count, afterSecond.length - ARTIFACT_RETAINED_CHARS, 'the count includes characters clipped by earlier jobs');
  assert.equal(second.body, afterSecond.slice(-ARTIFACT_RETAINED_CHARS));
});

test('artifact clipping never starts the retained output inside a surrogate pair', async (t) => {
  const existing = `${'a'.repeat(200_000)}${'😀'.repeat(600_000)}`, stdout = 'tail';
  const { engine } = await fixture(t, { tasks: [task('emoji', { status: 'queued', artifact: existing })], run: async () => ({ exitCode: 0, stdout, stderr: '', workspacePath: '/retained/emoji' }) });
  const full = `${existing}${jobSeparator}${stdout}`, cut = full.length - ARTIFACT_RETAINED_CHARS;
  assert.ok(full.charCodeAt(cut) >= 0xdc00 && full.charCodeAt(cut) <= 0xdfff, 'precondition: the cap falls inside a surrogate pair');
  await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
  await waitFor(() => engine.getState().tasks[0].status === 'review');
  const { count, body } = clipped(engine.getState().tasks[0].artifact);
  assert.equal(count, cut + 1); assert.equal(body, full.slice(cut + 1)); assert.ok(body.startsWith('😀'));
});

test('founder messages keep the most recent 500, dropping the oldest of an oversized saved conversation first', async (t) => {
  const fx = await fixture(t);
  const engine = await reopen(fx, (saved) => { saved.live.messages = Array.from({ length: 700 }, (_, index) => message(`old-${index}`)); });
  try {
    await engine.dispatch({ type: 'send_message', text: 'Newest direction.' });
    const messages = engine.getState().messages;
    assert.equal(messages.length, MESSAGES_RETAINED_LIMIT);
    assert.equal(messages[0].id, 'old-201', 'the oldest messages are dropped first');
    assert.equal(messages.at(-1)?.text, 'Newest direction.');
    assert.equal((await fx.store.load()).live.messages.length, MESSAGES_RETAINED_LIMIT, 'the bounded conversation is what is saved');
  } finally { await engine.close(); }
});

test('an oversized saved workspace is bounded when it opens, including accepted artifacts that no job appends to again', async (t) => {
  const done = `${'Accepted early output. '.repeat(130_000)}Accepted tail.`, review = `${'Review early output. '.repeat(150_000)}Review tail.`;
  const fx = await fixture(t);
  const engine = await reopen(fx, (saved) => {
    saved.live.tasks = [task('done', { status: 'done', artifact: done }), task('review', { status: 'review', artifact: review })];
    saved.live.messages = Array.from({ length: 5000 }, (_, index) => message(`old-${index}`));
    saved.demo.messages = Array.from({ length: 600 }, (_, index) => ({ ...message(`demo-${index}`), source: 'sample' as const }));
  });
  try {
    await engine.dispatch({ type: 'rename_company', name: 'Renamed Co' });
    await engine.dispatch({ type: 'task_action', taskId: 'review', action: 'accept' });
    await engine.dispatch({ type: 'set_config', config: { paused: true } });
    const check = (state: { tasks: { id: string; artifact: string }[]; messages: Message[] }, where: string): void => {
      for (const [id, original, tail] of [['done', done, 'Accepted tail.'], ['review', review, 'Review tail.']] as const) {
        const { count, body } = clipped(state.tasks.find((item) => item.id === id)!.artifact);
        assert.equal(count, original.length - ARTIFACT_RETAINED_CHARS, `${where}: the ${id} artifact's marker counts the clipped characters`);
        assert.equal(body, original.slice(-ARTIFACT_RETAINED_CHARS), `${where}: the ${id} artifact keeps its most recent output`); assert.ok(body.endsWith(tail));
      }
      assert.equal(state.messages.length, MESSAGES_RETAINED_LIMIT, `${where}: the conversation is capped`);
      assert.equal(state.messages[0].id, `old-${5000 - MESSAGES_RETAINED_LIMIT}`, `${where}: the oldest messages are dropped`); assert.equal(state.messages.at(-1)!.id, 'old-4999');
    };
    const current = engine.getState();
    assert.equal(current.company.name, 'Renamed Co'); assert.equal(current.tasks.find((item) => item.id === 'review')!.status, 'done');
    check(current, 'current state');
    const saved = await fx.store.load();
    check(saved.live, 'saved workspace');
    assert.equal(saved.demo.messages.length, MESSAGES_RETAINED_LIMIT, 'the sample replay conversation is capped too'); assert.equal(saved.demo.messages[0].id, 'demo-100');
  } finally { await engine.close(); }
});

test('mission-change and shared-direction messages are capped, decisions keep their answers and jobs get the latest context', async (t) => {
  const fx = await fixture(t, { tasks: [task('planned', { status: 'queued' })] });
  const engine = await reopen(fx, (saved) => { saved.live.messages = Array.from({ length: MESSAGES_RETAINED_LIMIT }, (_, index) => message(`old-${index}`)); });
  try {
    await engine.dispatch({ type: 'set_mission', mission: 'Serve one narrower customer segment.' });
    let messages = engine.getState().messages;
    assert.equal(messages.length, MESSAGES_RETAINED_LIMIT); assert.equal(messages[0].id, 'old-1'); assert.match(messages.at(-1)!.text, /Founder updated the mission/);
    const decision = engine.getState().decisions.find((item) => item.status === 'open')!;
    await engine.dispatch({ type: 'resolve_decision', decisionId: decision.id, optionId: 'continue', answer: 'Keep the existing plan.' });
    messages = engine.getState().messages;
    assert.equal(messages.length, MESSAGES_RETAINED_LIMIT); assert.equal(messages[0].id, 'old-2'); assert.match(messages.at(-1)!.text, /^Shared direction — /);
    const resolved = engine.getState().decisions.find((item) => item.id === decision.id)!;
    assert.equal(resolved.status, 'resolved'); assert.match(resolved.answer ?? '', /Keep the existing plan\./);
    await engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
    await waitFor(() => fx.calls.length === 1);
    const input = fx.calls[0];
    assert.equal(input.messages.length, MESSAGES_RETAINED_LIMIT, 'the job receives the bounded conversation');
    assert.match(input.messages.at(-1)!.text, /^Shared direction — /, 'the most recent direction is still the latest context');
    assert.ok(input.decisions?.some((item) => item.id === decision.id && item.answer === resolved.answer), 'the decision is passed to the job separately from the conversation');
    await waitFor(() => engine.getState().tasks[0].status === 'review');
  } finally { await engine.close(); }
});
