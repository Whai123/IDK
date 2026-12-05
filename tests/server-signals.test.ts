import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../server/providers.ts';
import { WorkspaceStore, freshWorkspace } from '../server/store.ts';
import type { PersistedWorkspace } from '../server/store.ts';
import { task } from './helpers/engine-fixture.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address(); await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  if (!address || typeof address !== 'object') throw new Error('No free port.');
  return address.port;
}
async function until(check: () => boolean | Promise<boolean>, what: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) { if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what()}`); await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25)); }
}

const scripts = (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
const SERVER_COMMAND = 'node --import tsx server/index.ts';
const PILOT_COMMAND = 'node --import tsx scripts/local-pilot.ts';

// The tsx CLI (`tsx server/index.ts`) runs the server in a child and relays each signal it gets: when the child has not reported that signal
// within about 30 ms, it sends it again and, 30 ms later, SIGKILLs the child. A second Ctrl+C that lands while close() is in a long synchronous
// save of a large workspace therefore ended the server before close() had finished. Running the server in one process, with tsx as a loader
// only, leaves every signal to the server's own handlers. (`npm run dev:api` uses tsx watch, which force-kills on a repeated signal by design.)
// The local pilot also stops a provider job and records its result when it is signalled, so it runs the same way.
test('npm start, npm run preview, npm run dev and npm run pilot run with tsx as a loader, not under the tsx CLI and its signal relay', async () => {
  assert.equal(scripts.start, SERVER_COMMAND);
  assert.equal(scripts.preview, SERVER_COMMAND);
  assert.equal(scripts.pilot, PILOT_COMMAND);
  const dev = await readFile(join(root, 'scripts', 'dev.mjs'), 'utf8');
  assert.match(dev, /spawn\(process\.execPath, \['--import', 'tsx', 'server\/index\.ts'\]/);
  assert.doesNotMatch(dev, /tsx\/dist\/cli/);
});

// Starts the server with the command line that `npm start` runs, in a process group of its own, so a signal reaches the group as a terminal's
// signals do. PATH holds only an empty directory, so no native provider CLI can run.
async function startServer(t: TestContext) {
  const [command, ...args] = scripts.start.split(' ');
  assert.equal(command, 'node', 'npm start runs the server directly with node');
  const directory = await mkdtemp(join(tmpdir(), 'startup-signals-')), repo = join(directory, 'repo'), empty = join(directory, 'empty-path');
  await mkdir(repo); await mkdir(empty);
  // Continuous inspection gives the open workspace a schedule that only close() clears, so the saved nextCycleAt shows whether close() ran.
  const store = new WorkspaceStore(join(directory, 'state')), saved = freshWorkspace();
  saved.activeMode = 'live'; saved.live.company.repoPath = repo; saved.live.config.autoInspect = true; saved.live.config.cycleSeconds = 86_400;
  await store.save(saved);
  const port = await freePort(), { NODE_TEST_CONTEXT: _context, ...environment } = process.env;
  const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...environment, PATH: empty, STARTUP_PORT: String(port), STARTUP_STATE_DIR: store.directory } });
  let output = '', exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const exited = new Promise<void>((resolveExit) => child.on('exit', (code, signal) => { exit = { code, signal }; resolveExit(); }));
  t.after(async () => {
    // Signal exactly the group this test started, and only while its leader runs.
    if (!exit) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already gone. */ } await exited; }
    await rm(directory, { recursive: true, force: true });
  });
  await until(() => output.includes('Startup Workspace API:') || !!exit, () => `the server to listen\n${output}`);
  assert.match(output, /Startup Workspace API:/);
  const scheduled = async () => (await store.load()).live.runtime.nextCycleAt !== null;
  assert.equal(await scheduled(), true, 'precondition: the open workspace has an inspection scheduled');
  return { signal: (name: NodeJS.Signals) => process.kill(-child.pid!, name), port, scheduled, output: () => output, exit: () => exit, exited };
}

test('SIGHUP from a closed terminal still closes the workspace before the server exits', async (t) => {
  const server = await startServer(t);
  server.signal('SIGHUP');
  await until(() => !!server.exit(), () => `the server to exit after SIGHUP\n${server.output()}`);
  assert.deepEqual(server.exit(), { code: 0, signal: null }, 'the server handles SIGHUP and exits cleanly');
  assert.equal(await server.scheduled(), false, 'close() saved the workspace');
});

test('a repeated Ctrl+C reports that shutdown is in progress instead of exiting before the server has stopped', async (t) => {
  const server = await startServer(t);
  // A request still in progress keeps the stopping server running, as a slow client can, so the second signal arrives while it stops.
  // The server answers Expect: 100-continue once its handler runs, which then waits for the body.
  const pending = request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/actions', headers: { 'Content-Type': 'application/json', 'Content-Length': '64', Expect: '100-continue' } });
  pending.on('error', () => {});
  await new Promise<void>((resolveContinue) => { pending.on('continue', () => resolveContinue()); pending.flushHeaders(); });
  server.signal('SIGINT');
  await until(async () => !(await server.scheduled()) || !!server.exit(), () => `close() to save the workspace\n${server.output()}`);
  assert.equal(server.exit(), null, 'the in-progress request keeps the server running');
  server.signal('SIGINT');
  await until(() => /already in progress/.test(server.output()) || !!server.exit(), () => `the repeated signal to be reported\n${server.output()}`);
  assert.match(server.output(), /Shutdown is already in progress/);
  assert.equal(server.exit(), null, 'the repeated signal does not end the server early');
  pending.destroy();
  await server.exited;
  assert.deepEqual(server.exit(), { code: 0, signal: null }, 'the server exits cleanly once the request ends');
});

// A native provider CLI stand-in, installed as both `claude` and `codex`, so no real CLI or model can run. It reports a signed-in account. Its run
// ignores SIGTERM, starts a group member that ignores SIGTERM too, records both pids and keeps working, as a CLI and a command it started may.
// With STUB_HUNG_PIDS set, its account status check instead appends its pid to that file and hangs, as one waiting on the network or a keychain may.
const STUB_CLI = `#!/bin/sh
if [ -n "$STUB_HUNG_PIDS" ] && { [ "$1" = login ] || [ "$1" = auth ]; }; then echo $$ >> "$STUB_HUNG_PIDS"; exec sleep 30; fi
case "$1" in
  --version) echo "stub-cli 1.0"; exit 0;;
  login) echo "Logged in using a stub account" >&2; exit 0;;
  auth) echo '{"loggedIn":true}'; exit 0;;
  exec|-p) trap '' TERM; cat >/dev/null
    (while :; do sleep 0.1; done) </dev/null >/dev/null 2>&1 &
    echo "$$ $!" > "$STUB_PIDS.tmp" && mv "$STUB_PIDS.tmp" "$STUB_PIDS"
    while :; do sleep 0.1; done;;
esac
exit 1
`;
async function stubProviders(directory: string, { hangStatus = false } = {}) {
  const bin = join(directory, 'bin'), pids = join(directory, 'stub.pids'), hungPids = join(directory, 'hung.pids');
  await mkdir(bin);
  for (const name of ['claude', 'codex']) await writeFile(join(bin, name), STUB_CLI, { mode: 0o755 });
  const running = async () => { const [cli, member] = (await readFile(pids, 'utf8').catch(() => '')).trim().split(' ').map(Number); return cli && member ? { cli, member } : null; };
  const hung = async () => (await readFile(hungPids, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number);
  return { env: { PATH: [bin, process.env.PATH].join(delimiter), STUB_PIDS: pids, ...(hangStatus ? { STUB_HUNG_PIDS: hungPids } : {}) }, running, hung };
}
// The processes still running shortly after the parent exited. A killed orphan can stay a zombie when no init reaps it. This polls well within
// runCommand's 1 s SIGKILL escalation, which an exited process can no longer fire.
async function runningSoonAfter(pids: number[]): Promise<string[]> {
  const states = async () => Promise.all(pids.map(async (pid) => (await runCommand('ps', ['-o', 'stat=', '-p', String(pid)], { timeoutMs: 5000 })).stdout.trim()));
  let current = await states(); const deadline = Date.now() + 300;
  while (current.some((state) => state && !state.startsWith('Z')) && Date.now() < deadline) current = await states();
  return current.filter((state) => state && !state.startsWith('Z'));
}
async function committedRepository(repo: string, files: Record<string, string>): Promise<void> {
  await mkdir(repo);
  for (const [name, content] of Object.entries(files)) await writeFile(join(repo, name), content);
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Signal Test', '-c', 'user.email=signals@example.invalid', 'commit', '-qm', 'Fixture']]) {
    const result = await runCommand('git', args, { cwd: repo });
    assert.equal(result.exitCode, 0, result.stderr);
  }
}
// Runs `node <args>` in a process group of its own and collects its output. stop() signals exactly that group, and only while its leader runs.
function spawnGroup(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { NODE_TEST_CONTEXT: _context, ...environment } = process.env;
  const child = spawn(process.execPath, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...environment, ...env } });
  let output = '', exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const exited = new Promise<void>((resolveExit) => child.on('exit', (code, signal) => { exit = { code, signal }; resolveExit(); }));
  const stop = async () => { if (!exit) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already gone. */ } await exited; } };
  return { signal: (name: NodeJS.Signals) => process.kill(-child.pid!, name), output: () => output, exit: () => exit, exited, stop };
}
interface StubRun { group?: ReturnType<typeof spawnGroup>; stubs?: { cli: number; member: number } | null; stubsStopped?: boolean; hung?: () => Promise<number[]> }
// After a test whose stub CLI may have started: stops the process group the test started, then the stub's group (its id is the CLI's pid) unless
// the test saw both stub processes stopped, and the group of each hung status check, then removes the directory, which also holds the provider
// worktrees through TMPDIR.
function cleanup(t: TestContext, directory: string, run: StubRun): void {
  t.after(async () => {
    await run.group?.stop();
    if (run.stubs && !run.stubsStopped) { try { process.kill(-run.stubs.cli, 'SIGKILL'); } catch { /* Already gone. */ } }
    for (const pid of await run.hung?.() ?? []) { try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ } }
    await rm(directory, { recursive: true, force: true });
  });
}
// `npm run pilot` with these arguments as node arguments. The pilot runs in the founder's checkout, here a fixture repository; tsx and the script
// still come from this project.
function pilotArgs(...extra: string[]): string[] {
  const [command, ...args] = scripts.pilot.split(' ');
  assert.equal(command, 'node', 'npm run pilot runs the pilot directly with node');
  return [...args.map((argument) => argument === 'tsx' ? import.meta.resolve('tsx') : argument.endsWith('.ts') ? join(root, argument) : argument), ...extra];
}

test('a shutdown save that fails ends the server with exit code 1 only after the provider job and its SIGTERM-ignoring group are stopped', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'startup-signals-')), repo = join(directory, 'repo'), run: StubRun = {};
  cleanup(t, directory, run);
  const stub = await stubProviders(directory);
  await committedRepository(repo, { 'README.md': 'A fixture for a provider job stopped by a signal.\n' });
  const store = new WorkspaceStore(join(directory, 'state')), saved = freshWorkspace();
  saved.activeMode = 'live'; saved.live.company.repoPath = repo; saved.live.company.mission = 'Make one useful developer product.'; saved.live.config.allowProviderRuns = true;
  saved.live.tasks = [task('provider-job', { status: 'queued', departmentId: 'engineering', agentId: 'agent-engineer' })];
  await store.save(saved);
  const [command, ...args] = scripts.start.split(' ');
  assert.equal(command, 'node', 'npm start runs the server directly with node');
  const server = run.group = spawnGroup(args, root, { ...stub.env, TMPDIR: directory, STARTUP_PORT: String(await freePort()), STARTUP_STATE_DIR: store.directory });
  await until(async () => !!(run.stubs = await stub.running()) || !!server.exit(), () => `the provider job to start\n${server.output()}`);
  assert.ok(run.stubs, 'the provider CLI stand-in started');
  // The disk fills up while the job runs: the state directory is now a regular file, so close()'s save fails.
  await rename(store.directory, `${store.directory}.saved`); await writeFile(store.directory, '');
  server.signal('SIGINT');
  await until(() => !!server.exit(), () => `the server to exit\n${server.output()}`);
  const running = await runningSoonAfter([run.stubs.cli, run.stubs.member]);
  run.stubsStopped = running.length === 0;
  assert.deepEqual(running, [], 'the provider CLI and its group member were stopped before the server exited');
  assert.deepEqual(server.exit(), { code: 1, signal: null }, 'the failed save is reported with exit code 1');
  assert.match(server.output(), /The workspace could not be saved on shutdown/);
});

test('a repeated Ctrl+C lets the local pilot stop its provider job and record its result before it exits', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'startup-pilot-signals-')), repo = join(directory, 'repo'), codexHome = join(directory, 'codex-home'), run: StubRun = {};
  cleanup(t, directory, run);
  const stub = await stubProviders(directory);
  await mkdir(codexHome);
  await committedRepository(repo, { '.gitignore': '.startup-os/\n', 'README.md': 'A fixture for a local pilot stopped by a signal.\n' });
  const pilot = run.group = spawnGroup(pilotArgs('--run'), repo, { ...stub.env, TMPDIR: directory, CODEX_HOME: codexHome });
  await until(async () => !!(run.stubs = await stub.running()) || !!pilot.exit(), () => `the Engineering job to start\n${pilot.output()}`);
  assert.ok(run.stubs, 'the provider CLI stand-in started');
  const stateDirectory = /Isolated saved state: (.+)/.exec(pilot.output())?.[1];
  assert.ok(stateDirectory, pilot.output());
  const saved = async () => JSON.parse(await readFile(join(stateDirectory, 'workspace.json'), 'utf8')) as PersistedWorkspace;
  pilot.signal('SIGINT');
  // The first Ctrl+C has been handled once native execution is saved as disabled. The CLI ignores SIGTERM, so stopping it takes over 1 s more.
  await until(async () => !(await saved()).live.config.allowProviderRuns || !!pilot.exit(), () => `the pilot to disable native execution\n${pilot.output()}`);
  assert.equal(pilot.exit(), null, 'the pilot is still stopping its provider job');
  pilot.signal('SIGINT');
  await until(() => !!pilot.exit(), () => `the pilot to exit\n${pilot.output()}`);
  const running = await runningSoonAfter([run.stubs.cli, run.stubs.member]);
  run.stubsStopped = running.length === 0;
  assert.deepEqual(running, [], 'the provider CLI and its group member were stopped before the pilot exited');
  assert.deepEqual(pilot.exit(), { code: 1, signal: null }, 'an interrupted pilot exits with code 1, not by the signal');
  assert.match(pilot.output(), /already stopping/);
  assert.match(pilot.output(), /Pilot stopped: interrupted/);
  const result = JSON.parse(await readFile(join(stateDirectory, 'pilot-result.json'), 'utf8')) as { outcome: string };
  assert.equal(result.outcome, 'interrupted');
});

// Until a run has passed readiness, the pilot has created no state and cannot have started a provider job, and its readiness checks do not stop on
// Ctrl+C. A repeated Ctrl+C therefore ends it at once, by the signal, rather than leaving it to wait out a status check that hangs (8 s here).
for (const mode of [[], ['--run']]) {
  test(`a repeated Ctrl+C during the readiness checks of npm run pilot${mode.length ? ' -- --run' : ''} ends the pilot at once`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'startup-pilot-readiness-')), repo = join(directory, 'repo'), codexHome = join(directory, 'codex-home'), run: StubRun = {};
    cleanup(t, directory, run);
    const stub = await stubProviders(directory, { hangStatus: true });
    run.hung = stub.hung;
    await mkdir(codexHome);
    await committedRepository(repo, { '.gitignore': '.startup-os/\n', 'README.md': 'A fixture for a local pilot stopped during readiness.\n' });
    const pilot = run.group = spawnGroup(pilotArgs(...mode), repo, { ...stub.env, TMPDIR: directory, CODEX_HOME: codexHome });
    await until(async () => (await stub.hung()).length === 2 || !!pilot.exit(), () => `both account status checks to start\n${pilot.output()}`);
    assert.equal(pilot.exit(), null, pilot.output());
    pilot.signal('SIGINT');
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 300));
    const pressed = Date.now();
    // In the same tick as the check, so the pilot cannot have been reaped in between and its group still exists.
    if (!pilot.exit()) pilot.signal('SIGINT');
    await until(() => !!pilot.exit(), () => `the pilot to exit\n${pilot.output()}`);
    const elapsed = Date.now() - pressed;
    assert.ok(elapsed < 4000, `the pilot ended ${elapsed} ms after the second Ctrl+C, not at once\n${pilot.output()}`);
    assert.deepEqual(pilot.exit(), { code: null, signal: 'SIGINT' }, pilot.output());
    assert.doesNotMatch(pilot.output(), /already stopping|BLOCKED|Isolated saved state/);
    assert.equal(await access(join(repo, '.startup-os')).then(() => true, () => false), false, 'the pilot created no state');
  });
}
