import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import type { Agent, Decision, Evidence, Message, ProviderId, ProviderStatus, Task } from '../src/lib/types.ts';
import { PROVIDER_IDS } from '../src/lib/provider-labels.ts';

export interface CommandInput {
  cwd?: string;
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  outputLimitBytes?: number;
  /** The child's environment; the server's own by default. Its PATH is sanitised either way. */
  env?: NodeJS.ProcessEnv;
  /** Resolve only once nothing is left running in the command's process group: what the command leaves there is SIGTERMed when it exits and
   * SIGKILLed 1 s later. For a command whose effects are inspected as soon as it resolves, such as a provider CLI in a task worktree. */
  settleGroup?: boolean;
  /** POSIX only: start the command only if `cwd` is, as it starts, the physical path of the directory it names (no symlink anywhere in it), and keep
   * the command in that directory whatever is later renamed or planted at the path. Spawning resolves `cwd` again, so a path checked earlier can by
   * then lead through a symlink that another process planted. A command refused this way never starts, and its result has `cwdChanged`. */
  exactCwd?: boolean;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  interrupted?: boolean;
  timedOut?: boolean;
  truncated?: boolean;
  /** With exactCwd: `cwd` no longer led straight to its directory when the command was to start, so the command was not run. */
  cwdChanged?: boolean;
}

export type CommandRunner = (command: string, args: string[], options?: CommandInput) => Promise<CommandResult>;

/**
 * On Windows, spawn (libuv's search_path, like cmd.exe) looks for <name>.com and <name>.exe in the child's cwd, which is the inspected repository or
 * a task worktree, before it searches PATH, unless NoDefaultCurrentDirectoryInExePath is set in the spawning process's own environment. A git.exe,
 * codex.exe or claude.exe that a repository commits or an agent writes there would otherwise run. Sets that variable in env on win32 only.
 */
export function disableCwdExecutableSearch(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env;
  // Windows names are case-insensitive; keep one spelling so a copied environment cannot pass an empty duplicate that would win.
  for (const key of Object.keys(env).filter(name => name.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH' && name !== 'NoDefaultCurrentDirectoryInExePath')) delete env[key];
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}
// Every spawn goes through this module (runCommand), so set it in the server's or pilot's own environment, which libuv reads, before any spawn.
disableCwdExecutableSearch(process.env);

/**
 * The child's environment with only absolute, non-empty PATH entries. Spawn searches PATH after changing into cwd, which is the inspected repository
 * or a task worktree, so a relative entry (such as node_modules/.bin) or an empty one (the cwd itself) would run a git or CLI that the repository supplies.
 * On Windows it also carries NoDefaultCurrentDirectoryInExePath, even when the caller's env lacks it, so the child's own bare-name spawns skip its cwd too.
 */
function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of Object.keys(result).filter(name => name.toUpperCase() === 'PATH')) {
    const entries = (result[key] ?? '').split(delimiter).filter(entry => entry && isAbsolute(entry));
    // An empty PATH would mean the cwd again; without one, the system's default search path applies.
    if (entries.length) result[key] = entries.join(delimiter); else delete result[key];
  }
  return disableCwdExecutableSearch(result);
}

// How long a command whose process has exited still waits for output, in case something it left behind holds its pipes open.
const EXIT_OUTPUT_GRACE_MS = 250;

// For exactCwd, a POSIX shell changes into the directory itself and execs the command (same process, same group) only if the directory it reached has
// exactly the given physical path. A process keeps its working directory across renames, so a symlink planted at the path afterwards cannot move the
// command. A refusal exits with this status and message; a command that happened to exit the same way would be reported as not started.
const CWD_CHANGED_STATUS = 86, CWD_CHANGED_MESSAGE = 'startup-workspace: the working directory path changed before the command started';
const EXACT_CWD_SCRIPT = `cd -P -- "$1" 2>/dev/null && [ "$(pwd -P 2>/dev/null)" = "$1" ] || { echo '${CWD_CHANGED_MESSAGE}' >&2; exit ${CWD_CHANGED_STATUS}; }; shift; exec "$@"`;

// Process groups sent SIGTERM, by group id, with the timer that SIGKILLs them 1 s later. The timers are unref'd, so a server or pilot that is
// shutting down calls settleProviderKills() rather than exiting before they fire.
const pendingGroupKills = new Map<number, ReturnType<typeof setTimeout>>();

function killGroup(pgid: number): void {
  clearTimeout(pendingGroupKills.get(pgid));
  pendingGroupKills.delete(pgid);
  try { process.kill(-pgid, 'SIGKILL'); } catch { /* The whole group has exited. */ }
}

/** SIGKILLs every process group runCommand sent SIGTERM whose 1 s escalation is still pending, at once. Await it before the process exits. */
export async function settleProviderKills(): Promise<void> {
  for (const pgid of [...pendingGroupKills.keys()]) killGroup(pgid);
}

// Signal 0 also finds a zombie, and an orphan stays one when no init reaps it (some containers' init never does).
function groupExists(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

// For settleGroup: waits for the group SIGTERMed when its leader exited to empty, and SIGKILLs it 1 s after that exit. A SIGKILLed process starts no
// further system call, so as a zombie may never be reaped, this then waits only briefly for the group to empty.
async function settleGroup(pgid: number): Promise<void> {
  const deadline = Date.now() + 1000;
  while (groupExists(pgid)) {
    if (Date.now() >= deadline) {
      killGroup(pgid);
      const killedBy = Date.now() + EXIT_OUTPUT_GRACE_MS;
      while (groupExists(pgid) && Date.now() < killedBy) await delay(20);
      return;
    }
    await delay(20);
  }
  // The group is empty, so a pending SIGKILL could only reach a new group that reused its id.
  clearTimeout(pendingGroupKills.get(pgid)); pendingGroupKills.delete(pgid);
}

/** Native processes only: no shell interpolation, bounded output, and cancellable process groups. */
export const runCommand: CommandRunner = (command, args, options = {}) => new Promise((resolve, reject) => {
  if (options.signal?.aborted) {
    resolve({ exitCode: null, stdout: '', stderr: '', interrupted: true });
    return;
  }
  const limit = options.outputLimitBytes ?? 4 * 1024 * 1024;
  // On POSIX the child leads a new process group whose id is its pid. That group is the only one this ever signals.
  const grouped = process.platform !== 'win32';
  const exact = grouped && options.exactCwd === true && options.cwd !== undefined;
  const [file, argv] = exact ? ['/bin/sh', ['-c', EXACT_CWD_SCRIPT, 'sh', options.cwd!, command, ...args]] : [command, args];
  const child = spawn(file, argv, { cwd: options.cwd, env: childEnvironment(options.env), shell: false, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] });
  // One decoder per stream keeps a multi-byte character that straddles two pipe reads intact.
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  let stdout = '', stderr = '', bytes = 0, interrupted = false, timedOut = false, truncated = false, exitCode: number | null = null, settled = false;
  let closed = false, groupDone = !(grouped && options.settleGroup);
  let killTimer: ReturnType<typeof setTimeout> | undefined, graceTimer: ReturnType<typeof setTimeout> | undefined;
  const kill = () => {
    if (grouped && child.pid) {
      const pgid = child.pid;
      try { process.kill(-pgid, 'SIGTERM'); } catch { return; /* Nothing is left in the group. */ }
      if (!pendingGroupKills.has(pgid)) {
        const timer = setTimeout(() => killGroup(pgid), 1000);
        timer.unref(); pendingGroupKills.set(pgid, timer);
      }
    } else {
      child.kill('SIGTERM');
      if (!killTimer) { killTimer = setTimeout(() => child.kill('SIGKILL'), 1000); killTimer.unref(); }
    }
  };
  const collect = (channel: 'stdout' | 'stderr', chunk: Buffer) => {
    const available = Math.max(0, limit - bytes);
    const piece = decoders[channel].write(chunk.subarray(0, available));
    bytes += Math.min(chunk.length, available);
    if (channel === 'stdout') stdout += piece; else stderr += piece;
    if (chunk.length > available) { truncated = true; kill(); }
  };
  child.stdout.on('data', (chunk: Buffer) => collect('stdout', chunk));
  child.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk));
  const abort = () => { interrupted = true; kill(); };
  options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs ?? 120_000);
  timeout.unref();
  // cleanup never cancels a pending group kill: descendants can outlive the CLI, whatever its exit.
  const cleanup = () => {
    settled = true;
    clearTimeout(timeout); clearTimeout(graceTimer);
    options.signal?.removeEventListener('abort', abort);
  };
  const finish = () => {
    if (settled) return;
    cleanup();
    // A cut at the output cap can end inside a character; keep whole characters only, so the result stays within the byte cap.
    if (!truncated) { stdout += decoders.stdout.end(); stderr += decoders.stderr.end(); }
    const cwdChanged = exact && exitCode === CWD_CHANGED_STATUS && !stdout && stderr === `${CWD_CHANGED_MESSAGE}\n`;
    resolve({ exitCode, stdout, stderr, interrupted, timedOut, truncated, ...(cwdChanged ? { cwdChanged } : {}) });
  };
  child.on('error', error => { if (settled) return; cleanup(); reject(error); });
  child.on('exit', code => {
    exitCode = code;
    // Whatever the CLI left in its group, such as a backgrounded writer or server, must not keep running or changing the worktree after this
    // command's evidence is recorded: SIGTERM it now and SIGKILL it 1 s later, on every exit. With settleGroup, the result also waits for that.
    if (grouped) kill();
    const drain = () => {
      if (settled) return;
      groupDone = true;
      if (closed) { finish(); return; }
      // Something outside the group can still hold the pipes open. Read for a short grace period (and one more poll), then stop reading.
      graceTimer = setTimeout(() => setImmediate(() => { child.stdout.destroy(); child.stderr.destroy(); finish(); }), EXIT_OUTPUT_GRACE_MS);
    };
    // Until the group is settled, a member could still change what the caller inspects once this resolves.
    if (groupDone) drain(); else void settleGroup(child.pid!).then(drain);
  });
  child.on('close', code => { exitCode = code; closed = true; if (groupDone) finish(); });
  child.stdin.on('error', () => { /* The process may exit before consuming its prompt. */ });
  child.stdin.end(options.input ?? '');
});

/** A path git printed on its own line, such as rev-parse output. Only the newline git appends is removed: a directory name can end in whitespace. */
export function gitPath(stdout: string): string {
  return stdout.replace(/\r?\n$/, '');
}

function missingPath(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

// Only a spawn ENOENT (or an injected runner's ENOENT without a syscall) is a missing executable; filesystem errors name their own syscall, such as realpath or mkdtemp. Node also reports a missing spawn cwd as spawn ENOENT, which withCwdCheck separates.
function missingExecutable(error: unknown): boolean {
  return missingPath(error) && String(error.syscall ?? 'spawn').startsWith('spawn');
}

class MissingDirectoryError extends Error {
  constructor(readonly path: string) { super(`Directory does not exist: ${path}`); }
}

/** On a spawn ENOENT, checks the cwd so a deleted directory is not reported as a missing executable. */
function withCwdCheck(runner: CommandRunner): CommandRunner {
  return async (command, args, options) => {
    try { return await runner(command, args, options); } catch (error) {
      if (missingExecutable(error) && options?.cwd && await stat(options.cwd).then(() => false, (statError: unknown) => missingPath(statError))) throw new MissingDirectoryError(options.cwd);
      throw error;
    }
  };
}

// Native CLI arguments per provider. Keyed by ProviderId so a new provider fails type-checking until it is wired up here.
const AUTH_STATUS_ARGS: Record<ProviderId, string[]> = { codex: ['login', 'status'], claude: ['auth', 'status', '--json'] };
const RUN_ARGS: Record<ProviderId, string[]> = {
  codex: ['exec', '--json', '--sandbox', 'workspace-write', '--color', 'never', '-'],
  // The worktree is a checkout of the repository, so only the founder's user settings load: hooks, permission rules and MCP servers committed in
  // .claude/settings.json or .mcp.json would otherwise run outside any sandbox. MCP servers come only from --mcp-config, which is never passed.
  claude: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--setting-sources', 'user', '--strict-mcp-config'],
};

async function checkProvider(id: ProviderId, runner: CommandRunner): Promise<ProviderStatus> {
  const checkedAt = new Date().toISOString();
  try {
    const version = await runner(id, ['--version'], { timeoutMs: 5000, outputLimitBytes: 8192 });
    if (version.exitCode !== 0) return { id, installed: true, authenticated: null, detail: 'CLI exists, but its version check failed. Check the installation on this server.', checkedAt };
  } catch (error) {
    return { id, installed: !missingExecutable(error), authenticated: null, detail: missingExecutable(error) ? 'CLI is not installed on this server.' : 'Could not inspect the CLI installation.', checkedAt };
  }
  try {
    const status = await runner(id, AUTH_STATUS_ARGS[id], { timeoutMs: 8000, outputLimitBytes: 16_384 });
    if (status.timedOut || status.truncated || status.interrupted) return { id, installed: true, authenticated: null, detail: 'Native authentication status check did not finish.', checkedAt };
    let authenticated: boolean | null = null;
    if (id === 'codex') {
      const output = `${status.stdout}\n${status.stderr}`;
      if (/not logged in|not authenticated/i.test(output)) authenticated = false;
      else if (status.exitCode === 0 && /logged in/i.test(output)) authenticated = true;
    } else {
      try {
        const parsed = JSON.parse(status.stdout) as { loggedIn?: unknown; authenticated?: unknown };
        if (typeof parsed.loggedIn === 'boolean') authenticated = parsed.loggedIn;
        else if (typeof parsed.authenticated === 'boolean') authenticated = parsed.authenticated;
        if (authenticated === true && status.exitCode !== 0) authenticated = null;
      } catch { /* Unsupported auth-status versions remain unknown. */ }
    }
    // Native status output can include account identifiers or key metadata. Never return it.
    return { id, installed: true, authenticated, detail: authenticated === true ? 'Native CLI reports an authenticated account on this server.' : authenticated === false ? 'Sign in using the native CLI on this server.' : 'CLI is installed; authentication could not be confirmed using its native status command.', checkedAt };
  } catch {
    return { id, installed: true, authenticated: null, detail: 'CLI is installed; native authentication status is unavailable.', checkedAt };
  }
}

export async function checkProviders(runner: CommandRunner = runCommand): Promise<ProviderStatus[]> {
  return Promise.all(PROVIDER_IDS.map(id => checkProvider(id, runner)));
}

export interface ProviderTaskInput {
  provider: ProviderId;
  repoPath: string;
  task: Pick<Task, 'id' | 'title' | 'description'>;
  agent: Pick<Agent, 'name' | 'role' | 'departmentId'>;
  mission: string;
  messages: Message[];
  decisions?: Array<Pick<Decision, 'id' | 'title' | 'answer' | 'departmentId' | 'taskIds' | 'answeredAt'>>;
  signal?: AbortSignal;
  timeoutMs?: number;
  outputLimitBytes?: number;
  commandRunner?: CommandRunner;
  /** Caller supplies only an accepted predecessor or a direction-resolved continuation, serially. */
  upstreamWorkspacePath?: string;
  /** The registered gitdir recorded with upstreamWorkspacePath (a run's workspaceGitDir), when there is one: the inherited worktree must still be registered there. */
  upstreamGitDir?: string;
  /**
   * Called with the worktree this run adopted (fresh once Git has created it, or the validated inherited one) and the gitdir registered for it, and
   * awaited before the native CLI starts, so the caller can save them: an unclean server stop while the CLI runs then cannot lose the worktree it
   * edits. A rejection ends the run before launch, as a runner failure that reports the worktree, unchanged.
   */
  onWorkspace?: (workspacePath: string, gitDir: string) => void | Promise<void>;
}

export interface ProviderTaskResult extends CommandResult {
  workspacePath?: string;
  /** The gitdir registered for workspacePath (`<common>/worktrees/<id>`) in the connected repository, when the run confirmed it. */
  workspaceGitDir?: string;
  evidence?: Evidence[];
  error?: string;
  directionRequest?: { question: string; options?: Array<{ id: string; label: string; description: string }>; recommendationId?: string };
  blockedReason?: string;
  /** Includes tracked diffs and untracked file metadata; true also means comparison was incomplete. False when the run reports a worktree it adopted but ended before its native CLI started there. */
  worktreeChanged?: boolean;
  /** worktreeChanged is true only because the before/after comparison was incomplete, or never made after the CLI started, with no change observed. */
  comparisonIncomplete?: boolean;
  /** The upstreamWorkspacePath worktree does not exist, so a caller can stop offering it. */
  upstreamMissing?: boolean;
}

function evidence(label: string, detail: string, kind: Evidence['kind'], source: Evidence['source'] = 'observed'): Evidence {
  return { id: randomUUID(), label, detail, kind, source, recordedAt: new Date().toISOString() };
}

function promptFor(input: ProviderTaskInput): string {
  const context = input.messages.slice(-20).map(message => `${message.role}: ${message.text.slice(0, 2000)}`).join('\n');
  const resolved = (input.decisions ?? []).filter(decision => typeof decision.answer === 'string' && decision.answer.trim());
  const relevance = (decision: typeof resolved[number]) => decision.taskIds.includes(input.task.id) ? 3 : decision.departmentId === input.agent.departmentId ? 2 : decision.departmentId === 'product' ? 1 : 0;
  const ordered = resolved.slice().sort((left, right) => relevance(right) - relevance(left));
  const canonical: string[] = [];
  let remainingCharacters = 20_000;
  for (const decision of ordered) {
    const answer = decision.answer!;
    const entry = JSON.stringify({
      id: decision.id.slice(0, 100), title: decision.title.slice(0, 1000), department: decision.departmentId,
      answeredAt: decision.answeredAt,
      answer: answer.length > 4000 ? `${answer.slice(0, 4000)} [Answer excerpt truncated; ask for missing detail if it changes the direction.]` : answer,
    });
    if (entry.length + 1 > remainingCharacters) continue;
    canonical.push(entry);
    remainingCharacters -= entry.length + 1;
  }
  const decisionContext = canonical.length ? `${canonical.join('\n')}\nIncluded ${canonical.length} of ${resolved.length} resolved decisions in this bounded prompt; task-linked, current-department and product decisions take priority. Omitted decisions still exist outside this prompt; ask for missing direction rather than assuming no decision was made.` : '(No resolved founder decisions were supplied separately.)';
  return `You are ${input.agent.name}, acting as ${input.agent.role} in ${input.agent.departmentId}.
Company mission: ${input.mission.slice(0, 6000)}
Task: ${input.task.title.slice(0, 1000)}
Task scope: ${input.task.description.slice(0, 8000)}
Resolved founder decisions (canonical memory):
${decisionContext}
Recent founder and team conversation (bounded):
${context || '(No recent conversation supplied.)'}

Work only on this assigned task in the current isolated Git worktree. Follow repository instructions. Stay within the founder's recorded direction; if missing or conflicting direction prevents this task, explain the question instead of choosing a new product direction. Do not publish, contact customers, spend money, deploy, or alter accounts. Product and marketing work must be drafts grounded in available evidence, never invented customer research or metrics. Do not read credential files or expose secrets. Do not bypass permission or sandbox controls. Do not install dependencies without an explicitly recorded instruction permitting that installation. Prefer existing tools and provide any blocked setup commands for founder review. Do not commit or merge your changes. Describe the files changed, commands actually run and their results, and remaining limitations. An agent report alone is not proof that tests passed.

Your final assistant message must be a JSON object with this shape:
{"status":"completed"|"needs_direction"|"blocked","summary":"What you actually delivered or what prevents progress","question":"Only when founder direction is required","options":[{"id":"short-id","label":"Short option","description":"Tradeoff"}],"recommendationId":"An offered option id, if appropriate"}
For needs_direction, give one specific question and, when useful, 2-3 mutually exclusive options. For blocked, report the concrete missing capability or prerequisite. Omit question, options and recommendationId when they do not apply. Do not claim successful tests without having run them.`;
}

function finalReport(stdout: string, provider: ProviderId): { status: 'completed' | 'needs_direction' | 'blocked'; summary: string; directionRequest?: ProviderTaskResult['directionRequest']; invalidDirection?: boolean } | null {
  let assistantText: string | null = null;
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: string; is_error?: boolean; result?: unknown; item?: { type?: string; text?: unknown } };
      if (provider === 'codex' && event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') assistantText = event.item.text;
      if (provider === 'claude' && event.type === 'result' && event.is_error !== true && typeof event.result === 'string') assistantText = event.result;
    } catch { /* Only native assistant-message envelopes count as a final report. */ }
  }
  if (!assistantText) return null;
  try {
    const text = assistantText.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```$/, '');
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || !['completed', 'needs_direction', 'blocked'].includes(String(parsed.status))) return null;
    const validSummary = typeof parsed.summary === 'string' && !!parsed.summary.trim();
    if (!validSummary && parsed.status !== 'needs_direction') return null;
    const report: NonNullable<ReturnType<typeof finalReport>> = { status: parsed.status as 'completed' | 'needs_direction' | 'blocked', summary: validSummary ? (parsed.summary as string).slice(0, 8000) : '[No valid summary supplied.]' };
    if (report.status === 'needs_direction' && validSummary && typeof parsed.question === 'string' && parsed.question.trim() && parsed.question.length <= 2000) {
      const request: NonNullable<ProviderTaskResult['directionRequest']> = { question: parsed.question.trim() };
      if (Array.isArray(parsed.options) && parsed.options.length >= 2 && parsed.options.length <= 5) {
        const options = parsed.options as Array<Record<string, unknown>>;
        if (options.every(option => option && typeof option.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(option.id) && typeof option.label === 'string' && option.label.trim() && option.label.length <= 200 && typeof option.description === 'string' && option.description.length <= 1000) && new Set(options.map(option => option.id)).size === options.length) {
          request.options = options as Array<{ id: string; label: string; description: string }>;
          if (typeof parsed.recommendationId === 'string' && request.options.some(option => option.id === parsed.recommendationId)) request.recommendationId = parsed.recommendationId;
        }
      }
      report.directionRequest = request;
    } else if (report.status === 'needs_direction') report.invalidDirection = true;
    return report;
  } catch { return null; }
}

const MAX_COMMAND_EVIDENCE = 50;
const MAX_FAILED_COMMAND_EVIDENCE = 20;

function commandEvidence(stdout: string): Evidence[] {
  const commands: Array<{ exitCode: number; detail: string }> = [];
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: string; item?: { type?: string; command?: unknown; exit_code?: unknown; aggregated_output?: unknown } };
      if (event.type !== 'item.completed' || event.item?.type !== 'command_execution' || typeof event.item.exit_code !== 'number') continue;
      const command = typeof event.item.command === 'string' ? event.item.command.slice(0, 2000) : 'Native CLI command';
      const output = typeof event.item.aggregated_output === 'string' ? event.item.aggregated_output.slice(0, 8000) : '';
      commands.push({ exitCode: event.item.exit_code, detail: `${command}\nExit code: ${event.item.exit_code}\n${output}` });
    } catch { /* Non-JSON and incomplete events are only retained as agent output. */ }
  }
  // A long session's verification commands come last, so keep the latest failures, then the latest commands, in their original order.
  const kept = new Set<number>();
  for (let index = commands.length - 1; index >= 0 && kept.size < MAX_FAILED_COMMAND_EVIDENCE; index--) if (commands[index].exitCode !== 0) kept.add(index);
  for (let index = commands.length - 1; index >= 0 && kept.size < MAX_COMMAND_EVIDENCE; index--) kept.add(index);
  const result = commands.flatMap((command, index) => kept.has(index) ? [evidence(`Command exited ${command.exitCode}`, command.detail, 'command')] : []);
  if (kept.size < commands.length) result.push(evidence('Command events omitted', `${commands.length - kept.size} of ${commands.length} command events omitted from this list; the latest failures and the latest commands were kept. The native job output in the task artifact, which is also bounded, may show the rest.`, 'command'));
  return result;
}

/** Exited 0, or was stopped by runCommand's own output cap (exit code null, truncated), so its output is a usable partial result. */
export function completeOrCapped(result: CommandResult): boolean {
  return !result.timedOut && !result.interrupted && (result.exitCode === 0 || (!!result.truncated && result.exitCode === null));
}

// A small regular file (never a symlink), or null.
async function smallFile(path: string, maxBytes = 4096): Promise<string | null> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const info = await handle.stat();
    return info.isFile() && info.size <= maxBytes ? await handle.readFile('utf8') : null;
  } catch { return null; } finally { await handle.close(); }
}

/**
 * The gitdir Git registered for `workspace` in the connected repository's common dir: `<common>/worktrees/<id>`, whose `gitdir` file names
 * `<workspace>/.git`. It is found from the repository's side only, so nothing in the worktree (its own `.git` file included) can choose it.
 * Null unless exactly one registration names the canonical `workspace`.
 */
export async function registeredGitDir(commonDir: string, workspace: string): Promise<string | null> {
  const admin = join(commonDir, 'worktrees'), matches: string[] = [];
  for (const entry of await readdir(admin, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const gitDir = join(admin, entry.name), recorded = (await smallFile(join(gitDir, 'gitdir')))?.trim();
    if (!recorded) continue;
    // Git records an absolute path, or one relative to the gitdir (worktree.useRelativePaths).
    const pointer = resolve(gitDir, recorded);
    if (basename(pointer) !== '.git') continue;
    if (dirname(pointer) === workspace || await realpath(dirname(pointer)).then(path => path === workspace, () => false)) matches.push(gitDir);
  }
  return matches.length === 1 ? matches[0] : null;
}

/**
 * A recorded task worktree path, `<holder>/startup-team-task-XXXXXX/workspace`, with only `<holder>` canonicalized: tmpdir() can be a symlink (/var on
 * macOS), so older saves can spell it another way. The mkdtemp directory and the worktree are never followed, because an agent that can write
 * tmpdir() can replace either with a symlink to another worktree. When the holder cannot be resolved, the path is returned as given.
 */
export async function canonicalWorktreePath(path: string): Promise<string> {
  const holder = dirname(dirname(path)), canonical = await realpath(holder).catch(() => null);
  return canonical === null ? path : join(canonical, basename(dirname(path)), basename(path));
}

/**
 * Global git options for a worktree an agent may have touched. With the registered gitdir and the work tree given explicitly, git reads no `.git`
 * file in the worktree, so its config, fsmonitor hook and filters come only from the connected repository and the founder's own Git config.
 * Diffs there also need `--ignore-submodules=all`: checking a submodule would run git inside a nested `.git` that the agent could have written.
 */
export function explicitWorktree(gitDir: string, workspace: string): string[] {
  return [`--git-dir=${gitDir}`, `--work-tree=${workspace}`];
}

const WORKTREE_DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', 'HEAD', '--'];
const WORKTREE_UNTRACKED = ['ls-files', '--others', '--exclude-standard', '-z'];

function worktreeGit(runner: CommandRunner, gitDir: string, workspace: string, args: string[], options: CommandInput): Promise<CommandResult> {
  return runner('git', ['-c', 'core.fsmonitor=false', ...explicitWorktree(gitDir, workspace), ...args], { timeoutMs: 8000, ...options, cwd: workspace });
}

/**
 * Whether a worktree's `.git` file names `gitDir` as Git writes it: `gitdir: ` and the path, absolute or relative to the worktree, read as Git reads it
 * (trailing line breaks dropped, nothing trimmed). The path is resolved without following symlinks, and `..` may only lead it. Each directory it
 * passes is then an ancestor of the canonical workspace or of the canonical gitdir, never a symlink an agent made, which it could retarget during a
 * later run without changing this file.
 */
function namesGitDir(pointer: string, workspace: string, gitDir: string): boolean {
  const target = /^gitdir: ([^\r\n\0]+)[\r\n]*$/.exec(pointer)?.[1];
  if (!target) return false;
  const segments = target.split(/[\\/]/);
  if (segments.slice(segments.findIndex(segment => segment !== '..')).includes('..')) return false;
  return resolve(workspace, target) === gitDir;
}

/**
 * Gitlink paths in the registered index whose submodule checkout holds anything; an uninitialised submodule is an empty or missing directory. Diffs
 * pass --ignore-submodules=all and the untracked listing never enters a gitlink, so changes under these paths are not seen. Null if they are unknown.
 */
async function populatedSubmodules(runner: CommandRunner, gitDir: string, workspace: string): Promise<string[] | null> {
  try {
    const index = await worktreeGit(runner, gitDir, workspace, ['ls-files', '--stage', '-z'], { outputLimitBytes: 32 * 1024 * 1024 });
    if (index.exitCode !== 0 || index.truncated || index.timedOut || index.interrupted) return null;
    const populated: string[] = [];
    for (const entry of index.stdout.split('\0')) {
      const tab = entry.indexOf('\t');
      if (!entry.startsWith('160000 ') || tab < 0) continue;
      const path = join(workspace, entry.slice(tab + 1));
      const info = await lstat(path).catch((error: unknown) => { if (missingPath(error)) return null; throw error; });
      if (info && (!info.isDirectory() || (await readdir(path)).length)) populated.push(entry.slice(tab + 1));
    }
    return populated;
  } catch { return null; }
}

async function snapshotWorkspace(path: string, gitDir: string, runner: CommandRunner, existingDiff?: CommandResult, existingUntracked?: CommandResult): Promise<string | null> {
  try {
    const diff = existingDiff ?? await worktreeGit(runner, gitDir, path, WORKTREE_DIFF, { outputLimitBytes: 1024 * 1024 });
    const untracked = existingUntracked ?? await worktreeGit(runner, gitDir, path, WORKTREE_UNTRACKED, { outputLimitBytes: 65_536 });
    if ([diff, untracked].some(result => result.exitCode !== 0 || result.truncated || result.timedOut || result.interrupted)) return null;
    const names = untracked.stdout.split('\0').filter(Boolean).sort();
    if (names.length > 200) return null;
    const signature = createHash('sha256').update(diff.stdout).update('\0');
    for (const name of names) {
      const filePath = resolve(path, name);
      const rel = relative(path, filePath);
      if (name.length > 4096 || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) return null;
      // Metadata comparison avoids reading arbitrary untracked file or credential contents.
      const info = await lstat(filePath, { bigint: true });
      signature.update([name, info.mode, info.size, info.ino, info.dev, info.mtimeNs, info.ctimeNs].map(String).join('\0')).update('\0');
    }
    return signature.digest('hex');
  } catch { return null; }
}

/**
 * After a failed, interrupted or thrown `git worktree add`, which records no workspacePath for remove_worktree to reach, removes only what this
 * run created: a worktree Git registered at exactly `workspace` (through Git), then the mkdtemp `directory` if it is empty. Anything else is kept
 * and reported. Never throws, so the add failure stays what the run reports.
 */
async function discardFailedAdd(directory: string, workspace: string, repoPath: string, runner: CommandRunner): Promise<Evidence | null> {
  const kept = (what: string) => evidence('Failed worktree add left files', `${what} was kept in ${directory}. No workspace was recorded for it, so the workbench cannot remove it; check git worktree list in the connected repository before removing it by hand.`, 'command');
  let removedWorktree = false;
  try {
    const entry = await lstat(workspace).catch((error: unknown) => { if (missingPath(error)) return null; throw error; });
    // lstat refuses a symlink, which Git would resolve to the worktree it names. Git itself refuses the checkout and any path it did not register.
    if (entry && !entry.isDirectory()) return kept(`Something other than a worktree directory at ${workspace}`);
    if (entry) {
      // Runs without the task's abort signal, which may be what stopped the add.
      const removed = await runner('git', ['-c', 'core.fsmonitor=false', 'worktree', 'remove', '--force', workspace], { cwd: repoPath, timeoutMs: 30_000, outputLimitBytes: 65_536 }).catch(() => null);
      if (!removed || removed.exitCode !== 0 || removed.timedOut || removed.interrupted) return kept(`A worktree Git partly created at ${workspace}`);
      removedWorktree = true;
    }
  } catch { return kept(`Whatever Git left at ${workspace}`); }
  // rmdir removes only an empty directory and never follows a symlink.
  try { await rmdir(directory); } catch (error) { if (!missingPath(error)) return kept(removedWorktree ? `Git removed the worktree it had partly created at ${workspace}, but other content` : 'Other content'); }
  return removedWorktree ? evidence('Partly created worktree removed', `Git removed the worktree it had partly created at ${workspace} before the add failed, then its empty temporary directory was removed.`, 'command') : null;
}

/** Creates a retained, detached worktree; the original checkout is never used for agent edits. */
export async function runProviderTask(input: ProviderTaskInput): Promise<ProviderTaskResult> {
  const runner = withCwdCheck(input.commandRunner ?? runCommand);
  const records: Evidence[] = [];
  let workspacePath: string | undefined, workspaceGitDir: string | undefined, launched = false;
  // A failure after adoption reports the worktree unchanged if the native CLI never started there. Once it has, no comparison was made: changed, unobserved.
  const failure = (error: string): ProviderTaskResult => ({ exitCode: null, stdout: '', stderr: '', error, workspacePath, ...(workspacePath && workspaceGitDir ? { workspaceGitDir } : {}), evidence: records, worktreeChanged: workspacePath ? launched : undefined, comparisonIncomplete: workspacePath && launched ? true : undefined, interrupted: input.signal?.aborted ?? false });
  const upstreamMissing = (error: string): ProviderTaskResult => ({ ...failure(error), upstreamMissing: true });
  try {
    if (!Object.hasOwn(RUN_ARGS, input.provider)) return failure('Unsupported provider.');
    if (input.signal?.aborted) return failure('Task interrupted before launch.');
    const auth = await checkProvider(input.provider, runner);
    if (!auth.installed || auth.authenticated !== true) return failure(auth.detail);
    const gitOptions = { cwd: input.repoPath, timeoutMs: 8000, outputLimitBytes: 65_536, signal: input.signal };
    const revision = await runner('git', ['rev-parse', '--verify', 'HEAD'], gitOptions);
    if (revision.exitCode !== 0) return failure('This repository needs an initial commit before an isolated agent worktree can be created.');
    const status = await runner('git', ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], gitOptions);
    if (status.exitCode !== 0 || status.truncated) return failure('Could not confirm the repository state. Inspect Git status before starting a provider task.');
    if (status.stdout.length) return failure('Commit or move uncommitted changes first. Provider tasks start from a clean committed repository so their isolated worktree contains your current work.');
    let baseRevision = revision.stdout.trim();
    const originalCommon = await runner('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], gitOptions);
    if (originalCommon.exitCode !== 0 || originalCommon.truncated) return failure('Could not locate the repository’s Git directory. Inspect the repository before starting a provider task.');
    const commonDir = await realpath(gitPath(originalCommon.stdout));
    // Every git command the server runs in the worktree names the gitdir registered for it here, never one its .git file names (see explicitWorktree).
    let gitDir: string | null;
    if (input.upstreamWorkspacePath) {
      const candidateWorkspace = await realpath(input.upstreamWorkspacePath).catch((error: unknown) => { if (missingPath(error)) return null; throw error; });
      if (candidateWorkspace === null) return upstreamMissing('The inherited task worktree does not exist. It may have been removed outside this workspace; no provider was started.');
      if (candidateWorkspace === await realpath(input.repoPath)) return failure('The original checkout cannot be used as an inherited task workspace.');
      // An agent that can write tmpdir() can replace the worktree, or the mkdtemp directory holding it, with a symlink to another worktree.
      if (candidateWorkspace !== await canonicalWorktreePath(input.upstreamWorkspacePath)) return failure('The inherited task worktree’s recorded path now leads through a symlink to another directory, so it was not used. No provider was started; check the retained worktree.');
      // An earlier agent could have rewritten the inherited worktree's .git file, so its identity comes from the connected repository's registrations.
      gitDir = await registeredGitDir(commonDir, candidateWorkspace);
      if (!gitDir) return failure('The inherited workspace is not a worktree of the connected repository.');
      if (input.upstreamGitDir !== undefined && gitDir !== input.upstreamGitDir) return failure('The inherited worktree is no longer the Git registration its task recorded in the connected repository. No provider was started; check the retained worktree.');
      const upstreamRevision = await worktreeGit(runner, gitDir, candidateWorkspace, ['rev-parse', '--verify', 'HEAD'], gitOptions);
      if (upstreamRevision.exitCode !== 0) return failure('The inherited workspace has no valid committed base revision.');
      baseRevision = upstreamRevision.stdout.trim();
      workspacePath = candidateWorkspace; workspaceGitDir = gitDir;
      records.push(evidence('Inherited accepted task workspace', `Continuing in ${workspacePath}. Changes include accepted predecessor work or a direction-resolved continuation; final diff is cumulative against HEAD. No changes are merged into the original checkout.`, 'command'));
    } else {
      // Record the canonical path, as for an inherited worktree, so one worktree has one spelling even when tmpdir() is a symlink (/var on macOS).
      const directory = await realpath(await mkdtemp(join(tmpdir(), 'startup-team-task-')));
      const createdWorkspace: string = join(directory, 'workspace');
      let added: CommandResult | undefined;
      try { added = await runner('git', ['-c', 'core.hooksPath=' + join(directory, 'disabled-hooks'), 'worktree', 'add', '--detach', createdWorkspace, 'HEAD'], gitOptions); }
      finally { if (added?.exitCode !== 0) { const cleanup = await discardFailedAdd(directory, createdWorkspace, input.repoPath, runner); if (cleanup) records.push(cleanup); } }
      if (added.exitCode !== 0) return failure('Git could not create an isolated worktree. Check worktree permissions and repository configuration.');
      // Report the path only once Git has created the worktree, so a failed add never records a missing workspace.
      workspacePath = createdWorkspace;
      gitDir = await registeredGitDir(commonDir, createdWorkspace);
      if (!gitDir) return failure('Git did not register the isolated worktree it created. Check git worktree list in the connected repository.');
      workspaceGitDir = gitDir;
    }
    await input.onWorkspace?.(workspacePath, gitDir);
    // The .git file is compared after the run. The CLI's own git commands run in the worktree through it, so it must name the registered gitdir first.
    // Validated this strictly, an unchanged file after the run also means an unchanged Git identity.
    const pointer = await smallFile(join(workspacePath!, '.git'));
    if (pointer === null || !namesGitDir(pointer, workspacePath!, gitDir)) return failure('The task worktree’s .git file does not point to the Git directory registered for it in the connected repository, so it was changed outside Git. No provider was started; review the retained worktree.');
    records.push(evidence('Isolated task revision', `Base revision: ${baseRevision}\nWorktree: ${workspacePath}`, 'command'));
    const submodulesBefore = await populatedSubmodules(runner, gitDir, workspacePath!);
    const before = await snapshotWorkspace(workspacePath!, gitDir, runner);
    // A pause or shutdown during the checks above ends the run here, before any CLI starts in the worktree. runCommand would not spawn either, but
    // the run would then report the worktree changed. Nothing is awaited between this check and the launch.
    if (input.signal?.aborted) return failure('Task interrupted before launch.');
    launched = true;
    const result = await runner(input.provider, RUN_ARGS[input.provider], {
      // The checks above went by path, and a process that can write tmpdir() can still swap the worktree, or its mkdtemp directory, for a symlink to
      // another worktree before the CLI changes into it: the CLI starts only in the directory at this exact canonical path, and stays there.
      cwd: workspacePath, exactCwd: true, input: promptFor(input), signal: input.signal,
      // What the CLI leaves in its process group must be gone before the diff, file listing and after snapshot are taken.
      settleGroup: true,
      timeoutMs: Math.min(Math.max(input.timeoutMs ?? 300_000, 1000), 3_600_000),
      outputLimitBytes: Math.min(Math.max(input.outputLimitBytes ?? 4 * 1024 * 1024, 1024), 8 * 1024 * 1024),
    });
    // No CLI started, but something swapped the worktree's path, so `launched` stays set: prior acceptance of this worktree needs review again.
    if (result.cwdChanged) return failure('The task worktree’s path changed just before its provider was to start, for example to a symlink to another directory, so no provider was started. Review the retained worktree.');
    records.push(evidence('Native provider process', `${input.provider} exited ${result.exitCode ?? 'without an exit code'}${result.interrupted ? '; interrupted' : ''}${result.timedOut ? '; timed out' : ''}${result.truncated ? '; output limit reached' : ''}. This records the provider process, not successful tests.`, 'command'));
    records.push(...commandEvidence(result.stdout));
    const report = finalReport(result.stdout, input.provider);
    if (report) records.push(evidence('Agent final report', `${report.status}: ${report.summary}`, 'report', 'agent'));
    // Inspect changes even after an interrupted provider run, retaining partial work for review.
    const diff = await worktreeGit(runner, gitDir, workspacePath!, WORKTREE_DIFF, { outputLimitBytes: 1024 * 1024 });
    if (completeOrCapped(diff)) records.push(evidence('Tracked file diff', diff.stdout ? `${diff.stdout}${diff.truncated ? '\n[Diff truncated; inspect the retained worktree.]' : ''}` : 'No tracked file changes.', 'diff'));
    else records.push(evidence('Diff inspection failed', `git diff exited ${diff.exitCode ?? 'without an exit code'}. Inspect the retained worktree.`, 'command'));
    const untracked = await worktreeGit(runner, gitDir, workspacePath!, WORKTREE_UNTRACKED, { outputLimitBytes: 65_536 });
    const newFiles = untracked.stdout.split('\0');
    // A listing cut at the cap ends in a partial name.
    if (untracked.truncated) newFiles.pop();
    if (completeOrCapped(untracked) && newFiles.some(Boolean)) records.push(evidence('New files in retained worktree', `${newFiles.filter(Boolean).slice(0, 100).join('\n')}${untracked.truncated ? '\n[File listing truncated.]' : ''}\nNew file contents remain in the worktree; tracked diff does not include them.`, 'file'));
    const identityChanged = await smallFile(join(workspacePath!, '.git')) !== pointer;
    if (identityChanged) records.push(evidence('Worktree Git identity changed', `The worktree's .git file changed during this task; before the run it read:\n${pointer.trim()}\nThe server ignored the changed file: the diff and new-file listing above come from the registered Git directory ${gitDir}. Treat the worktree as changed and review its .git file before using it.`, 'command'));
    const submodules = await populatedSubmodules(runner, gitDir, workspacePath!);
    if (submodules?.length) records.push(evidence('Submodule contents not inspected', `These submodule paths have checked-out content:\n${submodules.slice(0, 100).join('\n')}${submodules.length > 100 ? '\n[Listing truncated.]' : ''}\nThe server never runs Git inside a submodule, whose Git config an agent could have written, so changes under these paths are not in the diff or new-file listing. Treat the worktree as changed and inspect them in the retained worktree.`, 'command'));
    const after = identityChanged ? null : await snapshotWorkspace(workspacePath!, gitDir, runner, diff, untracked);
    // Before or after the run, checked-out submodule content is beyond the comparison, so it cannot show that the worktree stayed the same.
    const comparisonIncomplete = before === null || after === null || [submodulesBefore, submodules].some(list => list === null || list.length > 0);
    const worktreeChanged = comparisonIncomplete || before !== after;
    // A changed .git file, or snapshots that both exist and differ, is an observed change even when the comparison is incomplete.
    const changeObserved = identityChanged || (before !== null && after !== null && before !== after);
    records.push(evidence('Task workspace comparison', comparisonIncomplete ? 'Before/after Git diff or untracked-file metadata comparison was incomplete. Treat the workspace as changed and require renewed review.' : worktreeChanged ? 'The tracked diff or untracked-file metadata changed during this task. Re-review inherited delivery work before acceptance.' : 'The tracked diff and untracked-file metadata were unchanged during this task. This does not prove tests passed and excludes Git-ignored files.', 'command'));
    return {
      ...result, workspacePath, workspaceGitDir, evidence: records, directionRequest: report?.directionRequest, worktreeChanged, comparisonIncomplete: worktreeChanged && !changeObserved,
      blockedReason: report?.invalidDirection ? 'Malformed founder direction request: a valid question and summary are required before continuing.' : report?.status === 'blocked' ? report.summary : undefined,
      error: identityChanged ? 'The agent changed the worktree’s .git file during the task, so the worktree’s Git identity is no longer trusted. Review the retained worktree.' : result.timedOut ? 'Provider task reached its time limit; partial work was retained.' : result.truncated ? 'Provider output reached its limit; partial work was retained.' : result.exitCode !== 0 && !result.interrupted ? 'Provider task did not exit successfully. Review its output and retained worktree.' : report?.invalidDirection ? 'Agent requested founder direction without a valid question and summary. Review its report before restarting the task.' : undefined,
    };
  } catch (error) {
    if (error instanceof MissingDirectoryError) {
      if (error.path === input.repoPath) return failure('The connected repository no longer exists at its recorded path. Reconnect it; no provider was started.');
      // Every other cwd is the inherited worktree when there is one, or else the worktree this run created. Neither is reported once it is gone.
      workspacePath = undefined;
      return input.upstreamWorkspacePath ? upstreamMissing('The inherited task worktree does not exist. It may have been removed outside this workspace.') : failure('The isolated task worktree no longer exists. It may have been removed outside this workspace while the task ran.');
    }
    return failure(missingExecutable(error) ? 'A required native CLI is unavailable on this server.' : missingPath(error) && error.syscall === 'mkdtemp' ? 'The temporary directory for isolated worktrees does not exist. Check TMPDIR on this server.' : missingPath(error) ? 'A file or directory the task runner needed no longer exists. Any created worktree was retained for inspection.' : 'Task runner failed. Any created worktree was retained for inspection.');
  }
}
