import test from 'node:test';
import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ArtifactError } from '../server/artifacts.ts';
import { registeredGitDir, runCommand } from '../server/providers.ts';
import type { CommandRunner } from '../server/providers.ts';
import { createState } from '../server/seed.ts';
import { removeTaskWorktree } from '../server/worktrees.ts';
import { worktreeRemovalBlocker } from '../src/lib/worktrees.ts';
import type { Decision, Task } from '../src/lib/types.ts';

const exists = (path: string) => access(path).then(() => true, () => false);
function status(expected: number) { return (error: unknown) => error instanceof ArtifactError && error.status === expected; }

// A real repository with worktrees created the way runProviderTask creates them: mkdtemp(tmpdir()/startup-team-task-)/workspace.
async function fixture(repoName = 'repo') {
  const directory = await mkdtemp(join(tmpdir(), 'startup-worktrees-test-')), repo = join(directory, repoName);
  await mkdir(repo);
  const git = async (args: string[], cwd = repo) => {
    const result = await runCommand('git', args, { cwd, timeoutMs: 5000 });
    assert.equal(result.exitCode, 0, result.stderr);
    return result;
  };
  await git(['init', '-q']);
  await writeFile(join(repo, 'README.md'), '# Original readme\n'); await writeFile(join(repo, '.gitignore'), 'ignored.log\n');
  await git(['add', '.']);
  await git(['-c', 'user.name=Worktree Fixture', '-c', 'user.email=worktree@example.test', 'commit', '-qm', 'Fixture']);
  const created: string[] = [];
  const taskWorktree = async () => {
    const parent = await mkdtemp(join(tmpdir(), 'startup-team-task-')), workspace = join(parent, 'workspace');
    created.push(parent); await git(['worktree', 'add', '--detach', workspace, 'HEAD']);
    return workspace;
  };
  const listed = async () => (await git(['worktree', 'list', '--porcelain', '-z'])).stdout.split('\0').filter(item => item.startsWith('worktree ')).map(item => item.slice('worktree '.length));
  const calls: { args: string[]; cwd?: string }[] = [];
  const recording: CommandRunner = (command, args, options) => { if (command === 'git') calls.push({ args, cwd: options?.cwd }); return runCommand(command, args, options); };
  return { directory, repo, git, taskWorktree, listed, calls, recording, async close() { for (const parent of created) await rm(parent, { recursive: true, force: true }); await runCommand('git', ['worktree', 'prune'], { cwd: repo }); await rm(directory, { recursive: true, force: true }); } };
}

test('removing a task worktree deletes it, its empty startup-team-task directory and its registration, and nothing else', async () => {
  const app = await fixture();
  try {
    const workspace = await app.taskWorktree(), sibling = await app.taskWorktree(), stale = await app.taskWorktree();
    await writeFile(join(workspace, 'README.md'), '# Unmerged change\n'); await writeFile(join(workspace, 'new.md'), 'Untracked work.\n'); await writeFile(join(workspace, 'ignored.log'), 'Ignored output.\n');
    await writeFile(join(sibling, 'kept.md'), 'Another task’s retained work.\n');
    await rm(dirname(stale), { recursive: true, force: true }); // Removed outside the workspace: only its registration remains.
    const canonical = await realpath(workspace), parent = dirname(canonical);
    const result = await removeTaskWorktree({ repoPath: app.repo, workspacePath: workspace }, app.recording);
    assert.deepEqual(result, { workspacePath: canonical, removedDirectory: parent, pruned: true, missing: false });
    assert.equal(await exists(parent), false, 'the emptied mkdtemp directory is removed');
    assert.equal(await exists(join(sibling, 'kept.md')), true, 'another task worktree is untouched');
    assert.equal(await exists(join(app.repo, 'README.md')), true, 'the connected checkout is untouched');
    assert.deepEqual(await app.listed(), [await realpath(app.repo), await realpath(sibling)], 'the removed and the stale registrations are gone; the sibling stays registered');
    const removal = app.calls.findIndex(call => call.args.includes('remove')), prune = app.calls.findIndex(call => call.args.includes('prune'));
    assert.ok(removal >= 0 && prune > removal, 'git worktree remove runs before git worktree prune');
    assert.deepEqual(app.calls[removal].args.slice(-3), ['remove', '--force', canonical]); assert.equal(app.calls[removal].cwd, await realpath(app.repo));
    assert.deepEqual(app.calls[prune].args.slice(-2), ['worktree', 'prune']); assert.equal(app.calls[prune].cwd, await realpath(app.repo));
  } finally { await app.close(); }
});

test('removal keeps a parent directory that is not an empty startup-team-task directory', async () => {
  const app = await fixture();
  try {
    const outside = join(app.directory, 'task'); await app.git(['worktree', 'add', '--detach', outside, 'HEAD']);
    const outsideResult = await removeTaskWorktree({ repoPath: app.repo, workspacePath: outside });
    assert.equal(outsideResult.removedDirectory, null); assert.equal(await exists(outside), false);
    assert.deepEqual((await readdir(app.directory)).sort(), ['repo'], 'a parent outside the startup-team-task naming is never removed');
    const crowded = await app.taskWorktree(); await writeFile(join(dirname(crowded), 'notes.txt'), 'Not part of the worktree.\n');
    const crowdedResult = await removeTaskWorktree({ repoPath: app.repo, workspacePath: crowded });
    assert.equal(crowdedResult.removedDirectory, null); assert.equal(await exists(crowded), false);
    assert.deepEqual(await readdir(dirname(crowded)), ['notes.txt'], 'a non-empty startup-team-task directory and its other contents are kept');
  } finally { await app.close(); }
});

test('removal validates the worktree like file inspection and never removes the checkout, foreign or forged directories', async () => {
  const app = await fixture();
  try {
    const workspace = await app.taskWorktree();
    const refuse = async (workspacePath: string, expected: number, runner: CommandRunner = app.recording) => { await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath }, runner), status(expected)); };
    await refuse(app.repo, 403);
    const foreign = join(app.directory, 'foreign'); await mkdir(foreign); await app.git(['init', '-q'], foreign);
    await refuse(foreign, 403);
    const forged = join(app.directory, 'forged'); await mkdir(forged); await copyFile(join(workspace, '.git'), join(forged, '.git')); await writeFile(join(forged, 'keep.md'), 'Not a registered worktree.\n');
    await refuse(forged, 403);
    // Paths that exist (or cannot be confirmed missing) but do not resolve to a worktree are still refused; only an ENOENT on the path itself is a missing worktree.
    await symlink(join(app.directory, 'nowhere'), join(app.directory, 'dangling')); await refuse(join(app.directory, 'dangling'), 409);
    await writeFile(join(app.directory, 'file'), 'Not a directory.\n'); await refuse(join(app.directory, 'file', 'workspace'), 409);
    assert.equal(app.calls.some(call => call.args.includes('remove') || call.args.includes('prune')), false, 'nothing is removed or pruned after a failed validation');
    assert.equal(await exists(join(app.repo, 'README.md')), true); assert.equal(await exists(join(forged, 'keep.md')), true); assert.equal(await exists(join(workspace, 'README.md')), true);
    const failingRemove: CommandRunner = (command, args, options) => args.includes('remove') ? Promise.resolve({ exitCode: 128, stdout: '', stderr: 'fatal: fixture failure' }) : runCommand(command, args, options);
    await refuse(workspace, 409, failingRemove);
    await refuse(workspace, 503, async () => { throw new Error('Fixture spawn failure'); });
    assert.equal(await exists(join(workspace, 'README.md')), true, 'a failed removal reports an error and keeps the worktree');
  } finally { await app.close(); }
});

test('removal refuses a recorded path that now leads through a symlink to another registered worktree, and deletes nothing', async () => {
  const app = await fixture(), moved: string[] = [];
  try {
    // The founder's own linked worktrees of the same repository, outside tmpdir(), with uncommitted work.
    const founder = join(app.directory, 'app-feature'), nested = join(app.directory, 'nested', 'workspace');
    await app.git(['worktree', 'add', '-q', '-b', 'feature', founder]); await app.git(['worktree', 'add', '-q', '--detach', nested, 'HEAD']);
    for (const path of [founder, nested]) await writeFile(join(path, 'precious.txt'), 'Uncommitted founder work.\n');
    const swap = async (path: string, target: string) => { await rename(path, `${path}-moved`); moved.push(`${path}-moved`); await symlink(target, path); };
    // A symlink at the recorded path while the task's own registration remains, so two registrations resolve to the target.
    const live = await app.taskWorktree(); await swap(live, founder);
    await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath: live }, app.recording), status(403));
    // The task's registration pruned before the symlink is planted (any other removal prunes), so only the founder's registration resolves to it.
    const pruned = await app.taskWorktree(); await rename(pruned, `${pruned}-moved`); moved.push(`${pruned}-moved`); await app.git(['worktree', 'prune']); await symlink(founder, pruned);
    await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath: pruned }, app.recording), status(403));
    // A symlink at the mkdtemp directory that holds the worktree.
    const holder = dirname(await app.taskWorktree()); await swap(holder, dirname(nested));
    await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath: join(holder, 'workspace') }, app.recording), status(403));
    assert.equal(app.calls.some(call => call.args.includes('remove') || call.args.includes('prune')), false, 'git removes and prunes nothing');
    for (const path of [founder, nested]) assert.equal(await exists(join(path, 'precious.txt')), true, `${path} keeps its uncommitted work`);
    const listed = await app.listed();
    for (const path of [founder, nested]) assert.ok(listed.includes(await realpath(path)), `${path} stays registered`);
  } finally { for (const path of moved) await rm(path, { recursive: true, force: true }); await app.close(); }
});

test('removal checks the recorded path again just before Git runs, so a symlink planted during the checks removes nothing', async () => {
  const app = await fixture();
  try {
    const founder = join(app.directory, 'app-feature'); await app.git(['worktree', 'add', '-q', '-b', 'feature', founder]); await writeFile(join(founder, 'precious.txt'), 'Uncommitted founder work.\n');
    const workspace = await app.taskWorktree();
    // The swap happens while Git lists the registrations, the last check that runs Git.
    const swapping: CommandRunner = async (command, args, options) => {
      if (args.includes('list')) { await rename(workspace, `${workspace}-moved`); await symlink(founder, workspace); }
      return app.recording(command, args, options);
    };
    await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath: workspace }, swapping), status(403));
    assert.equal(app.calls.some(call => call.args.includes('remove') || call.args.includes('prune')), false);
    assert.equal(await exists(join(founder, 'precious.txt')), true);
    await rm(workspace); await rename(`${workspace}-moved`, workspace);
  } finally { await app.close(); }
});

test('removal requires the registration the task recorded, and still accepts a path spelled through a symlinked tmpdir()', async () => {
  const app = await fixture();
  try {
    const workspace = await app.taskWorktree(), sibling = await app.taskWorktree();
    const common = await realpath(join(app.repo, '.git')), gitDir = await registeredGitDir(common, await realpath(workspace)), other = await registeredGitDir(common, await realpath(sibling));
    assert.ok(gitDir && other && gitDir !== other);
    await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath: workspace, workspaceGitDir: other }, app.recording), status(403));
    assert.equal(app.calls.some(call => call.args.includes('remove')), false, 'a different registration removes nothing');
    assert.equal(await exists(join(workspace, 'README.md')), true);
    // tmpdir() may itself be a symlink (/var on macOS), and older saves can hold that spelling: only the directory holding the mkdtemp directory is resolved.
    const alias = join(app.directory, 'tmp-alias'); await symlink(dirname(dirname(await realpath(workspace))), alias);
    const canonical = await realpath(workspace), spelled = join(alias, basename(dirname(workspace)), 'workspace');
    assert.deepEqual(await removeTaskWorktree({ repoPath: app.repo, workspacePath: spelled, workspaceGitDir: gitDir }, app.recording), { workspacePath: canonical, removedDirectory: dirname(canonical), pruned: true, missing: false });
    assert.deepEqual(await app.listed(), [await realpath(app.repo), await realpath(sibling)]);
  } finally { await app.close(); }
});

test('a worktree directory deleted outside the app is cleared by pruning its registration, deleting nothing', async () => {
  const app = await fixture();
  try {
    const gone = await app.taskWorktree(), sibling = await app.taskWorktree();
    await writeFile(join(sibling, 'kept.md'), 'Another task’s retained work.\n');
    await rm(dirname(gone), { recursive: true, force: true }); // Deleted outside the app: only its registration remains.
    assert.equal((await app.listed()).length, 3);
    const result = await removeTaskWorktree({ repoPath: app.repo, workspacePath: gone }, app.recording);
    assert.deepEqual(result, { workspacePath: gone, removedDirectory: null, pruned: true, missing: true });
    assert.deepEqual(await app.listed(), [await realpath(app.repo), await realpath(sibling)], 'only the stale registration is pruned');
    assert.equal(app.calls.some(call => call.args.includes('remove')), false, 'git worktree remove is not run for a missing worktree');
    const prune = app.calls.find(call => call.args.includes('prune'));
    assert.deepEqual(prune?.args.slice(-2), ['worktree', 'prune']); assert.equal(prune?.cwd, await realpath(app.repo));
    assert.equal(await exists(join(sibling, 'kept.md')), true, 'another task worktree is untouched');
    assert.equal(await exists(join(app.repo, 'README.md')), true, 'the connected checkout is untouched');
  } finally { await app.close(); }
});

test('a missing worktree is told apart from a missing or non-Git repository, and neither prunes anything', async () => {
  const app = await fixture();
  try {
    const missing = join(app.directory, 'missing'), plain = join(app.directory, 'plain'); await mkdir(plain);
    await assert.rejects(removeTaskWorktree({ repoPath: join(app.directory, 'gone'), workspacePath: missing }, app.recording), status(409));
    await assert.rejects(removeTaskWorktree({ repoPath: plain, workspacePath: missing }, app.recording), status(409));
    const file = join(app.directory, 'repo-file'); await writeFile(file, 'Not a checkout.\n');
    await assert.rejects(removeTaskWorktree({ repoPath: file, workspacePath: missing }, app.recording), status(409));
    const nested = join(app.repo, 'docs'); await mkdir(nested);
    await assert.rejects(removeTaskWorktree({ repoPath: nested, workspacePath: missing }, app.recording), status(409), 'a directory inside a checkout is not the connected repository');
    assert.equal(app.calls.some(call => call.args.includes('remove') || call.args.includes('prune')), false);
    await assert.rejects(removeTaskWorktree({ repoPath: app.repo, workspacePath: missing }, async () => { throw new Error('Fixture spawn failure'); }), status(503));
    assert.equal((await removeTaskWorktree({ repoPath: app.repo, workspacePath: missing }, app.recording)).missing, true);
  } finally { await app.close(); }
});

test('a connected repository whose path ends in whitespace can remove its worktrees, present or already missing', async () => {
  const app = await fixture('My Project ');
  try {
    const workspace = await app.taskWorktree(), gone = await app.taskWorktree();
    await rm(dirname(gone), { recursive: true, force: true });
    assert.deepEqual(await removeTaskWorktree({ repoPath: app.repo, workspacePath: gone }), { workspacePath: gone, removedDirectory: null, pruned: true, missing: true });
    const canonical = await realpath(workspace);
    assert.deepEqual(await removeTaskWorktree({ repoPath: app.repo, workspacePath: workspace }), { workspacePath: canonical, removedDirectory: dirname(canonical), pruned: true, missing: false });
    assert.deepEqual(await app.listed(), [await realpath(app.repo)]);
  } finally { await app.close(); }
});

test('the UI shows worktree removal only for live tasks the server would accept', () => {
  const state = createState('live');
  const item = (id: string, extra: Partial<Task> = {}): Task => ({ id, title: `Task <${id}>`, description: 'Fixture.', departmentId: 'engineering', agentId: null, status: 'review', priority: 'medium', source: 'founder', runType: 'cli', missionRevision: 1, dependsOn: [], requiresDirection: false, evidence: [], artifact: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra });
  const owner = item('owner', { status: 'done', workspacePath: '/retained/shared' }), qa = item('qa', { workspacePath: '/retained/shared', dependsOn: ['owner'] }), next = item('next', { status: 'proposed', handoffWorkspacePath: '/retained/shared' });
  state.tasks = [owner, qa, next, item('plain'), item('alone', { status: 'failed', workspacePath: '/retained/alone' })];
  assert.equal(worktreeRemovalBlocker(state, state.tasks[4]), null);
  assert.match(worktreeRemovalBlocker(state, state.tasks[3]) ?? '', /no retained worktree/);
  assert.match(worktreeRemovalBlocker(state, owner) ?? '', /Task <qa>.*Task <next>/);
  qa.status = 'dismissed'; next.status = 'dismissed';
  assert.equal(worktreeRemovalBlocker(state, owner), null, 'dismissed tasks do not block removal');
  for (const blocked of ['queued', 'running'] as const) { owner.status = blocked; assert.match(worktreeRemovalBlocker(state, owner) ?? '', /queued|running/); }
  owner.status = 'paused'; assert.equal(worktreeRemovalBlocker(state, owner), null);
  state.tasks[3].status = 'running'; assert.match(worktreeRemovalBlocker(state, owner) ?? '', /provider job/);
  state.tasks[3].status = 'review'; state.mode = 'demo'; assert.match(worktreeRemovalBlocker(state, owner) ?? '', /[Ss]ample/);
  state.mode = 'live';
  // A delivery handoff that has yet to inherit the worktree can start only while it exists; a done or dismissed one cannot start again.
  const verify = item('verify', { status: 'queued', dependsOn: ['owner'], handoff: 'delivery' }); state.tasks.push(verify);
  assert.match(worktreeRemovalBlocker(state, owner) ?? '', /Task <verify>/);
  for (const closed of ['done', 'dismissed'] as const) { verify.status = closed; assert.equal(worktreeRemovalBlocker(state, owner), null); }
  // An open handoff decision that offers this worktree, through this task or another task that records it, blocks for the tasks it asks about.
  const combined = item('combined', { status: 'waiting', dependsOn: ['owner', 'alone'] }); state.tasks.push(combined);
  const decision: Decision = { id: 'handoff', title: 'Choose a coherent worktree handoff', context: 'Fixture.', departmentId: 'engineering', options: [{ id: 'handoff:worktree:alone', label: 'Alone', description: '' }, { id: 'handoff:hold', label: 'Hold', description: '' }], recommendationId: null, taskIds: ['combined'], status: 'open', answer: null, source: 'founder', createdAt: '2026-01-01T00:00:00Z', answeredAt: null };
  state.decisions = [decision];
  assert.equal(worktreeRemovalBlocker(state, owner), null, 'a decision that offers a different worktree does not block');
  assert.match(worktreeRemovalBlocker(state, state.tasks[4]) ?? '', /Task <combined>/);
  decision.options[0].id = 'handoff:worktree:qa'; assert.match(worktreeRemovalBlocker(state, owner) ?? '', /Task <combined>/, 'qa is dismissed but still records the shared worktree the decision offers');
  decision.status = 'resolved'; assert.equal(worktreeRemovalBlocker(state, owner), null);
});

test('a worktree shared with done tasks can be removed; any other status of a referencing task still blocks', () => {
  const state = createState('live');
  const item = (id: string, extra: Partial<Task> = {}): Task => ({ id, title: `Task ${id}`, description: 'Fixture.', departmentId: 'engineering', agentId: null, status: 'done', priority: 'medium', source: 'founder', runType: 'cli', missionRevision: 1, dependsOn: [], requiresDirection: false, evidence: [], artifact: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra });
  const engineering = item('engineering', { workspacePath: '/retained/shared' }), qa = item('qa', { workspacePath: '/retained/shared', dependsOn: ['engineering'], handoff: 'delivery' }), chosen = item('chosen', { handoffWorkspacePath: '/retained/shared' });
  state.tasks = [engineering, qa, chosen];
  // Done tasks cannot be dismissed, so a done engineering task and its done QA handoff must not block each other forever.
  assert.equal(worktreeRemovalBlocker(state, engineering), null);
  assert.equal(worktreeRemovalBlocker(state, qa), null);
  assert.equal(worktreeRemovalBlocker(state, chosen), 'This task has no retained worktree.');
  for (const active of ['review', 'failed', 'queued', 'waiting', 'paused', 'proposed'] as const) {
    qa.status = active; assert.match(worktreeRemovalBlocker(state, engineering) ?? '', /Other tasks still use this worktree: “Task qa”\./, `a ${active} task that records the worktree blocks`);
    qa.status = 'done'; chosen.status = active; assert.match(worktreeRemovalBlocker(state, engineering) ?? '', /Other tasks still use this worktree: “Task chosen”\./, `a ${active} task that chose the worktree blocks`);
    chosen.status = 'done';
  }
  qa.status = 'running'; assert.match(worktreeRemovalBlocker(state, engineering) ?? '', /provider job is running/);
  qa.status = 'dismissed'; assert.equal(worktreeRemovalBlocker(state, engineering), null);
  // Removal also clears a done sharer's record, so an unfinished delivery handoff of that sharer, which could then never start, still blocks.
  const verify = item('verify', { status: 'queued', dependsOn: ['qa'], handoff: 'delivery' }); qa.status = 'done'; state.tasks.push(verify);
  assert.match(worktreeRemovalBlocker(state, engineering) ?? '', /Other tasks still use this worktree: “Task verify”\./);
  verify.status = 'done'; assert.equal(worktreeRemovalBlocker(state, engineering), null);
});

test('a task that can still start again cannot remove the worktree it continues from a done prerequisite', () => {
  const state = createState('live');
  const item = (id: string, extra: Partial<Task> = {}): Task => ({ id, title: `Task ${id}`, description: 'Fixture.', departmentId: 'engineering', agentId: null, status: 'done', priority: 'medium', source: 'founder', runType: 'cli', missionRevision: 1, dependsOn: [], requiresDirection: false, evidence: [], artifact: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra });
  const engineering = item('engineering', { workspacePath: '/retained/shared' }), qa = item('qa', { status: 'failed', workspacePath: '/retained/shared', dependsOn: ['engineering'], handoff: 'delivery' });
  const parent = item('parent', { workspacePath: '/retained/inherited' }), follow = item('follow', { status: 'failed', workspacePath: '/retained/inherited', dependsOn: ['parent'] });
  state.tasks = [engineering, qa, parent, follow];
  // Removal clears the done prerequisite's record, after which the delivery handoff can never start and the follow-up is only offered a hold.
  for (const active of ['failed', 'paused', 'waiting', 'proposed'] as const) {
    qa.status = active; follow.status = active;
    assert.equal(worktreeRemovalBlocker(state, qa), 'This task continues from the worktree of its done prerequisite “Task engineering”. Removing it clears that record too, so this task could never be retried. Dismiss this task first if it is no longer needed.', `a ${active} delivery handoff`);
    assert.match(worktreeRemovalBlocker(state, follow) ?? '', /^This task continues from the worktree of its done prerequisite “Task parent”\./, `a ${active} follow-up`);
    // Both directions agree: the done prerequisite cannot remove it either while its dependent still references it.
    assert.match(worktreeRemovalBlocker(state, engineering) ?? '', /Other tasks still use this worktree: “Task qa”\./);
    assert.match(worktreeRemovalBlocker(state, parent) ?? '', /Other tasks still use this worktree: “Task follow”\./);
  }
  // A task in review, done or dismissed never starts again, so it can remove the worktree; once it is dismissed, so can the prerequisite.
  for (const closed of ['review', 'done', 'dismissed'] as const) { qa.status = closed; follow.status = closed; assert.equal(worktreeRemovalBlocker(state, qa), null, closed); assert.equal(worktreeRemovalBlocker(state, follow), null, closed); }
  assert.equal(worktreeRemovalBlocker(state, engineering), null); assert.equal(worktreeRemovalBlocker(state, parent), null);
  // A prerequisite that records a different worktree, or that is not done, is not affected by this removal.
  qa.status = 'failed'; engineering.workspacePath = '/retained/other'; assert.equal(worktreeRemovalBlocker(state, qa), null);
  engineering.workspacePath = '/retained/shared'; engineering.status = 'review'; assert.match(worktreeRemovalBlocker(state, qa) ?? '', /Other tasks still use this worktree: “Task engineering”\./);
});

test('an unfinished implementation follow-up that would inherit a done task’s worktree blocks its removal', () => {
  const state = createState('live');
  const item = (id: string, extra: Partial<Task> = {}): Task => ({ id, title: `Task ${id}`, description: 'Fixture.', departmentId: 'engineering', agentId: null, status: 'done', priority: 'medium', source: 'founder', runType: 'cli', missionRevision: 1, dependsOn: [], requiresDirection: false, evidence: [], artifact: '', createdAt: '2026-10-11T00:00:00.000Z', updatedAt: '2026-10-11T00:00:00.000Z', ...extra });
  const parent = item('parent', { workspacePath: '/retained/parent' }), followUp = item('follow-up', { status: 'proposed', dependsOn: ['parent'] });
  state.tasks = [parent, followUp];
  // A non-delivery follow-up inherits its cli prerequisite's worktree when it runs; removing it would leave the follow-up only a hold.
  for (const active of ['proposed', 'queued', 'waiting', 'paused', 'failed'] as const) { followUp.status = active; assert.match(worktreeRemovalBlocker(state, parent) ?? '', /Other tasks still use this worktree: “Task follow-up”\./, `a ${active} follow-up blocks`); }
  for (const finished of ['done', 'dismissed'] as const) { followUp.status = finished; assert.equal(worktreeRemovalBlocker(state, parent), null, `a ${finished} follow-up does not block`); }
  // A follow-up whose founder chose another prerequisite's worktree does not need this one.
  followUp.status = 'proposed'; followUp.handoffWorkspacePath = '/retained/other';
  assert.equal(worktreeRemovalBlocker(state, parent), null);
  // A follow-up with another prerequisite in a different worktree can still be offered that one, so it does not block.
  delete followUp.handoffWorkspacePath; const sibling = item('sibling', { workspacePath: '/retained/sibling' }); state.tasks.push(sibling); followUp.dependsOn = ['parent', 'sibling'];
  assert.equal(worktreeRemovalBlocker(state, parent), null);
  // A second prerequisite that shares the same worktree leaves nothing else to offer, so it still blocks.
  sibling.workspacePath = '/retained/parent'; assert.match(worktreeRemovalBlocker(state, parent) ?? '', /“Task follow-up”/);
  followUp.dependsOn = ['parent'];
  // Work that never inherits a worktree (an audit task) does not block.
  delete followUp.handoffWorkspacePath; followUp.runType = 'audit';
  assert.equal(worktreeRemovalBlocker(state, parent), null);
});
