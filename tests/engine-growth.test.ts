import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Message } from '../src/lib/types.ts';
import { ARTIFACT_RETAINED_CHARS, MESSAGES_RETAINED_LIMIT, WorkspaceEngine } from '../server/engine.ts';
import type { PersistedWorkspace } from '../server/store.ts';
import { FENCE_LINE, fenceToReopen } from '../src/lib/code-fences.ts';
import { fixture, now, task, waitFor } from './helpers/engine-fixture.ts';

const jobSeparator = '\n\n--- Native job output ---\n\n';
const clippedMarker = /^\[Earlier output clipped: (\d+) earlier characters[^\n]*\]\n\n/;
// Splits a clipped artifact into the number of characters its marker reports and the retained text after the marker.
function clipped(artifact: string): { count: number; body: string } {
  const marker = clippedMarker.exec(artifact); assert.ok(marker, 'a clipped artifact starts with a visible marker');
  return { count: Number(marker[1]), body: artifact.slice(marker[0].length) };
}
// How renderDocument shows each line of a document, by the fence rule it uses: a fence line, or a line rendered as code or as prose.
function renderStates(document: string): string[] {
  let code = false;
  return document.split('\n').map((line) => FENCE_LINE.test(line) ? ((code = !code), 'fence') : code ? 'code' : 'prose');
}
// The clipped document, which ends with full.slice(cut), renders every retained line after the cut line (and the cut line itself when the cut is
// at its start) as the whole document does, and ends in the same code or prose state.
function assertRendersAsBefore(clippedDocument: string, full: string, cut: number, where: string): void {
  const retained = full.slice(cut), compared = retained.split('\n').length - (cut === 0 || full[cut - 1] === '\n' ? 0 : 1);
  assert.ok(clippedDocument.endsWith(retained), `${where}: the retained text is the most recent output`);
  const clippedStates = renderStates(clippedDocument), fullStates = renderStates(full);
  assert.deepEqual(clippedStates.slice(clippedStates.length - compared), fullStates.slice(fullStates.length - compared), `${where}: retained lines keep their code or prose styling`);
  const fences = (states: string[]) => states.filter((state) => state === 'fence').length % 2;
  assert.equal(fences(clippedStates), fences(fullStates), `${where}: the clipped document is balanced exactly when the whole output is`);
}
const message = (id: string): Message =>({ id, author: 'Founder', role: 'founder', text: `Saved message ${id}`, taskId: null, source: 'live', createdAt: now });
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

test('a clip inside a fenced code block reopens the block after the marker, and repeated clips keep the count and the fences right', async (t) => {
  // Each job adds at most 250 000 characters, so the block sits where the first two cuts fall inside it and the third falls after it.
  const existing = `${'Earlier prose.\n'.repeat(10_000)}\`\`\`ts\n${'const value = 1;\n'.repeat(12_000)}\`\`\`\n\n${'Prose after the block.\n'.repeat(26_000)}`;
  const outputs = ['More prose.\n'.repeat(20_000), 'Later prose.\n'.repeat(5_000), `${'Final prose.\n'.repeat(18_000)}\`\`\`sh\nnpm test\n\`\`\`\nDone.`];
  let runs = 0;
  const fx = await fixture(t, { tasks: [task('fenced', { status: 'queued', artifact: existing })], run: async () => ({ exitCode: 1, stdout: outputs[runs++], stderr: '', workspacePath: '/retained/fenced' }) });
  let full = existing;
  const plainMarker = /^\[Earlier output clipped: \d+ earlier characters were removed to keep this record bounded; the most recent output follows\. Retained worktrees and evidence are not affected\.\]\n\n/;
  for (const [index, output] of outputs.entries()) {
    if (index === 0) await fx.engine.dispatch({ type: 'set_config', config: { allowProviderRuns: true } });
    else await fx.engine.dispatch({ type: 'task_action', taskId: 'fenced', action: 'start' });
    await waitFor(() => runs === index + 1 && fx.engine.getState().tasks[0].status === 'failed');
    full = `${full}${jobSeparator}${output}`;
    const artifact = fx.engine.getState().tasks[0].artifact, cut = full.length - ARTIFACT_RETAINED_CHARS, { count, body } = clipped(artifact);
    assert.equal(artifact.match(/Earlier output clipped/g)?.length, 1, `job ${index + 1}: one marker`);
    assert.equal(count, cut, `job ${index + 1}: the marker counts only clipped output, not a reopened fence`);
    if (index < 2) {
      assert.doesNotMatch(artifact, plainMarker, `job ${index + 1}: the marker says the block is reopened`);
      assert.equal(body, `\`\`\`ts\n${full.slice(cut)}`, `job ${index + 1}: the cut fell inside the ts block, which is reopened with its own fence`);
    } else {
      assert.match(artifact, plainMarker, 'a cut after the block has closed keeps the plain marker');
      assert.equal(body, full.slice(cut), 'and no reopened fence');
    }
    assertRendersAsBefore(artifact, full, cut, `job ${index + 1}`);
  }
});

test('a saved artifact clipped inside a code block when the workspace opens is left as it is when it opens again', async (t) => {
  const fx = await fixture(t);
  const original = `Intro.\n\`\`\`sh\n${'echo step\n'.repeat(120_000)}\`\`\`\nDone.`, cut = original.length - ARTIFACT_RETAINED_CHARS;
  const first = await reopen(fx, (saved) => { saved.live.tasks = [task('saved', { status: 'done', artifact: original })]; });
  let artifact = '';
  try { artifact = first.getState().tasks[0].artifact; } finally { await first.close(); }
  const { count, body } = clipped(artifact);
  assert.equal(count, cut); assert.equal(body, `\`\`\`sh\n${original.slice(cut)}`);
  assertRendersAsBefore(artifact, original, cut, 'first open');
  // Opening bounds every artifact again; the reopened fence is not output, so it does not push the clipped artifact over the cap.
  const second = await WorkspaceEngine.open(fx.store, fx.adapters, { scheduler: false });
  try { assert.equal(second.getState().tasks[0].artifact, artifact); assert.equal((await fx.store.load()).live.tasks[0].artifact, artifact); } finally { await second.close(); }
});

test('the reopened fence balances the retained text at every cut, by the fence rule renderDocument uses', () => {
  const document = ['Intro with ``` inline.', '```ts', 'const a = 1;', '', '  ````python extra', 'between fences', '```', 'Prose `code` here.', '    ```', 'indented code', '```', '- item', 'tail ```', 'open at the end'].join('\n');
  for (let cut = 0; cut <= document.length; cut++) {
    const fence = fenceToReopen(document, cut);
    if (fence !== null) { assert.ok(FENCE_LINE.test(fence), `cut ${cut}: the reopened fence is a fence`); assert.doesNotMatch(fence, /\n/); }
    assertRendersAsBefore(`${fence === null ? '' : `${fence}\n`}${document.slice(cut)}`, document, cut, `cut ${cut}`);
  }
  assert.equal(fenceToReopen('No fences here.\nNone at all.', 5), null, 'output without fences needs no fence');
  assert.equal(fenceToReopen('```ts\nconst a = 1;\n```\nprose', 25), null, 'a closed block needs no fence');
  assert.equal(fenceToReopen('  ````python title="x"\ncode', 25), '````python', 'the block is reopened with its own backticks and language');
  assert.equal(fenceToReopen('```ts\ncode\n```\nprose', 11), '```ts', 'a cut just before the closing fence reopens the block it closes');
  assert.equal(fenceToReopen('prose\n```ts\ncode', 6), null, 'a cut just before an opening fence leaves the opening to the retained text');
  assert.equal(fenceToReopen('prose\n```ts\ncode', 7), '```ts', 'a cut inside the opening fence still reopens the block');
  assert.equal(fenceToReopen('Use ``` to open a block.\nprose', 4), '```', 'a retained line that only now reads as a fence is closed again at once');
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
