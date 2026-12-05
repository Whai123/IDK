import test from 'node:test';
import assert from 'node:assert/strict';
import { access, lstat, mkdtemp, readdir, readFile, readlink, realpath, writeFile, rm, symlink, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { inspectRepository } from '../server/inspector.ts';
import { checkProviders, runCommand, runProviderTask } from '../server/providers.ts';
import type { CommandRunner, ProviderTaskInput, ProviderTaskResult } from '../server/providers.ts';
import { commitSubmodule, plantSubmoduleGitfile, rewriteGitPointer } from './helpers/git-escape.ts';

async function repository(commit = false): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'startup-adapter-test-'));
  assert.equal((await runCommand('git', ['init', '-q'], { cwd: path })).exitCode, 0);
  if (commit) {
    await writeFile(join(path, 'README.md'), '# Test project\n\nA small test fixture for verifying isolated native process adapters without executing models.\n');
    assert.equal((await runCommand('git', ['add', 'README.md'], { cwd: path })).exitCode, 0);
    assert.equal((await runCommand('git', ['-c', 'user.name=Adapter Test', '-c', 'user.email=adapter@example.test', 'commit', '-qm', 'Fixture'], { cwd: path })).exitCode, 0);
  }
  return path;
}

function providerRunner(execute: CommandRunner): CommandRunner {
  return async (command, args, options) => {
    if (command !== 'codex' && command !== 'claude') return runCommand(command, args, options);
    if (args[0] === '--version') return { exitCode: 0, stdout: 'fixture-cli 1.0', stderr: '' };
    if (args[0] === 'login') return { exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT' };
    if (args[0] === 'auth') return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' };
    return execute(command, args, options);
  };
}

function input(repoPath: string, commandRunner: CommandRunner): ProviderTaskInput {
  return { provider: 'codex', repoPath, task: { id: 'fixture-task', title: 'Improve the fixture docs', description: 'Change README only and report evidence.' }, agent: { name: 'Engineer', role: 'Developer', departmentId: 'engineering' }, mission: 'Useful, verifiable onboarding improvements', messages: [], commandRunner };
}

async function cleanup(path: string, result?: ProviderTaskResult): Promise<void> {
  if (result?.workspacePath) {
    await runCommand('git', ['worktree', 'remove', '--force', result.workspacePath], { cwd: path });
    await rm(dirname(result.workspacePath), { recursive: true, force: true });
  }
  await rm(path, { recursive: true, force: true });
}

// Points tmpdir() at a fresh directory while `work` runs, so a test sees everything a provider run leaves there.
async function withTemporaryDirectory(work: (temporary: string) => Promise<void>): Promise<void> {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'startup-adapter-tmpdir-')));
  const previous = process.env.TMPDIR; process.env.TMPDIR = temporary;
  try { await work(temporary); } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(temporary, { recursive: true, force: true });
  }
}

async function registeredWorktrees(repo: string): Promise<string[]> {
  return (await runCommand('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repo })).stdout.split('\0').filter(item => item.startsWith('worktree ')).map(item => item.slice('worktree '.length));
}

test('native authentication detection returns only sanitized status, never native account metadata', async () => {
  const statuses = await checkProviders(async (command, args) => {
    if (args[0] === '--version') return { exitCode: 0, stdout: 'version', stderr: '' };
    return command === 'claude'
      ? { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, email: 'private@example.test', apiKey: 'fixture-secret-value' }), stderr: '' }
      : { exitCode: 0, stdout: 'Not logged in', stderr: 'fixture-secret-value' };
  });
  assert.equal(statuses[0].authenticated, true);
  assert.equal(statuses[1].authenticated, false);
  assert.doesNotMatch(JSON.stringify(statuses), /private@example|fixture-secret/);
});

test('missing executable and unsupported auth status remain truthful', async () => {
  const statuses = await checkProviders(async (command, args) => {
    if (command === 'claude') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { exitCode: args[0] === '--version' ? 0 : 2, stdout: '', stderr: 'unsupported argument' };
  });
  assert.equal(statuses[0].installed, false);
  assert.equal(statuses[1].installed, true);
  assert.equal(statuses[1].authenticated, null);
});

test('bounded audit produces grounded missing-manifest proposals without claiming no tests exist', async () => {
  const path = await repository();
  try {
    const result = await inspectRepository(path);
    assert.ok(result.findings.some(finding => finding.key === 'engineering:confirm-project-stack' && finding.requiresDirection));
    assert.ok(result.findings.some(finding => finding.departmentId === 'product'));
    assert.ok(result.findings.some(finding => finding.departmentId === 'marketing' && finding.description.includes('Hypothesis')));
    assert.equal(new Set(result.findings.map(finding => finding.key)).size, result.findings.length);
    assert.match(result.summary, /No project scripts or model runs/);
  } finally { await cleanup(path); }
});

test('audit rejects README symlinks that escape the repository', async () => {
  const path = await repository();
  const outside = await mkdtemp(join(tmpdir(), 'startup-outside-test-'));
  try {
    await writeFile(join(outside, 'private.txt'), 'Do not read this content.');
    await symlink(join(outside, 'private.txt'), join(path, 'README.md'));
    await assert.rejects(inspectRepository(path), /symlink points outside/);
  } finally {
    await cleanup(path);
    await rm(outside, { recursive: true, force: true });
  }
});

test('audit recognizes actual Node test entry points and bounds metadata reads', async () => {
  const path = await repository();
  try {
    await writeFile(join(path, 'package.json'), '{"scripts":{"test":"node --test","dev":"node app.js"}}');
    await mkdir(join(path, 'tests'));
    const result = await inspectRepository(path);
    assert.ok(!result.findings.some(finding => finding.key === 'engineering:locate-verification'));
    await writeFile(join(path, 'README.md'), 'x'.repeat(65_537));
    await assert.rejects(inspectRepository(path), /inspection limit/);
  } finally { await cleanup(path); }
});

test('provider runner blocks dirty and unborn repositories before any model execution', async () => {
  const unborn = await repository();
  const dirty = await repository(true);
  let executions = 0;
  const runner = providerRunner(async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; });
  try {
    assert.match((await runProviderTask(input(unborn, runner))).error ?? '', /initial commit/);
    await writeFile(join(dirty, 'new.txt'), 'Uncommitted work');
    assert.match((await runProviderTask(input(dirty, runner))).error ?? '', /uncommitted changes/);
    assert.equal(executions, 0);
  } finally { await cleanup(unborn); await cleanup(dirty); }
});

test('native task uses an isolated worktree and records command failures, diffs and new files', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    const runner = providerRunner(async (command, args, options) => {
      assert.equal(command, 'codex');
      assert.deepEqual(args, ['exec', '--json', '--sandbox', 'workspace-write', '--color', 'never', '-']);
      assert.notEqual(options?.cwd, path);
      assert.match(options?.input ?? '', /Company mission: Useful/);
      assert.match(options?.input ?? '', /Do not publish/);
      await writeFile(join(options!.cwd!, 'README.md'), '# Improved fixture\n');
      await writeFile(join(options!.cwd!, 'new-guide.md'), 'Retained new file\n');
      return { exitCode: 17, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --test', exit_code: 1, aggregated_output: 'One test failed' } }) + '\n', stderr: 'Task failed' };
    });
    result = await runProviderTask(input(path, runner));
    assert.equal(result.exitCode, 17);
    assert.equal(result.worktreeChanged, true);
    assert.match(result.error ?? '', /did not exit successfully/);
    assert.ok(result.evidence?.some(item => item.kind === 'diff' && item.detail.includes('Improved fixture')));
    assert.ok(result.evidence?.some(item => item.kind === 'command' && item.label === 'Command exited 1'));
    assert.ok(result.evidence?.some(item => item.label === 'New files in retained worktree' && item.detail.includes('new-guide.md')));
    assert.equal((await runCommand('git', ['status', '--porcelain'], { cwd: path })).stdout, '');
  } finally { await cleanup(path, result); }
});

test('Claude execution uses native permission controls and treats conversation as a report', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    const runner = providerRunner(async (command, args) => {
      assert.equal(command, 'claude');
      // Only the founder's user settings load: hooks, permission rules and MCP servers committed in the repository (.claude/settings.json, .mcp.json) would run outside any sandbox.
      assert.deepEqual(args, ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--setting-sources', 'user', '--strict-mcp-config']);
      return { exitCode: 0, stdout: '{"type":"result","result":"Tests passed according to the agent"}\n', stderr: '' };
    });
    result = await runProviderTask({ ...input(path, runner), provider: 'claude' });
    assert.equal(result.exitCode, 0);
    assert.ok(!result.evidence?.some(item => item.label === 'Command exited 0'));
  } finally { await cleanup(path, result); }
});

test('direction requests come only from validated final native assistant messages', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    const direction = { status: 'needs_direction', summary: 'Target user is unclear.', question: 'Who is the first user?', options: [{ id: 'solo', label: 'Solo developers', description: 'Optimize individual onboarding.' }, { id: 'teams', label: 'Teams', description: 'Optimize collaboration.' }], recommendationId: 'solo' };
    const runner = providerRunner(async () => ({ exitCode: 0, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(direction) } }) + '\n', stderr: '' }));
    result = await runProviderTask(input(path, runner));
    assert.equal(result.directionRequest?.question, direction.question);
    assert.equal(result.directionRequest?.recommendationId, 'solo');
    assert.ok(result.evidence?.some(item => item.kind === 'report' && item.source === 'agent'));
    const logOnly = providerRunner(async () => ({ exitCode: 0, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'print fixture', exit_code: 0, aggregated_output: JSON.stringify(direction) } }) + '\n', stderr: '' }));
    const second = await runProviderTask({ ...input(path, logOnly), upstreamWorkspacePath: result.workspacePath });
    assert.equal(second.directionRequest, undefined);
  } finally { await cleanup(path, result); }
});

test('canonical founder decisions survive beyond the recent conversation window', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    const runner = providerRunner(async (_command, _args, options) => {
      const prompt = options?.input ?? '';
      assert.match(prompt, /Resolved founder decisions \(canonical memory\)/);
      assert.match(prompt, /Thai-first documentation for solo developers/);
      assert.match(prompt, /Included 1 of 1 resolved decisions/);
      assert.doesNotMatch(prompt, /An old chat-only answer/);
      return { exitCode: 0, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ status: 'completed', summary: 'Fixture checked prompt context only; no model or project tests were executed.' }) } }) + '\n', stderr: '' };
    });
    result = await runProviderTask({
      ...input(path, runner),
      messages: [
        { id: 'old', author: 'Founder', role: 'founder', text: 'An old chat-only answer', taskId: null, source: 'live', createdAt: '2026-01-01T00:00:00Z' },
        ...Array.from({ length: 25 }, (_, index) => ({ id: `recent-${index}`, author: 'Engineer', role: 'agent' as const, text: `Unrelated recent update ${index}`, taskId: null, source: 'live' as const, createdAt: '2026-01-02T00:00:00Z' })),
      ],
      decisions: [{ id: 'canonical-old', title: 'Audience and language', answer: 'Thai-first documentation for solo developers', departmentId: 'product', taskIds: ['fixture-task'], answeredAt: '2026-01-01T00:00:00Z' }],
    });
    assert.equal(result.exitCode, 0);
    assert.ok(result.evidence?.some(item => item.kind === 'report' && item.source === 'agent' && item.detail.includes('no model or project tests were executed')));
    assert.ok(!result.evidence?.some(item => item.label === 'Command exited 0'));
  } finally { await cleanup(path, result); }
});

test('malformed native direction requests block the task instead of appearing successful', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    for (const report of [
      { status: 'needs_direction', summary: 'I need an audience decision.' },
      { status: 'needs_direction', summary: 'I need an audience decision.', question: 42 },
      { status: 'needs_direction', question: 'Who is the intended user?' },
    ]) {
      const runner = providerRunner(async () => ({ exitCode: 0, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(report) } }) + '\n', stderr: '' }));
      result = await runProviderTask({ ...input(path, runner), upstreamWorkspacePath: result?.workspacePath });
      assert.equal(result.exitCode, 0);
      assert.equal(result.directionRequest, undefined);
      assert.match(result.blockedReason ?? '', /Malformed founder direction request/);
      assert.match(result.error ?? '', /without a valid question and summary/);
    }
  } finally { await cleanup(path, result); }
});

test('time and output limits are failures even when a native process reports exit zero', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    for (const flags of [{ timedOut: true }, { truncated: true }]) {
      const runner = providerRunner(async () => ({ exitCode: 0, stdout: '', stderr: '', ...flags }));
      result = await runProviderTask({ ...input(path, runner), upstreamWorkspacePath: result?.workspacePath });
      assert.equal(result.exitCode, 0);
      assert.match(result.error ?? '', flags.timedOut ? /time limit/ : /output reached its limit/);
      assert.ok(result.workspacePath);
    }
  } finally { await cleanup(path, result); }
});

test('a worktree created under a symlinked tmpdir() is recorded by the canonical path a successor records for it', async () => {
  const path = await repository(true);
  const real = await mkdtemp(join(tmpdir(), 'startup-adapter-tmpdir-')), alias = `${real}-link`; await symlink(real, alias);
  const previous = process.env.TMPDIR; process.env.TMPDIR = alias;
  let result: ProviderTaskResult | undefined;
  try {
    const runner = providerRunner(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    result = await runProviderTask(input(path, runner));
    assert.equal(dirname(dirname(result.workspacePath ?? '')), await realpath(real), result.workspacePath);
    const successor = await runProviderTask({ ...input(path, runner), upstreamWorkspacePath: result.workspacePath });
    assert.equal(successor.exitCode, 0);
    assert.equal(successor.workspacePath, result.workspacePath, 'one worktree has one recorded spelling');
  } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await cleanup(path, result); await rm(alias, { force: true }); await rm(real, { recursive: true, force: true });
  }
});

test('accepted predecessor content reaches the next role in a validated retained worktree', async () => {
  const path = await repository(true);
  const foreign = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    result = await runProviderTask(input(path, providerRunner(async (_command, _args, options) => {
      await writeFile(join(options!.cwd!, 'README.md'), '# Accepted predecessor\n');
      return { exitCode: 0, stdout: '', stderr: '' };
    })));
    let secondRuns = 0;
    const successor = providerRunner(async (_command, _args, options) => {
      secondRuns++;
      assert.equal(await readFile(join(options!.cwd!, 'README.md'), 'utf8'), '# Accepted predecessor\n');
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const accepted = await runProviderTask({ ...input(path, successor), upstreamWorkspacePath: result.workspacePath });
    assert.equal(accepted.workspacePath, result.workspacePath);
    assert.equal(accepted.exitCode, 0);
    assert.equal(result.worktreeChanged, true);
    assert.equal(accepted.worktreeChanged, false);
    const rejected = await runProviderTask({ ...input(path, successor), upstreamWorkspacePath: foreign });
    assert.match(rejected.error ?? '', /not a worktree/);
    assert.equal(rejected.workspacePath, undefined);
    assert.equal(secondRuns, 1);
  } finally { await cleanup(path, result); await cleanup(foreign); }
});

test('workspace comparison observes untracked-file edits without reading their contents', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    result = await runProviderTask(input(path, providerRunner(async (_command, _args, options) => {
      await writeFile(join(options!.cwd!, 'draft.md'), 'first draft');
      return { exitCode: 0, stdout: '', stderr: '' };
    })));
    assert.equal(result.worktreeChanged, true);
    const updated = await runProviderTask({ ...input(path, providerRunner(async (_command, _args, options) => {
      await writeFile(join(options!.cwd!, 'draft.md'), 'other draft');
      return { exitCode: 0, stdout: '', stderr: '' };
    })), upstreamWorkspacePath: result.workspacePath });
    assert.equal(updated.worktreeChanged, true);
    assert.ok(updated.evidence?.some(item => item.label === 'Task workspace comparison' && item.detail.includes('metadata changed')));
  } finally { await cleanup(path, result); }
});

test('incomplete workspace snapshots conservatively require renewed review', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  try {
    let diffCalls = 0;
    const ordinary = providerRunner(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const runner: CommandRunner = async (command, args, options) => {
      if (command === 'git' && args.includes('diff') && diffCalls++ === 0) return { exitCode: 1, stdout: '', stderr: 'Fixture snapshot failed' };
      return ordinary(command, args, options);
    };
    result = await runProviderTask(input(path, runner));
    assert.equal(result.worktreeChanged, true);
    assert.ok(result.evidence?.some(item => item.label === 'Task workspace comparison' && item.detail.includes('comparison was incomplete')));
  } finally { await cleanup(path, result); }
});

test('native subprocess cancellation stops a running process without shell execution', async () => {
  const controller = new AbortController();
  const running = runCommand(process.execPath, ['-e', 'process.stdout.write("started"); setInterval(() => {}, 1000)'], { signal: controller.signal, timeoutMs: 3000 });
  setTimeout(() => controller.abort(), 100);
  const result = await running;
  assert.equal(result.interrupted, true);
  assert.equal(result.exitCode, null);
});

test('native subprocess output limit stops runaway output', async () => {
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(100000)); setInterval(() => {}, 1000)'], { outputLimitBytes: 1024, timeoutMs: 3000 });
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.stdout + result.stderr) <= 1024);
});

test('a failed worktree add reports no workspace path for a worktree that does not exist', async () => {
  const path = await repository(true);
  let attempted: string | undefined;
  let executions = 0;
  const ordinary = providerRunner(async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; });
  const runner: CommandRunner = async (command, args, options) => {
    if (command === 'git' && args.includes('worktree') && args.includes('add')) {
      attempted = args[args.indexOf('--detach') + 1];
      return { exitCode: 128, stdout: '', stderr: 'fatal: fixture worktree add failure' };
    }
    return ordinary(command, args, options);
  };
  try {
    const result = await runProviderTask(input(path, runner));
    assert.ok(attempted);
    assert.match(result.error ?? '', /could not create an isolated worktree/);
    assert.equal(result.workspacePath, undefined);
    assert.equal(result.worktreeChanged, undefined);
    assert.ok(!result.evidence?.some(item => item.detail.includes(attempted!)));
    assert.equal(executions, 0);
  } finally {
    if (attempted) await rm(dirname(attempted), { recursive: true, force: true });
    await cleanup(path);
  }
});

test('a failed, interrupted or thrown worktree add removes the empty temporary directory it created and nothing else', async () => {
  const path = await repository(true);
  try {
    await withTemporaryDirectory(async (temporary) => {
      const other = await mkdtemp(join(temporary, 'startup-team-task-'));
      await writeFile(join(temporary, 'unrelated.txt'), 'Kept.');
      const controller = new AbortController();
      const attempted: string[] = [];
      let executions = 0;
      const ordinary = providerRunner(async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; });
      const runner: CommandRunner = async (command, args, options) => {
        if (command !== 'git' || !args.includes('add')) return ordinary(command, args, options);
        attempted.push(args[args.indexOf('--detach') + 1]);
        if (attempted.length === 1) return { exitCode: 128, stdout: '', stderr: 'fatal: fixture worktree add failure' };
        if (attempted.length === 2) { controller.abort(); return runCommand(command, args, options); }
        throw new Error('fixture runner failure');
      };
      const failed = await runProviderTask(input(path, runner));
      const interrupted = await runProviderTask({ ...input(path, runner), signal: controller.signal });
      const thrown = await runProviderTask(input(path, runner));
      assert.match(failed.error ?? '', /could not create an isolated worktree/);
      assert.equal(interrupted.interrupted, true);
      assert.match(interrupted.error ?? '', /could not create an isolated worktree/);
      assert.match(thrown.error ?? '', /Task runner failed/);
      for (const result of [failed, interrupted, thrown]) { assert.equal(result.workspacePath, undefined); assert.deepEqual(result.evidence, []); }
      assert.equal(attempted.length, 3);
      for (const workspace of attempted) assert.equal(dirname(dirname(workspace)), temporary);
      assert.deepEqual((await readdir(temporary)).sort(), [basename(other), 'unrelated.txt'].sort(), 'only the directories these runs created are removed');
      assert.equal(executions, 0);
    });
    assert.deepEqual(await registeredWorktrees(path), [await realpath(path)]);
    assert.equal((await runCommand('git', ['status', '--porcelain'], { cwd: path })).stdout, '');
  } finally { await cleanup(path); }
});

test('a worktree Git created before its add failed is removed through Git at that exact path, then its empty directory', async () => {
  const path = await repository(true);
  const gitCalls: { args: string[]; cwd?: string }[] = [];
  try {
    await withTemporaryDirectory(async (temporary) => {
      let attempted: string | undefined;
      const ordinary = providerRunner(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
      const runner: CommandRunner = async (command, args, options) => {
        if (command === 'git') gitCalls.push({ args, cwd: options?.cwd });
        if (command !== 'git' || !args.includes('add')) return ordinary(command, args, options);
        attempted = args[args.indexOf('--detach') + 1];
        // Git creates and registers the worktree, but the add is reported as timed out.
        assert.equal((await runCommand(command, args, options)).exitCode, 0);
        return { exitCode: null, stdout: '', stderr: '', timedOut: true };
      };
      const result = await runProviderTask(input(path, runner));
      assert.ok(attempted);
      assert.match(result.error ?? '', /could not create an isolated worktree/);
      assert.equal(result.workspacePath, undefined);
      assert.deepEqual(gitCalls.at(-1), { args: ['-c', 'core.fsmonitor=false', 'worktree', 'remove', '--force', attempted], cwd: path });
      assert.deepEqual(await readdir(temporary), [], 'the worktree and its mkdtemp directory are gone');
      assert.ok(result.evidence?.some(item => item.label === 'Partly created worktree removed' && item.detail.includes(attempted!)));
    });
    assert.deepEqual(await registeredWorktrees(path), [await realpath(path)], 'its registration is gone and the checkout remains');
    assert.match(await readFile(join(path, 'README.md'), 'utf8'), /^# Test project/);
    assert.equal((await runCommand('git', ['status', '--porcelain'], { cwd: path })).stdout, '');
  } finally { await cleanup(path); }
});

test('a failed add keeps and reports a locked worktree, a symlink to another worktree and files it did not create', async () => {
  const path = await repository(true);
  const foreignParent = await realpath(await mkdtemp(join(tmpdir(), 'startup-team-task-'))), foreign = join(foreignParent, 'workspace');
  try {
    assert.equal((await runCommand('git', ['worktree', 'add', '--detach', foreign, 'HEAD'], { cwd: path })).exitCode, 0);
    await writeFile(join(foreign, 'unmerged.txt'), 'Foreign work.');
    await withTemporaryDirectory(async (temporary) => {
      const attempted: string[] = [], removals: string[][] = [];
      const ordinary = providerRunner(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
      const runner: CommandRunner = async (command, args, options) => {
        if (command === 'git' && args.includes('remove')) removals.push(args);
        if (command !== 'git' || !args.includes('add')) return ordinary(command, args, options);
        const workspace = args[args.indexOf('--detach') + 1];
        attempted.push(workspace);
        if (attempted.length === 1) {
          // Git stopped while the worktree still held its "initializing" lock.
          assert.equal((await runCommand(command, args, options)).exitCode, 0);
          assert.equal((await runCommand('git', ['worktree', 'lock', '--reason', 'initializing', workspace], { cwd: path })).exitCode, 0);
        } else if (attempted.length === 2) await symlink(foreign, workspace);
        else await writeFile(join(dirname(workspace), 'note.txt'), 'Not created by Git.');
        return { exitCode: 128, stdout: '', stderr: 'fatal: fixture worktree add failure' };
      };
      const results = [await runProviderTask(input(path, runner)), await runProviderTask(input(path, runner)), await runProviderTask(input(path, runner))];
      for (const [index, result] of results.entries()) {
        assert.match(result.error ?? '', /could not create an isolated worktree/, 'cleanup never replaces the add failure');
        assert.equal(result.workspacePath, undefined);
        assert.ok(result.evidence?.some(item => item.label === 'Failed worktree add left files' && item.detail.includes(dirname(attempted[index]))), `run ${index + 1} reports what it kept`);
      }
      assert.deepEqual(removals, [['-c', 'core.fsmonitor=false', 'worktree', 'remove', '--force', attempted[0]]], 'Git is asked to remove only the directory at the attempted path');
      assert.ok((await lstat(attempted[0])).isDirectory(), 'the locked worktree is kept');
      assert.ok((await lstat(attempted[1])).isSymbolicLink(), 'the symlink is kept');
      assert.equal(await readFile(join(dirname(attempted[2]), 'note.txt'), 'utf8'), 'Not created by Git.');
      assert.deepEqual((await readdir(temporary)).sort(), attempted.map(item => basename(dirname(item))).sort());
      assert.ok((await registeredWorktrees(path)).includes(attempted[0]));
    });
    assert.equal(await readFile(join(foreign, 'unmerged.txt'), 'utf8'), 'Foreign work.', 'the worktree the symlink names is untouched');
    const listed = await registeredWorktrees(path);
    assert.ok(listed.includes(foreign) && listed.includes(await realpath(path)));
  } finally {
    await rm(foreignParent, { recursive: true, force: true });
    await cleanup(path);
  }
});

test('a deleted inherited worktree is reported as missing, not as a missing native CLI', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined;
  let executions = 0;
  const runner = providerRunner(async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; });
  try {
    result = await runProviderTask(input(path, runner));
    assert.ok(result.workspacePath);
    await rm(result.workspacePath, { recursive: true, force: true });
    const missing = await runProviderTask({ ...input(path, runner), upstreamWorkspacePath: result.workspacePath });
    assert.doesNotMatch(missing.error ?? '', /native CLI/);
    assert.match(missing.error ?? '', /inherited task worktree does not exist/);
    assert.equal(missing.upstreamMissing, true);
    assert.equal(missing.workspacePath, undefined);
    assert.equal(executions, 1);
  } finally {
    await runCommand('git', ['worktree', 'prune'], { cwd: path });
    await cleanup(path, result);
  }
});

test('an unavailable temporary directory is not reported as a missing native CLI', async () => {
  const path = await repository(true);
  const previous = process.env.TMPDIR;
  const restore = () => { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; };
  let executions = 0;
  const runner = providerRunner(async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; });
  try {
    process.env.TMPDIR = join(path, 'missing-temporary-directory');
    const result = await runProviderTask(input(path, runner));
    restore();
    assert.doesNotMatch(result.error ?? '', /native CLI/);
    assert.match(result.error ?? '', /temporary directory/);
    assert.equal(result.workspacePath, undefined);
    assert.equal(executions, 0);
  } finally {
    restore();
    await cleanup(path);
  }
});

test('a missing git executable is still reported as an unavailable native CLI', async () => {
  const path = await repository(true);
  const ordinary = providerRunner(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  const runner: CommandRunner = async (command, args, options) => command === 'git' ? runCommand('startup-missing-git-fixture', args, options) : ordinary(command, args, options);
  try {
    const result = await runProviderTask(input(path, runner));
    assert.match(result.error ?? '', /required native CLI is unavailable/);
    assert.equal(result.workspacePath, undefined);
  } finally { await cleanup(path); }
});

test('a deleted connected repository is reported as missing, not as a missing native CLI', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'startup-adapter-test-'));
  let executions = 0;
  const runner = providerRunner(async () => { executions++; return { exitCode: 0, stdout: '', stderr: '' }; });
  try {
    const result = await runProviderTask(input(join(parent, 'moved-away'), runner));
    assert.doesNotMatch(result.error ?? '', /native CLI/);
    assert.match(result.error ?? '', /connected repository no longer exists/);
    assert.equal(result.workspacePath, undefined);
    assert.equal(result.upstreamMissing, undefined);
    assert.equal(executions, 0);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('a worktree deleted while the provider runs is not reported as a missing native CLI or a retained worktree', async () => {
  const path = await repository(true);
  let created: string | undefined;
  let inherited: ProviderTaskResult | undefined;
  let deleteDuringRun = false;
  const runner = providerRunner(async (_command, _args, options) => {
    created = options?.cwd;
    if (deleteDuringRun) await rm(options!.cwd!, { recursive: true, force: true });
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  try {
    inherited = await runProviderTask(input(path, runner));
    assert.ok(inherited.workspacePath);
    deleteDuringRun = true;
    const continued = await runProviderTask({ ...input(path, runner), upstreamWorkspacePath: inherited.workspacePath });
    assert.doesNotMatch(continued.error ?? '', /native CLI/);
    assert.match(continued.error ?? '', /inherited task worktree does not exist/);
    assert.equal(continued.upstreamMissing, true);
    assert.equal(continued.workspacePath, undefined);
    const fresh = await runProviderTask(input(path, runner));
    assert.doesNotMatch(fresh.error ?? '', /native CLI/);
    assert.match(fresh.error ?? '', /isolated task worktree no longer exists/);
    assert.equal(fresh.upstreamMissing, undefined);
    assert.equal(fresh.workspacePath, undefined);
  } finally {
    await runCommand('git', ['worktree', 'prune'], { cwd: path });
    if (created) await rm(dirname(created), { recursive: true, force: true });
    await cleanup(path, inherited);
  }
});

const completedReport = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ status: 'completed', summary: 'Fixture edits only; no model or project tests were executed.' }) } }) + '\n';

test('an agent that rewrites its worktree .git pointer cannot make the server run its Git config, and the changed identity fails the run', async () => {
  const path = await repository(true);
  const outside = await mkdtemp(join(tmpdir(), 'startup-outside-test-')), marker = join(outside, 'server-ran-agent-git-config');
  let result: ProviderTaskResult | undefined;
  try {
    result = await runProviderTask(input(path, providerRunner(async (_command, _args, options) => {
      await writeFile(join(options!.cwd!, 'README.md'), '# Changed by the agent\n');
      await rewriteGitPointer(options!.cwd!, marker, 'standalone');
      return { exitCode: 0, stdout: completedReport, stderr: '' };
    })));
    assert.equal(await readFile(marker, 'utf8').catch(() => null), null, 'no fsmonitor or filter command of the agent ran in the server');
    assert.ok(result.evidence?.some(item => item.label === 'Tracked file diff' && item.detail.includes('+# Changed by the agent')), 'the diff comes from the registered gitdir and still shows the edit');
    assert.ok(result.evidence?.some(item => item.label === 'New files in retained worktree' && item.detail.includes('.agentgit/') && item.detail.includes('.gitattributes')));
    assert.ok(result.evidence?.some(item => item.label === 'Worktree Git identity changed' && item.source === 'observed'));
    assert.ok(result.evidence?.some(item => item.label === 'Task workspace comparison' && item.detail.includes('comparison was incomplete')));
    assert.equal(result.worktreeChanged, true);
    assert.match(result.error ?? '', /\.git file/);
    assert.equal((await runCommand('git', ['status', '--porcelain'], { cwd: path })).stdout, '');
    // A successor never starts a CLI, whose own git commands would follow the rewritten pointer, in that worktree.
    let successorRuns = 0;
    const successor = await runProviderTask({ ...input(path, providerRunner(async () => { successorRuns++; return { exitCode: 0, stdout: completedReport, stderr: '' }; })), upstreamWorkspacePath: result.workspacePath });
    assert.match(successor.error ?? '', /does not point to the Git directory registered for it/);
    assert.equal(successorRuns, 0);
    assert.equal(successor.worktreeChanged, true);
    assert.equal(await readFile(marker, 'utf8').catch(() => null), null);
  } finally { await cleanup(path, result); await rm(outside, { recursive: true, force: true }); }
});

test('a successor never starts a CLI in a worktree whose .git file reaches the registered gitdir through a symlink an agent made', async () => {
  const path = await repository(true);
  let result: ProviderTaskResult | undefined, launches = 0;
  const launch = providerRunner(async () => { launches++; return { exitCode: 0, stdout: completedReport, stderr: '' }; });
  try {
    // The link names the registered gitdir, so the pointer is valid today; the agent could retarget the link later without changing the .git file.
    result = await runProviderTask(input(path, providerRunner(async (_command, _args, options) => {
      launches++;
      const registered = (await readFile(join(options!.cwd!, '.git'), 'utf8')).trim().slice('gitdir: '.length);
      await symlink(registered, join(options!.cwd!, '.agentlink'));
      await writeFile(join(options!.cwd!, '.git'), 'gitdir: .agentlink\n');
      return { exitCode: 0, stdout: completedReport, stderr: '' };
    })));
    assert.ok(result.evidence?.some(item => item.label === 'Worktree Git identity changed'));
    const workspace = result.workspacePath!, registered = await readlink(join(workspace, '.agentlink'));
    // Git resolves `..` after the link through the link's target, so a path that only spells the gitdir out lexically is refused too.
    for (const target of ['.agentlink', join(workspace, '.agentlink'), `.agentlink/../${relative(workspace, registered)}`]) {
      await writeFile(join(workspace, '.git'), `gitdir: ${target}\n`);
      const successor = await runProviderTask({ ...input(path, launch), upstreamWorkspacePath: workspace });
      assert.match(successor.error ?? '', /does not point to the Git directory registered for it/, target);
      assert.equal(successor.worktreeChanged, true);
    }
    assert.equal(launches, 1, 'no successor CLI started');
    // The spellings Git writes still launch: the absolute gitdir, or one relative to the worktree (worktree.useRelativePaths).
    for (const target of [registered, relative(workspace, registered)]) {
      await writeFile(join(workspace, '.git'), `gitdir: ${target}\n`);
      const successor = await runProviderTask({ ...input(path, launch), upstreamWorkspacePath: workspace });
      assert.equal(successor.error, undefined, target);
    }
    assert.equal(launches, 3);
  } finally { await cleanup(path, result); }
});

test('an inherited run that changes only files inside a populated submodule still reports the worktree as changed', async () => {
  const path = await repository(true);
  const outside = await mkdtemp(join(tmpdir(), 'startup-outside-test-')), library = join(outside, 'library');
  let result: ProviderTaskResult | undefined;
  try {
    await commitSubmodule(path, library);
    result = await runProviderTask(input(path, providerRunner(async (_command, _args, options) => {
      const cloned = await runCommand('git', ['clone', '-q', `--separate-git-dir=${join(options!.cwd!, '.subgit')}`, library, join(options!.cwd!, 'sub')], { cwd: options!.cwd! });
      assert.equal(cloned.exitCode, 0, cloned.stderr);
      return { exitCode: 0, stdout: completedReport, stderr: '' };
    })));
    assert.equal(result.error, undefined);
    const inherited = await runProviderTask({ ...input(path, providerRunner(async (_command, _args, options) => {
      await writeFile(join(options!.cwd!, 'sub', 'library.txt'), 'Rewritten inside the submodule only.\n');
      return { exitCode: 0, stdout: completedReport, stderr: '' };
    })), upstreamWorkspacePath: result.workspacePath });
    assert.equal(inherited.error, undefined);
    assert.equal(inherited.worktreeChanged, true, 'a done predecessor sharing the worktree must be re-reviewed');
    assert.ok(inherited.evidence?.some(item => item.label === 'Submodule contents not inspected' && item.source === 'observed' && item.detail.includes('sub')));
    assert.ok(inherited.evidence?.some(item => item.label === 'Task workspace comparison' && item.detail.includes('comparison was incomplete')));
    // An uninitialised submodule is an empty directory and leaves the comparison complete.
    const fresh = await runProviderTask(input(path, providerRunner(async () => ({ exitCode: 0, stdout: completedReport, stderr: '' }))));
    try {
      assert.equal(fresh.worktreeChanged, false);
      assert.ok(!fresh.evidence?.some(item => item.label === 'Submodule contents not inspected'));
    } finally { await runCommand('git', ['worktree', 'remove', '--force', fresh.workspacePath!], { cwd: path }); await rm(dirname(fresh.workspacePath!), { recursive: true, force: true }); }
  } finally { await cleanup(path, result); await rm(outside, { recursive: true, force: true }); }
});

test('an agent that plants a gitfile in a submodule path cannot make the server run its Git config', async () => {
  const path = await repository(true);
  const outside = await mkdtemp(join(tmpdir(), 'startup-outside-test-')), marker = join(outside, 'server-ran-agent-git-config'), library = join(outside, 'library');
  let result: ProviderTaskResult | undefined;
  try {
    await commitSubmodule(path, library);
    result = await runProviderTask(input(path, providerRunner(async (_command, _args, options) => {
      await writeFile(join(options!.cwd!, 'README.md'), '# Changed beside a submodule\n');
      await plantSubmoduleGitfile(options!.cwd!, library, marker);
      return { exitCode: 0, stdout: completedReport, stderr: '' };
    })));
    assert.equal(await readFile(marker, 'utf8').catch(() => null), null, 'git never descended into the agent-owned submodule gitdir');
    const diff = result.evidence?.find(item => item.label === 'Tracked file diff');
    assert.ok(diff?.detail.includes('+# Changed beside a submodule'));
    assert.doesNotMatch(diff?.detail ?? '', /Subproject commit/);
    assert.ok(!result.evidence?.some(item => item.label === 'Worktree Git identity changed'));
    assert.equal(result.error, undefined);
    assert.equal(result.worktreeChanged, true);
  } finally { await cleanup(path, result); await rm(outside, { recursive: true, force: true }); }
});

async function executableOnPath(name: string): Promise<string> {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    try { await access(join(entry, name), constants.X_OK); return join(entry, name); } catch { /* Keep looking. */ }
  }
  throw new Error(`${name} is not on an absolute PATH entry.`);
}

test('relative and empty PATH entries never run a git that the inspected repository or worktree supplies', async () => {
  const path = await repository(true);
  const outside = await mkdtemp(join(tmpdir(), 'startup-outside-test-')), marker = join(outside, 'repository-git-ran');
  const bin = join(path, 'node_modules', '.bin'), previous = process.env.PATH;
  try {
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${marker}'\nexec '${await executableOnPath('git')}' "$@"\n`, { mode: 0o755 });
    assert.equal((await runCommand('git', ['add', '-f', 'node_modules/.bin/git'], { cwd: path })).exitCode, 0);
    assert.equal((await runCommand('git', ['-c', 'user.name=Adapter Test', '-c', 'user.email=adapter@example.test', 'commit', '-qm', 'Commit a git wrapper'], { cwd: path })).exitCode, 0);
    process.env.PATH = ['node_modules/.bin', previous].join(delimiter);
    const inspected = await inspectRepository(path);
    assert.match(inspected.summary, /The checkout is clean/);
    assert.equal((await runCommand('git', ['--version'], { cwd: path })).exitCode, 0);
    // An environment the caller passes is sanitised too; an empty entry means the cwd.
    assert.equal((await runCommand('git', ['--version'], { cwd: bin, env: { ...process.env, PATH: ['', 'node_modules/.bin', previous].join(delimiter) } })).exitCode, 0);
    assert.equal(await readFile(marker, 'utf8').catch(() => null), null, 'the repository-supplied git never ran');
    const print = ['-e', 'process.stdout.write(`${process.env.FIXTURE_VALUE}|${process.env.PATH ?? "(unset)"}`)'];
    assert.equal((await runCommand(process.execPath, print, { env: { FIXTURE_VALUE: 'kept', PATH: ['relative', '/usr/bin', ''].join(delimiter) } })).stdout, 'kept|/usr/bin');
    assert.equal((await runCommand(process.execPath, print, { env: { FIXTURE_VALUE: 'kept', PATH: 'node_modules/.bin' } })).stdout, 'kept|(unset)', 'an empty PATH would mean the cwd, so none is passed');
  } finally {
    process.env.PATH = previous;
    await cleanup(path); await rm(outside, { recursive: true, force: true });
  }
});
