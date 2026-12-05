import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceStore, freshWorkspace } from '../server/store.ts';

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

// The tsx CLI (`tsx server/index.ts`) runs the server in a child and relays each signal it gets: when the child has not reported that signal
// within about 30 ms, it sends it again and, 30 ms later, SIGKILLs the child. A second Ctrl+C that lands while close() is in a long synchronous
// save of a large workspace therefore ended the server before close() had finished. Running the server in one process, with tsx as a loader
// only, leaves every signal to the server's own handlers. (`npm run dev:api` uses tsx watch, which force-kills on a repeated signal by design.)
test('npm start, npm run preview and npm run dev run the server with tsx as a loader, not under the tsx CLI and its signal relay', async () => {
  assert.equal(scripts.start, SERVER_COMMAND);
  assert.equal(scripts.preview, SERVER_COMMAND);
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
