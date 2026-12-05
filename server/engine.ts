import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import type { ActionResponse, Agent, Decision, DepartmentId, Evidence, HistoryCheckpoint, HistoryEntry, HistoryResponse, Message, ProviderStatus, RuntimeConfig, Task, TaskStatus, TeamTemplate, WorkspaceAction, WorkspaceState } from '../src/lib/types.ts';
import { createState, departments, inferTaskStage } from './seed.ts';
import { isQualityRole } from '../src/lib/rules.ts';
import { appendCheckpoint, createCheckpoint, HISTORY_RETAINED_LIMIT, WorkspaceStore } from './store.ts';
import type { PersistedWorkspace } from './store.ts';
import { LIMITS } from '../src/lib/limits.ts';
import { PROVIDER_IDS } from '../src/lib/provider-labels.ts';
import { HANDOFF_WORKTREE, sharedWorktreeTasks, worktreeRemovalBlocker } from '../src/lib/worktrees.ts';
import { fenceToReopen } from '../src/lib/code-fences.ts';
import { canonicalWorktreePath, settleProviderKills } from './providers.ts';

type Finding = { key: string; title: string; description: string; departmentId: DepartmentId; priority: Task['priority']; requiresDirection?: boolean; evidence: { label: string; detail: string; kind: Evidence['kind'] }[]; artifact?: string };
type Inspection = { repoPath?: string; summary: string; findings: Finding[] };
type ProviderResult = { exitCode: number | null; stdout: string; stderr: string; workspacePath?: string; workspaceGitDir?: string; interrupted?: boolean; timedOut?: boolean; truncated?: boolean; worktreeChanged?: boolean; comparisonIncomplete?: boolean; upstreamMissing?: boolean; evidence?: Evidence[]; error?: string; directionRequest?: { question: string; options?: { id: string; label: string; description: string }[]; recommendationId?: string }; blockedReason?: string };
export interface EngineAdapters {
  inspectRepository(path: string): Promise<Inspection>;
  checkProviders(): Promise<ProviderStatus[]>;
  runProviderTask(input: { provider: Agent['provider']; repoPath: string; upstreamWorkspacePath?: string; upstreamGitDir?: string; decisions?: Pick<Decision, 'id' | 'title' | 'answer' | 'departmentId' | 'taskIds' | 'answeredAt'>[]; task: Pick<Task, 'id' | 'title' | 'description'>; agent: Pick<Agent, 'name' | 'role' | 'departmentId'>; mission: string; messages: Message[]; signal: AbortSignal; onWorkspace?: (workspacePath: string, gitDir?: string) => Promise<void> }): Promise<ProviderResult>;
  /** Removes one validated, registered task worktree (and nothing else), or only prunes when its directory is already missing (`missing`); called only for the founder's remove_worktree action. `workspaceGitDir` is the registration the task recorded, when it has one. */
  removeWorktree(input: { repoPath: string; workspacePath: string; workspaceGitDir?: string }): Promise<{ workspacePath: string; removedDirectory: string | null; pruned: boolean; missing?: boolean }>;
}
export class ActionError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

const departmentIds = new Set(departments.map((department) => department.id));
const providers = new Set<string>(PROVIDER_IDS);
const terminal = new Set<TaskStatus>(['done', 'dismissed', 'review', 'failed']);
// Option ids of the "Choose a coherent worktree handoff" decision (HANDOFF_WORKTREE is shared with worktree removal). A chosen worktree is recorded as the task's handoffWorkspacePath.
const HANDOFF_HOLD = 'handoff:hold';
// Bounds on the live record, which every dispatch clones and every save rewrites. Retained worktrees, evidence and decisions are not clipped.
export const ARTIFACT_RETAINED_CHARS = 1_000_000;
export const MESSAGES_RETAINED_LIMIT = 500;
const CLIPPED_ARTIFACT = /^\[Earlier output clipped: (\d+) earlier characters were removed to keep this record bounded; the most recent output follows\. Retained worktrees and evidence are not affected\.(?:\]\n\n| The clip fell inside a code block, which is reopened below\.\]\n\n([^\n]*\n))/;
// Keeps the most recent ARTIFACT_RETAINED_CHARS characters of an artifact behind one marker. The marker's count includes characters clipped earlier.
// When the clipped text leaves a code block open, the marker reopens it with a fence line, so the retained text renders as code where it did before.
function boundArtifact(artifact: string): string {
  const marker = CLIPPED_ARTIFACT.exec(artifact), text = marker ? artifact.slice(marker[0].length) : artifact;
  if (text.length <= ARTIFACT_RETAINED_CHARS) return artifact;
  let start = text.length - ARTIFACT_RETAINED_CHARS; const code = text.charCodeAt(start); if (code >= 0xdc00 && code <= 0xdfff) start++; // never start inside a surrogate pair
  // A fence an earlier marker reopened still opens the text after it, but it is not output: it is neither counted nor kept as output.
  const reopened = marker?.[2] ?? '', fence = fenceToReopen(reopened + text, reopened.length + start);
  return `[Earlier output clipped: ${(marker ? Number(marker[1]) : 0) + start} earlier characters were removed to keep this record bounded; the most recent output follows. Retained worktrees and evidence are not affected.${fence === null ? ']\n\n' : ` The clip fell inside a code block, which is reopened below.]\n\n${fence}\n`}${text.slice(start)}`;
}
// Appends bound what they add. This bounds existing artifacts and the conversation, as an older version may have saved them, when the workspace opens; open always saves.
function boundState(state: WorkspaceState): void { for (const task of state.tasks) task.artifact = boundArtifact(task.artifact); state.messages = state.messages.slice(-MESSAGES_RETAINED_LIMIT); }
// Every server start re-checks providers, which changes their checkedAt, and re-arms the inspection schedule that close() cleared.
// Neither alone is a workspace change worth a checkpoint; every action that changes the schedule also changes config, lastCycleAt or error.
function checkpointView(state: WorkspaceState): string { return JSON.stringify({ ...state, providers: state.providers?.map(({ checkedAt: _checkedAt, ...provider }) => provider), runtime: { ...state.runtime, nextCycleAt: null } }); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ActionError('Expected a JSON object.');
  return value as Record<string, unknown>;
}
function string(value: unknown, label: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max || value.includes('\0')) throw new ActionError(`${label} must be ${allowEmpty ? '' : 'nonempty '}text, at most ${max} characters.`);
  return value.trim();
}
// Validated as text, but used exactly as given: a directory name can begin or end in whitespace.
function rawString(value: unknown, label: string, max: number): string { string(value, label, max); return value as string; }
function choice<T extends string>(value: unknown, allowed: ReadonlySet<T>, label: string): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) throw new ActionError(`Invalid ${label}.`);
  return value as T;
}
function bool(value: unknown, label: string): boolean { if (typeof value !== 'boolean') throw new ActionError(`${label} must be a boolean.`); return value; }
function keys(value: Record<string, unknown>, allowed: string[]): void { if (Object.keys(value).some((key) => !allowed.includes(key))) throw new ActionError('Unknown action fields.'); }

export function validateTemplate(input: unknown): TeamTemplate {
  const template = object(input); keys(template, ['schemaVersion', 'name', 'mission', 'agents']);
  if (template.schemaVersion !== 1) throw new ActionError('Unsupported team template version.');
  if (!Array.isArray(template.agents) || template.agents.length < 1 || template.agents.length > LIMITS.agents) throw new ActionError(`A team template needs between 1 and ${LIMITS.agents} roles.`);
  return { schemaVersion: 1, name: string(template.name, 'Company name', LIMITS.companyNameChars), mission: string(template.mission, 'Mission', LIMITS.missionChars, true), agents: template.agents.map((input) => {
    const agent = object(input); keys(agent, ['name', 'role', 'departmentId', 'provider', 'enabled']);
    return { name: string(agent.name, 'Agent name', LIMITS.agentNameChars), role: string(agent.role, 'Agent role', LIMITS.agentRoleChars), departmentId: choice(agent.departmentId, departmentIds, 'department'), provider: choice(agent.provider, providers, 'provider') as Agent['provider'], enabled: bool(agent.enabled, 'enabled') };
  }) };
}

export function validateAction(input: unknown): WorkspaceAction {
  const a = object(input);
  switch (a.type) {
    case 'set_mission': keys(a, ['type', 'mission']); return { type: a.type, mission: string(a.mission, 'Mission', LIMITS.missionChars) };
    case 'rename_company': keys(a, ['type', 'name']); return { type: a.type, name: string(a.name, 'Company name', LIMITS.companyNameChars) };
    case 'connect_repo': keys(a, ['type', 'path', 'mission']); return { type: a.type, path: rawString(a.path, 'Repository path', LIMITS.repoPathChars), ...(a.mission === undefined ? {} : { mission: string(a.mission, 'Mission', LIMITS.missionChars) }) };
    case 'set_mode': keys(a, ['type', 'mode']); return { type: a.type, mode: choice(a.mode, new Set(['demo', 'live']), 'mode') };
    case 'reset_demo': case 'inspect_repo': case 'run_demo_cycle': keys(a, ['type']); return { type: a.type };
    case 'set_config': {
      keys(a, ['type', 'config']); const config = object(a.config); keys(config, ['paused', 'autoInspect', 'allowProviderRuns', 'cycleSeconds']);
      const result: Partial<RuntimeConfig> = {};
      for (const key of ['paused', 'autoInspect', 'allowProviderRuns'] as const) if (config[key] !== undefined) result[key] = bool(config[key], key);
      if (config.cycleSeconds !== undefined) { if (!Number.isInteger(config.cycleSeconds) || (config.cycleSeconds as number) < LIMITS.cycleSecondsMin || (config.cycleSeconds as number) > LIMITS.cycleSecondsMax) throw new ActionError(`cycleSeconds must be an integer between ${LIMITS.cycleSecondsMin} and ${LIMITS.cycleSecondsMax}.`); result.cycleSeconds = config.cycleSeconds as number; }
      return { type: a.type, config: result };
    }
    case 'resolve_decision': keys(a, ['type', 'decisionId', 'optionId', 'answer']); if (a.optionId === undefined && a.answer === undefined) throw new ActionError('Choose an option or provide an answer.'); return { type: a.type, decisionId: string(a.decisionId, 'Decision ID', LIMITS.idChars), ...(a.optionId === undefined ? {} : { optionId: string(a.optionId, 'Option ID', LIMITS.idChars) }), ...(a.answer === undefined ? {} : { answer: string(a.answer, 'Answer', LIMITS.answerChars) }) };
    case 'task_action': keys(a, ['type', 'taskId', 'action']); return { type: a.type, taskId: string(a.taskId, 'Task ID', LIMITS.idChars), action: choice(a.action, new Set(['start', 'pause', 'resume', 'dismiss', 'accept']), 'task action') };
    case 'create_task': {
      keys(a, ['type', 'title', 'description', 'departmentId', 'agentId', 'priority', 'dependsOn', 'requiresDirection']);
      let dependsOn: string[] | undefined;
      if (a.dependsOn !== undefined) { if (!Array.isArray(a.dependsOn) || a.dependsOn.length > LIMITS.dependencies) throw new ActionError(`dependsOn must contain at most ${LIMITS.dependencies} task IDs.`); dependsOn = a.dependsOn.map((id) => string(id, 'Dependency ID', LIMITS.idChars)); if (new Set(dependsOn).size !== dependsOn.length) throw new ActionError('Dependencies must be unique.'); }
      return { type: a.type, title: string(a.title, 'Task title', LIMITS.taskTitleChars), description: string(a.description, 'Task description', LIMITS.taskDescriptionChars), departmentId: choice(a.departmentId, departmentIds, 'department'), ...(a.agentId === undefined ? {} : { agentId: string(a.agentId, 'Agent ID', LIMITS.idChars) }), ...(a.priority === undefined ? {} : { priority: choice(a.priority, new Set(['high', 'medium', 'low'] as const), 'priority') }), ...(dependsOn === undefined ? {} : { dependsOn }), ...(a.requiresDirection === undefined ? {} : { requiresDirection: bool(a.requiresDirection, 'requiresDirection') }) };
    }
    case 'set_task_preview': {
      keys(a, ['type', 'taskId', 'html']);
      const html = a.html === null ? null : string(a.html, 'HTML preview', LIMITS.previewHtmlBytes, true);
      if (html !== null && Buffer.byteLength(html, 'utf8') > LIMITS.previewHtmlBytes) throw new ActionError(`HTML preview must be at most ${LIMITS.previewHtmlBytes / 1024} KiB.`);
      return { type: a.type, taskId: string(a.taskId, 'Task ID', LIMITS.idChars), html };
    }
    case 'remove_worktree': keys(a, ['type', 'taskId']); return { type: a.type, taskId: string(a.taskId, 'Task ID', LIMITS.idChars) };
    case 'send_message': keys(a, ['type', 'text']); return { type: a.type, text: string(a.text, 'Message', LIMITS.messageChars) };
    case 'add_agent': keys(a, ['type', 'name', 'role', 'departmentId', 'provider']); return { type: a.type, name: string(a.name, 'Agent name', LIMITS.agentNameChars), role: string(a.role, 'Role', LIMITS.agentRoleChars), departmentId: choice(a.departmentId, departmentIds, 'department'), provider: choice(a.provider, providers, 'provider') as Agent['provider'] };
    case 'update_agent': {
      keys(a, ['type', 'agentId', 'name', 'role', 'provider', 'enabled']);
      return { type: a.type, agentId: string(a.agentId, 'Agent ID', LIMITS.idChars), ...(a.name === undefined ? {} : { name: string(a.name, 'Agent name', LIMITS.agentNameChars) }), ...(a.role === undefined ? {} : { role: string(a.role, 'Role', LIMITS.agentRoleChars) }), ...(a.provider === undefined ? {} : { provider: choice(a.provider, providers, 'provider') as Agent['provider'] }), ...(a.enabled === undefined ? {} : { enabled: bool(a.enabled, 'enabled') }) };
    }
    case 'import_template': keys(a, ['type', 'template']); return { type: a.type, template: validateTemplate(a.template) };
    default: throw new ActionError('Unknown workspace action.');
  }
}

export class WorkspaceEngine {
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(state: WorkspaceState) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private job: { taskId: string; controller: AbortController; invalidated: boolean; promise: Promise<void> | null } | null = null;
  // Tasks whose job the action being dispatched stops (abortTask). dispatch aborts that job only after the action is saved: a failed save rolls
  // the action back, so the job keeps running, as the restored state says.
  private aborting = new Set<string>();
  private persisted: Record<'demo' | 'live', WorkspaceState>;
  // Reports of live changes that could not be saved. getState() shows them with the live error, but they are never saved:
  // the next successful save also saves those changes, so it clears them.
  private unsaved = new Set<string>();
  // A scheduled inspection scans outside the lock; while it does, later ticks do not start another scan.
  private inspecting = false;
  // connect_repo requests are numbered when dispatched; `connected` is the number of the last one applied. Their scans can finish in any order,
  // so a connect_repo older than the applied one is refused, as is an inspection scanned before a connect_repo was applied (also a switch back).
  private connectRequests = 0;
  private connected = 0;
  private constructor(private data: PersistedWorkspace, readonly store: WorkspaceStore, private adapters: EngineAdapters, private now: () => Date) { this.persisted = { demo: structuredClone(data.demo), live: structuredClone(data.live) }; }

  static async open(store: WorkspaceStore, adapters: EngineAdapters, options: { now?: () => Date; scheduler?: boolean } = {}): Promise<WorkspaceEngine> {
    await store.removeInterruptedSaves();
    const engine = new WorkspaceEngine(await store.load(), store, adapters, options.now ?? (() => new Date()));
    for (const mode of ['demo', 'live'] as const) {
      const state = engine.data[mode];
      for (const task of state.tasks) task.stage ??= inferTaskStage(task, state.agents.find((agent) => agent.id === task.agentId)?.role);
      if (!engine.data.history?.[mode]?.checkpoints.length) engine.record(mode, 'baseline', 'Checkpoint recording started', 'The current saved state was captured when this server opened. No earlier company history has been reconstructed.', ['This baseline records the state available at load time; seeded sample statuses are illustrative, not past executions. Older tasks may have inferred stage labels.']);
      boundState(state);
    }
    const live = engine.data.live;
    // Providers record canonical worktree paths. Older saves can hold another spelling of the same worktree (a symlinked tmpdir(), such as /var
    // on macOS), and the UI compares recorded paths as strings, so existing paths are canonicalized here. Only the directory holding the mkdtemp
    // directory is resolved: a symlink an agent planted at the worktree or its mkdtemp directory must not rebind the task to another worktree.
    for (const task of live.tasks) for (const key of ['workspacePath', 'handoffWorkspacePath'] as const) { const path = task[key]; if (path) task[key] = await canonicalWorktreePath(path); }
    const running = live.tasks.filter((task) => task.status === 'running');
    for (const task of running) { task.status = 'paused'; task.updatedAt = engine.time(); engine.data.pausedFrom[task.id] = 'queued'; }
    // A job records the worktree it adopts before its CLI starts and its result clears the record, so one left here belongs to a job the server stopped
    // before its result was saved. Its task is running, or paused by close(); or a pause or dismiss aborted the job and the server stopped while the job
    // tore down, after the task was paused, dismissed, or resumed (or released by a direction answer). Keep that worktree as the task's own, so resume
    // continues there and remove_worktree reaches it, say so in observed evidence, and send done tasks that record it back to review, as the job's
    // result would have. A task resumed during that teardown is held again, so the founder confirms after checking the worktree, as for a running task.
    const interrupted: Task[] = [];
    for (const [id, recorded] of Object.entries(engine.data.jobWorkspaces ?? {})) {
      const task = live.tasks.find((item) => item.id === id); if (!task) continue;
      const path = await canonicalWorktreePath(recorded), at = engine.time(), closed = terminal.has(task.status);
      // onWorkspace saved the task's registration with this worktree; one recorded for another worktree does not cover it.
      if (task.workspacePath !== path) delete task.workspaceGitDir;
      if (!closed && task.status !== 'paused') { engine.data.pausedFrom[task.id] = task.status; task.status = 'paused'; }
      task.workspacePath = path; task.updatedAt = at; interrupted.push(task);
      task.evidence.push({ id: randomUUID(), label: 'Interrupted provider job', detail: `The server stopped while a provider job ran in this worktree, before the job's result was recorded: ${path}\nChanges the job made there have not been reviewed, and no exit code, diff or final report was captured. After an unclean stop its native CLI may still be running there; make sure it has stopped, then review the worktree${closed ? '.' : ' before resuming. Resuming continues in this worktree.'}`, kind: 'command', source: 'observed', recordedAt: at });
      for (const shared of live.tasks.filter((item) => item.id !== task.id && item.status === 'done' && item.workspacePath === path)) {
        shared.status = 'review'; shared.updatedAt = at;
        shared.evidence.push({ id: randomUUID(), label: 'Acceptance needs another review', detail: `A provider job for “${task.title}” ran in this retained worktree when the server stopped, and its changes were not reviewed. Prior acceptance no longer covers its current contents.`, kind: 'diff', source: 'observed', recordedAt: at });
        engine.activity(live, 'Prior acceptance invalidated', `${shared.title}: review the retained worktree after the interrupted job.`, shared.departmentId);
      }
    }
    delete engine.data.jobWorkspaces;
    const recovered = running.length > 0 || interrupted.length > 0;
    if (recovered) {
      const held = running.length > 0 || interrupted.some((task) => task.status === 'paused');
      live.runtime.status = 'interrupted'; live.runtime.error = `The server stopped during a provider job, before the job’s result was recorded. ${held ? 'Its task is paused; check the worktree it records, if any, before resuming.' : 'Check the worktree it records before using it.'}`; live.runtime.activeTaskId = null;
      engine.activity(live, 'Interrupted work recovered', live.runtime.error);
    }
    // Older versions did not record repository findings in unstartedTaskIds. A finding that never ran a provider job (no agent evidence) and is
    // still proposed or waiting, also while paused, is recorded now, so answering its direction returns it to 'proposed' instead of queuing it.
    // The original version could also save a paused finding with pausedFrom 'paused' (a repo switch away and back) or none (a later restore of
    // that 'paused'); either would restore it as 'queued', so it is recorded too and restores as 'proposed'.
    const findingIds = new Set(Object.entries(engine.data.findingTaskIds).filter(([key]) => !/\0(?:qa:|founder:|workspace-audit$)/.test(key)).map(([, id]) => id));
    for (const task of live.tasks) {
      const status = task.status === 'paused' ? engine.data.pausedFrom[task.id] : task.status, legacy = task.status === 'paused' && (!status || status === 'paused');
      if (!findingIds.has(task.id) || task.source !== 'repo' || task.runType !== 'cli' || !(legacy || status === 'proposed' || status === 'waiting') || task.evidence.some((item) => item.source === 'agent')) continue;
      if (!engine.data.unstartedTaskIds?.includes(task.id)) (engine.data.unstartedTaskIds ??= []).push(task.id);
      if (legacy) engine.data.pausedFrom[task.id] = 'proposed';
    }
    live.providers = await adapters.checkProviders();
    engine.data.demo.providers = structuredClone(live.providers);
    engine.refresh(live);
    await engine.persist(recovered ? 'recovery' : 'workspace_opened', recovered ? 'Interrupted work recovered' : 'Workspace opened', recovered ? live.runtime.error! : 'Provider availability was checked; no provider job was invoked.');
    if (options.scheduler !== false) engine.timer = setInterval(() => { engine.tick().catch((error: unknown) => { console.error('Scheduled workspace cycle failed:', error); }); }, 1000);
    return engine;
  }
  private time(): string { return this.now().toISOString(); }
  getState(): WorkspaceState {
    const state = structuredClone(this.data[this.data.activeMode]);
    if (this.data.activeMode === 'live' && this.unsaved.size) state.runtime.error = [state.runtime.error, ...this.unsaved].filter(Boolean).join(' ');
    return state;
  }
  getHistory(): HistoryResponse {
    const history = this.data.history?.[this.data.activeMode];
    return { entries: (history?.checkpoints ?? []).map(({ snapshot: _snapshot, ...entry }) => structuredClone(entry)), retainedLimit: HISTORY_RETAINED_LIMIT, droppedCount: history?.droppedCount ?? 0 };
  }
  getHistoryCheckpoint(id: string): HistoryCheckpoint {
    const checkpoint = this.data.history?.[this.data.activeMode].checkpoints.find((entry) => entry.id === id);
    if (!checkpoint) throw new ActionError('Unknown history checkpoint.', 404);
    return structuredClone(checkpoint);
  }
  private record(mode: 'demo' | 'live', kind: string, title: string, detail: string, limitations: string[] = []): void {
    const state = this.data[mode], previous = this.persisted[mode];
    const changedIds = <T extends { id: string }>(current: T[], old: T[]): string[] => { const prior = new Map(old.map((item) => [item.id, JSON.stringify(item)])), present = new Set(current.map((item) => item.id)); return [...current.filter((item) => prior.get(item.id) !== JSON.stringify(item)).map((item) => item.id), ...old.filter((item) => !present.has(item.id)).map((item) => item.id)]; };
    const entry: HistoryEntry = { id: randomUUID(), recordedAt: this.time(), kind, title, detail: detail.slice(0, 4000), source: mode === 'demo' ? 'sample' : 'live', taskIds: changedIds(state.tasks, previous.tasks), decisionIds: changedIds(state.decisions, previous.decisions), missionRevision: state.company.missionRevision, limitations: [...limitations, 'A recorded workspace checkpoint is not a Git snapshot, a rollback, or proof that tests passed.'] };
    appendCheckpoint(this.data, mode, createCheckpoint(state, entry));
  }
  private async persist(kind: string, title: string, detail: string, forceModes: ('demo' | 'live')[] = []): Promise<void> {
    const before = structuredClone(this.data.history);
    for (const mode of ['demo', 'live'] as const) if (forceModes.includes(mode) || checkpointView(this.persisted[mode]) !== checkpointView(this.data[mode])) this.record(mode, kind, title, detail);
    try { await this.store.save(this.data); }
    catch (error) { this.data.history = before; throw error; }
    this.unsaved.clear();
    this.persisted = { demo: structuredClone(this.data.demo), live: structuredClone(this.data.live) };
  }
  // Saves a provider job's change (or a worktree removal). A failed save keeps the in-memory change (a provider run cannot be undone), reports it with
  // the live error until a later save succeeds and logs it instead of rejecting, so the caller still emits and the job slot is released.
  private async persistJob(kind: string, title: string, detail: string, change: string): Promise<void> {
    try { await this.persist(kind, title, detail); }
    catch (error) { this.unsaved.add(`${change} could not be saved: ${(error as Error).message}`); console.error(`${title}: the change could not be saved.`, error); }
  }
  getTemplate(): TeamTemplate {
    const state = this.data[this.data.activeMode];
    return { schemaVersion: 1, name: state.company.name, mission: state.company.mission, agents: state.agents.map(({ id: _id, ...agent }) => structuredClone(agent)) };
  }
  subscribe(listener: (state: WorkspaceState) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit(): void { const state = this.getState(); for (const listener of this.listeners) { try { listener(state); } catch { /* A disconnected subscriber cannot fail a saved action. */ } } }
  private locked<T>(operation: () => Promise<T>): Promise<T> { const result = this.queue.then(operation, operation); this.queue = result.catch(() => {}); return result; }
  private activity(state: WorkspaceState, title: string, detail: string, departmentId: DepartmentId | null = null): void { state.activity.unshift({ id: randomUUID(), title, detail, departmentId, source: state.mode === 'demo' ? 'sample' : 'live', createdAt: this.time() }); state.activity = state.activity.slice(0, 250); }
  private message(state: WorkspaceState, text: string, role: Message['role'] = 'system', author = 'Workspace'): void { state.messages.push({ id: randomUUID(), author, role, text, taskId: null, source: state.mode === 'demo' ? 'sample' : 'live', createdAt: this.time() }); state.messages = state.messages.slice(-MESSAGES_RETAINED_LIMIT); }
  private dependenciesDone(state: WorkspaceState, task: Task): boolean {
    return task.dependsOn.every((id) => state.tasks.some((parent) => parent.id === id && (task.handoff === 'delivery' ? ['review', 'done'].includes(parent.status) && !!parent.workspacePath : parent.status === 'done')));
  }
  // The status a paused task returns to. Workspaces saved by older versions can hold 'paused' here (a repo switch away and back re-paused a paused task); treat it as missing.
  private pausedStatus(id: string): TaskStatus { const status = this.data.pausedFrom[id]; return status && status !== 'paused' ? status : 'queued'; }
  private directionOpen(state: WorkspaceState, task: Task): boolean { return state.decisions.some((decision) => decision.status === 'open' && decision.taskIds.includes(task.id)); }
  private taskMatchesRepo(state: WorkspaceState, task: Task): boolean {
    const entry = Object.entries(this.data.findingTaskIds).find(([, id]) => id === task.id);
    return !entry || entry[0].startsWith(`${state.company.repoPath}\0`);
  }
  private ask(state: WorkspaceState, task: Task, title: string, context: string, options = [{ id: 'continue', label: 'Continue with my direction', description: 'Your answer is shared with subsequent jobs.' }], recommendationId: string | null = null): void {
    if (this.directionOpen(state, task)) return;
    task.requiresDirection = true;
    state.decisions.unshift({ id: randomUUID(), title, context, departmentId: task.departmentId, options, recommendationId, taskIds: [task.id], status: 'open', answer: null, source: state.mode === 'demo' ? 'sample' : task.source === 'repo' ? 'repo' : 'founder', createdAt: this.time(), answeredAt: null });
  }
  private release(state: WorkspaceState): void {
    for (const task of state.tasks) {
      task.requiresDirection = this.directionOpen(state, task);
      if (task.status === 'waiting' && !task.requiresDirection && this.dependenciesDone(state, task)) { task.status = this.data.unstartedTaskIds?.includes(task.id) ? 'proposed' : 'queued'; task.updatedAt = this.time(); }
    }
  }
  private refresh(state: WorkspaceState): void {
    const running = state.tasks.find((task) => task.status === 'running');
    state.runtime.activeTaskId = running?.id ?? null;
    if (state.config.paused) state.runtime.status = 'paused';
    else if (running) state.runtime.status = 'working';
    else if (state.runtime.error && state.runtime.status === 'interrupted') state.runtime.status = 'interrupted';
    else if (state.mode === 'live' && state.config.autoInspect && state.company.repoPath) state.runtime.status = 'scheduled';
    else state.runtime.status = 'waiting';
    if (state.mode === 'live' && !state.config.paused && state.config.autoInspect && state.company.repoPath) state.runtime.nextCycleAt ??= new Date(this.now().getTime() + state.config.cycleSeconds * 1000).toISOString();
    else state.runtime.nextCycleAt = null;
  }
  private abortTask(taskId: string): void { if (this.job?.taskId === taskId) this.aborting.add(taskId); }
  private abortRecorded(): void { for (const id of this.aborting) if (this.job?.taskId === id) { this.job.invalidated = true; this.job.controller.abort(); } this.aborting.clear(); }

  private mission(state: WorkspaceState, mission: string): void {
    if (state.company.mission === mission) return;
    state.company.mission = mission; state.company.missionRevision++;
    const affected = state.tasks.filter((task) => !terminal.has(task.status) && task.runType !== 'audit' && !(task.source === 'sample' && ['support', 'operations'].includes(task.departmentId)));
    for (const task of affected) {
      if (task.status !== 'paused') this.data.pausedFrom[task.id] = task.status === 'running' ? 'queued' : task.status;
      this.abortTask(task.id); task.status = 'paused'; task.requiresDirection = true; task.updatedAt = this.time();
    }
    if (affected.length) state.decisions.unshift({ id: randomUUID(), title: 'Confirm the team’s direction after the mission change', context: `Mission revision ${state.company.missionRevision}: ${mission}\n${affected.length} unfinished mission-dependent tasks are paused. Audit work remains independent. Explain how existing plans should relate to the new mission; no replacement plan has been generated.`, departmentId: 'product', options: [
      { id: 'continue', label: 'Continue the existing plans', description: 'Release existing tasks with the updated mission and your shared explanation. Tasks you paused yourself stay paused until you resume them.' },
      { id: 'revise', label: 'Revise before continuing', description: 'Add the required changes in your answer; the team receives them when tasks resume.' },
    ], recommendationId: null, taskIds: affected.map((task) => task.id), status: 'open', answer: null, source: state.mode === 'demo' ? 'sample' : 'founder', createdAt: this.time(), answeredAt: null });
    this.message(state, `Founder updated the mission (revision ${state.company.missionRevision}): ${mission}`, 'founder', 'Founder');
    this.activity(state, 'Mission updated', affected.length ? `${affected.length} tasks paused for a shared direction decision. Independent audits continue.` : 'New direction saved. Existing completed work was not rewritten.');
  }

  // Applies a scan made by scan() before the lock.
  private inspect(state: WorkspaceState, result: Inspection): void {
    if (!state.company.repoPath) throw new ActionError('Connect a local repository first.', 409);
    const now = this.time();
    for (const finding of result.findings) {
      const key = `${state.company.repoPath}\0${finding.key}`;
      if (this.data.findingTaskIds[key] || this.data.dismissedFindingKeys.includes(key)) continue;
      // A finding is a proposal: like founder-created work it needs an explicit Start, also after a direction answer releases it.
      const id = randomUUID(); this.data.findingTaskIds[key] = id; (this.data.unstartedTaskIds ??= []).push(id);
      const agent = state.agents.find((role) => role.enabled && role.departmentId === finding.departmentId);
      const task: Task = { id, title: finding.title, description: finding.description, departmentId: finding.departmentId, stage: inferTaskStage(finding, agent?.role), agentId: agent?.id ?? null, status: finding.requiresDirection ? 'waiting' : 'proposed', priority: finding.priority, source: 'repo', runType: 'cli', missionRevision: state.company.missionRevision, dependsOn: [], requiresDirection: !!finding.requiresDirection,
        evidence: finding.evidence.map((evidence) => ({ ...evidence, id: randomUUID(), source: 'observed', recordedAt: now })), artifact: finding.artifact ?? '', createdAt: now, updatedAt: now };
      state.tasks.push(task);
      if (finding.requiresDirection) this.ask(state, task, `Direction needed: ${finding.title}`, finding.description);
    }
    const auditKey = `${state.company.repoPath}\0workspace-audit`;
    let audit = state.tasks.find((task) => task.id === this.data.findingTaskIds[auditKey]);
    const evidence: Evidence[] = result.findings.flatMap((finding) => finding.evidence).slice(0, 30).map((item) => ({ ...item, id: randomUUID(), source: 'observed', recordedAt: now }));
    if (!audit) {
      audit = { id: randomUUID(), title: 'Review repository inspection', description: 'A read-only inspection of repository files and setup signals. This is not a test run or a provider-generated implementation.', departmentId: 'operations', stage: 'operations', agentId: state.agents.find((agent) => agent.enabled && agent.departmentId === 'operations')?.id ?? null, status: 'review', priority: 'low', source: 'repo', runType: 'audit', missionRevision: state.company.missionRevision, dependsOn: [], requiresDirection: false, evidence, artifact: result.summary, createdAt: now, updatedAt: now };
      this.data.findingTaskIds[auditKey] = audit.id; state.tasks.push(audit);
    } else if (!['dismissed', 'done'].includes(audit.status)) { audit.artifact = result.summary; audit.evidence = evidence; audit.updatedAt = now; }
    state.runtime.lastCycleAt = now; state.runtime.nextCycleAt = new Date(this.now().getTime() + state.config.cycleSeconds * 1000).toISOString(); state.runtime.error = null;
    this.activity(state, 'Repository inspected', `${result.summary}\nExisting and dismissed proposals are not duplicated.`, 'operations');
  }

  private createQA(state: WorkspaceState, parent: Task): void {
    if (parent.departmentId !== 'engineering' || parent.handoff === 'delivery' || !parent.workspacePath) return;
    const key = `${state.company.repoPath}\0qa:${parent.id}`;
    if (this.data.findingTaskIds[key]) return;
    const agent = state.agents.find((candidate) => candidate.enabled && candidate.departmentId === 'engineering' && isQualityRole(candidate.role));
    if (!agent) return;
    const now = this.time(); const id = randomUUID(); this.data.findingTaskIds[key] = id;
    state.tasks.push({ id, title: `Verify: ${parent.title}`, description: `Review the delivered implementation in its retained worktree. Read the predecessor artifact and choose the relevant checks from the repository. Run checks and report their exact commands, outcomes, and any limitations. Do not edit product files, silently repair failures, publish, or merge. A successful provider exit is not proof that checks passed.`, departmentId: 'engineering', stage: 'verify', agentId: agent.id, status: 'queued', priority: parent.priority, source: 'repo', runType: 'cli', missionRevision: parent.missionRevision, dependsOn: [parent.id], handoff: 'delivery', requiresDirection: false, evidence: [], artifact: '', createdAt: now, updatedAt: now });
    this.activity(state, 'QA handoff created', `${agent.name} can inspect the delivered worktree while the founder reviews ${parent.title}.`, 'engineering');
  }

  // Repository scans and provider checks can be slow, so they run before the lock and do not block other actions or provider results.
  // dispatch applies them under the lock only after re-checking what they depended on: the connected repository, or no running job.
  // `connect` is the request number of a connect_repo, or for inspect_repo the last applied connect when the scan started; both are taken synchronously.
  private async scan(action: Extract<WorkspaceAction, { type: 'connect_repo' | 'inspect_repo' }>): Promise<{ path: string; connect: number; inspection: Inspection; providers?: ProviderStatus[] }> {
    if (this.closed) throw new ActionError('The workspace is shutting down.', 503);
    if (action.type === 'inspect_repo') {
      const state = this.data[this.data.activeMode];
      if (state.mode !== 'live') throw new ActionError('Connect a repository to run a real inspection.', 409);
      if (!state.company.repoPath) throw new ActionError('Connect a local repository first.', 409);
      return { path: state.company.repoPath, connect: this.connected, inspection: await this.adapters.inspectRepository(state.company.repoPath) };
    }
    const connect = ++this.connectRequests;
    const path = await realpath(action.path).catch(() => { throw new ActionError(`That local repository path does not exist.${action.path.trim() !== action.path ? ' Check for spaces at its start or end.' : ''}`); });
    if (!(await stat(path)).isDirectory()) throw new ActionError('The repository path must be a directory.');
    if (this.job) throw new ActionError('Pause the running provider job before changing repositories.', 409);
    const inspection = await this.adapters.inspectRepository(path);
    return { path, connect, inspection, providers: await this.adapters.checkProviders() };
  }

  async dispatch(input: unknown): Promise<ActionResponse> {
    const action = validateAction(input);
    // Every other action joins the lock queue synchronously, so it stays ordered before a job reservation that a later pump() enqueues.
    const scanned = action.type === 'connect_repo' || action.type === 'inspect_repo' ? await this.scan(action) : undefined;
    return this.locked(async () => {
      if (this.closed) throw new ActionError('The workspace is shutting down.', 503);
      const before = structuredClone(this.data);
      let notice: string | undefined;
      // Set once an action has made a change outside the workspace that cannot be undone (Git removed a worktree), naming that change.
      let irreversible: string | undefined;
      try {
        let state = this.data[this.data.activeMode];
        switch (action.type) {
          case 'set_mode':
            if (action.mode === 'demo' && this.job) { this.abortTask(this.job.taskId); const task = this.data.live.tasks.find((item) => item.id === this.job?.taskId); if (task?.status === 'running') { this.data.pausedFrom[task.id] = 'queued'; task.status = 'paused'; task.updatedAt = this.time(); notice = 'Live work was paused before entering the sample replay.'; } }
            this.data.activeMode = action.mode; state = this.data[action.mode]; break;
          case 'reset_demo':
            if (this.job) { this.abortTask(this.job.taskId); const task = this.data.live.tasks.find((item) => item.id === this.job?.taskId); if (task?.status === 'running') { this.data.pausedFrom[task.id] = 'queued'; task.status = 'paused'; task.updatedAt = this.time(); } }
            this.data.unstartedTaskIds = this.data.unstartedTaskIds?.filter((id) => !this.data.demo.tasks.some((task) => task.id === id));
            this.data.demo = createState('demo', this.time()); this.data.activeMode = 'demo'; state = this.data.demo; notice = 'Sample replay reset. Live work is preserved.'; break;
          case 'rename_company': state.company.name = action.name; break;
          case 'set_mission': this.mission(state, action.mission); break;
          case 'connect_repo': {
            // A job may have started while scan() ran.
            if (this.job) throw new ActionError('Pause the running provider job before changing repositories.', 409);
            // The connect_repo requested last wins, as when connects ran one at a time in the lock.
            if (scanned!.connect < this.connected) throw new ActionError('A later repository connection was applied while this one was being inspected.', 409);
            const { path, inspection, providers } = scanned!;
            state = this.data.live; this.data.activeMode = 'live';
            // Repo tasks and founder tasks created while a repository was connected (registered in findingTaskIds) belong to that repository.
            if (state.company.repoPath && state.company.repoPath !== path) for (const task of state.tasks) if (!terminal.has(task.status) && (task.source === 'repo' || Object.values(this.data.findingTaskIds).includes(task.id))) { if (task.status !== 'paused') this.data.pausedFrom[task.id] = task.status === 'running' ? 'queued' : task.status; task.status = 'paused'; task.updatedAt = this.time(); }
            state.company.repoPath = path;
            if (action.mission) this.mission(state, action.mission);
            state.providers = providers!;
            this.inspect(state, inspection); notice = 'Connected and inspected locally. Continuous inspection and provider execution remain opt-in.'; break;
          }
          case 'set_config':
            if (state.mode === 'demo' && action.config.allowProviderRuns === true) throw new ActionError('Provider execution is unavailable in sample replay.', 409);
            Object.assign(state.config, action.config);
            if ((state.config.paused || !state.config.allowProviderRuns) && state.mode === 'live' && this.job) { this.abortTask(this.job.taskId); const task = state.tasks.find((item) => item.id === this.job?.taskId); if (task?.status === 'running') { this.data.pausedFrom[task.id] = 'queued'; task.status = 'paused'; task.updatedAt = this.time(); } }
            state.runtime.nextCycleAt = null; break;
          case 'resolve_decision': {
            const decision = state.decisions.find((item) => item.id === action.decisionId);
            if (!decision || decision.status !== 'open') throw new ActionError('This decision is not open.', 409);
            const option = action.optionId ? decision.options.find((item) => item.id === action.optionId) : undefined;
            if (action.optionId && !option) throw new ActionError('Unknown decision option.');
            if (action.optionId === 'revise' && !action.answer) throw new ActionError('Explain the required revisions before releasing the team.');
            const handoff = decision.options.some((item) => item.id === HANDOFF_HOLD);
            const chosenParent = handoff && option?.id.startsWith(HANDOFF_WORKTREE) ? state.tasks.find((item) => item.id === option.id.slice(HANDOFF_WORKTREE.length)) : undefined;
            if (handoff && option?.id.startsWith(HANDOFF_WORKTREE) && !chosenParent?.workspacePath) throw new ActionError('That prerequisite worktree is no longer available.', 409);
            decision.answer = [option?.label, action.answer].filter(Boolean).join(': '); decision.status = 'resolved'; decision.answeredAt = this.time();
            this.message(state, `Shared direction — ${decision.title}: ${decision.answer}`, 'founder', 'Founder');
            // A worktree choice continues in that worktree; holding (or a free-text answer) parks the task instead of re-queuing it into the same block.
            if (handoff) for (const id of decision.taskIds) {
              const task = state.tasks.find((item) => item.id === id); if (!task || terminal.has(task.status)) continue;
              if (chosenParent && task.dependsOn.includes(chosenParent.id)) { task.handoffWorkspacePath = chosenParent.workspacePath; continue; }
              delete task.handoffWorkspacePath;
              if (task.status === 'waiting') task.status = 'proposed';
              else if (task.status === 'paused') this.data.pausedFrom[id] = 'proposed';
            }
            for (const id of decision.taskIds) { const task = state.tasks.find((item) => item.id === id); if (!task || terminal.has(task.status)) continue; task.requiresDirection = this.directionOpen(state, task); if (task.status === 'paused' && !task.requiresDirection && !task.pausedByFounder) { task.status = this.pausedStatus(id); delete this.data.pausedFrom[id]; } if (!task.requiresDirection) task.missionRevision = state.company.missionRevision; task.updatedAt = this.time(); }
            this.release(state); this.activity(state, 'Direction shared with the team', `${decision.title}: ${decision.answer}`, decision.departmentId); break;
          }
          case 'create_task': {
            const agent = action.agentId ? state.agents.find((candidate) => candidate.id === action.agentId) : state.agents.find((candidate) => candidate.enabled && candidate.departmentId === action.departmentId);
            if (!agent || !agent.enabled || agent.departmentId !== action.departmentId) throw new ActionError('Choose an enabled teammate in this department.', 409);
            const dependsOn = action.dependsOn ?? [];
            for (const id of dependsOn) { const parent = state.tasks.find((task) => task.id === id); if (!parent || parent.status === 'dismissed' || (state.mode === 'live' && !this.taskMatchesRepo(state, parent))) throw new ActionError('Each dependency must be an existing, active task in this workspace and repository.', 409); }
            const now = this.time(); const task: Task = { id: randomUUID(), title: action.title, description: action.description, departmentId: action.departmentId, agentId: agent.id, status: action.requiresDirection ? 'waiting' : 'proposed', stage: inferTaskStage(action, agent.role), priority: action.priority ?? 'medium', source: state.mode === 'demo' ? 'sample' : 'founder', runType: state.mode === 'demo' ? 'sample' : 'cli', missionRevision: state.company.missionRevision, dependsOn, requiresDirection: !!action.requiresDirection, evidence: [], artifact: '', createdAt: now, updatedAt: now };
            state.tasks.push(task); (this.data.unstartedTaskIds ??= []).push(task.id);
            // Scope work created for a connected repository to it, like repo tasks. Work created without one matches any repository.
            if (state.mode === 'live' && state.company.repoPath) this.data.findingTaskIds[`${state.company.repoPath}\0founder:${task.id}`] = task.id;
            if (task.requiresDirection) this.ask(state, task, `Direction needed: ${task.title}`, `What should ${agent.name} know before starting?\n${task.description}`);
            this.activity(state, 'Work proposed', `${task.title} assigned to ${agent.name}. Creating work does not start a provider; use Start after direction and dependencies are satisfied.`, task.departmentId);
            notice = 'Work recorded. No provider was invoked.'; break;
          }
          case 'set_task_preview': {
            const task = state.tasks.find((item) => item.id === action.taskId); if (!task) throw new ActionError('Unknown task.', 404);
            if (action.html === null) delete task.preview;
            else task.preview = { html: action.html, source: state.mode === 'demo' ? 'sample' : 'founder', updatedAt: this.time() };
            task.updatedAt = this.time();
            this.activity(state, action.html === null ? 'HTML preview removed' : 'HTML preview recorded', `${task.title}. This is provided HTML, not a verified build or provider output; no scripts were executed by the server.`, task.departmentId);
            notice = 'Preview record saved. No build or script was run.'; break;
          }
          case 'remove_worktree': {
            // Explicit founder request only: a task's worktree is the only copy of its delivered work, and accepting never merges it.
            const task = state.tasks.find((item) => item.id === action.taskId); if (!task) throw new ActionError('Unknown task.', 404);
            // Tasks can record one worktree under different spellings (a provider stores its canonical path), so references are compared canonically,
            // as open() canonicalizes them: never through a symlink an agent planted at a worktree or its mkdtemp directory.
            const path = task.workspacePath, canonical = canonicalWorktreePath, aliases = new Set(path ? [path] : []);
            if (path) { const target = await canonical(path); for (const item of state.tasks) for (const value of [item.workspacePath, item.handoffWorkspacePath]) if (value && await canonical(value) === target) aliases.add(value); }
            const blocker = worktreeRemovalBlocker(state, task, (value) => aliases.has(value)); if (blocker) throw new ActionError(blocker, 409);
            if (this.job) throw new ActionError('A provider job is running. Wait for it to finish, or pause it, before removing a worktree.', 409);
            if (!state.company.repoPath) throw new ActionError('Connect the repository before removing a task worktree.', 409);
            // findingTaskIds is not in WorkspaceState, so the UI cannot mirror this check; refuse before any Git work, as start and resume do.
            if (!this.taskMatchesRepo(state, task)) throw new ActionError('Reconnect this task’s repository before removing its worktree.', 409);
            const removal = await this.adapters.removeWorktree({ repoPath: state.company.repoPath, workspacePath: path!, ...(task.workspaceGitDir ? { workspaceGitDir: task.workspaceGitDir } : {}) });
            irreversible = 'The worktree removal';
            const pruned = removal.pruned ? 'git worktree prune then cleared stale worktree registrations.' : 'git worktree prune did not complete; stale registrations may remain.';
            delete task.workspacePath; delete task.workspaceGitDir; if (task.handoffWorkspacePath && aliases.has(task.handoffWorkspacePath)) delete task.handoffWorkspacePath;
            task.evidence.push(removal.missing
              ? { id: randomUUID(), label: 'Retained worktree already missing', detail: `The founder cleared this task's record of its retained worktree, which was already missing: ${removal.workspacePath}\nNothing was deleted. ${pruned}\nChanges that existed only in this worktree are no longer available. Recorded reports and evidence are kept.`, kind: 'command', source: 'observed', recordedAt: this.time() }
              : { id: randomUUID(), label: 'Retained worktree removed', detail: `The founder removed this task's retained worktree with git worktree remove --force: ${removal.workspacePath}\n${removal.removedDirectory ? `Its empty temporary directory was removed: ${removal.removedDirectory}` : 'No enclosing directory was removed.'}\n${pruned}\nChanges that existed only in this worktree, including untracked files, are no longer available. Recorded reports and evidence are kept.`, kind: 'command', source: 'observed', recordedAt: this.time() });
            task.updatedAt = this.time();
            // Any other task that records this worktree is done or dismissed (others block removal). Clear those records too, so none points at the deleted directory.
            for (const item of sharedWorktreeTasks(state, task, (value) => aliases.has(value))) {
              if (item.workspacePath && aliases.has(item.workspacePath)) { delete item.workspacePath; delete item.workspaceGitDir; }
              if (item.handoffWorkspacePath && aliases.has(item.handoffWorkspacePath)) delete item.handoffWorkspacePath;
              item.evidence.push(removal.missing
                ? { id: randomUUID(), label: 'Retained worktree already missing', detail: `The founder cleared the record of this shared retained worktree, which was already missing, through “${task.title}”: ${removal.workspacePath}\nNothing was deleted; this task's record of it was cleared. Recorded reports and evidence are kept.`, kind: 'command', source: 'observed', recordedAt: this.time() }
                : { id: randomUUID(), label: 'Retained worktree removed', detail: `The founder removed this shared retained worktree through “${task.title}”: ${removal.workspacePath}\nThis task's record of it was cleared. Recorded reports and evidence are kept.`, kind: 'command', source: 'observed', recordedAt: this.time() });
              item.updatedAt = this.time();
            }
            if (removal.missing) {
              this.activity(state, 'Missing retained worktree cleared', `${task.title}. Its retained worktree was already missing; nothing was deleted and its record was cleared. Recorded reports and evidence remain.`, task.departmentId);
              notice = 'The retained worktree was already missing; nothing was deleted and its record was cleared. Recorded reports and evidence remain in the workbench.';
            } else {
              this.activity(state, 'Retained worktree removed', `${task.title}. The founder removed its retained worktree; unmerged changes in it are gone. Recorded reports and evidence remain.`, task.departmentId);
              notice = 'Retained worktree removed. Recorded reports and evidence remain in the workbench.';
            }
            break;
          }
          case 'task_action': {
            const task = state.tasks.find((item) => item.id === action.taskId); if (!task) throw new ActionError('Unknown task.', 404);
            switch (action.action) {
              case 'accept': if (task.status !== 'review') throw new ActionError('Only a deliverable awaiting review can be accepted.', 409); task.status = 'done'; this.release(state); break;
              case 'start':
                if (!['proposed', 'queued', 'failed'].includes(task.status)) throw new ActionError('This task cannot be started from its current status.', 409);
                if (state.mode === 'live' && !this.taskMatchesRepo(state, task)) throw new ActionError('Reconnect this task’s repository before starting it.', 409);
                if (task.requiresDirection || !this.dependenciesDone(state, task)) throw new ActionError('Resolve direction and accept prerequisite deliverables first.', 409);
                if (state.config.paused) throw new ActionError('Resume the team before starting tasks.', 409);
                if (state.mode === 'live' && task.runType === 'cli' && !state.config.allowProviderRuns) throw new ActionError('Enable native provider runs before starting an implementation task.', 409);
                if (state.mode === 'live' && task.runType === 'cli' && !state.company.repoPath) throw new ActionError('Connect a repository first.', 409);
                this.data.unstartedTaskIds = this.data.unstartedTaskIds?.filter((id) => id !== task.id);
                task.status = 'queued'; break;
              case 'pause': if (!['proposed', 'queued', 'running', 'waiting'].includes(task.status)) throw new ActionError('This task cannot be paused.', 409); this.data.pausedFrom[task.id] = task.status === 'running' ? 'queued' : task.status; this.abortTask(task.id); task.status = 'paused'; task.pausedByFounder = true; break;
              case 'resume': {
                if (task.status !== 'paused') throw new ActionError('Only a paused task can be resumed.', 409); if (task.requiresDirection) throw new ActionError('Answer the shared direction decision first.', 409); if (state.mode === 'live' && !this.taskMatchesRepo(state, task)) throw new ActionError('Reconnect this task’s repository before resuming it.', 409);
                // 'proposed' never runs on its own and Start checks prerequisites, so it is restored even if one was reopened while paused (for example a held handoff).
                const from = this.pausedStatus(task.id); task.status = from === 'proposed' || this.dependenciesDone(state, task) ? from : 'waiting'; delete this.data.pausedFrom[task.id]; delete task.pausedByFounder; this.release(state); state.runtime.error = null; break;
              }
              case 'dismiss': if (['done', 'dismissed'].includes(task.status)) throw new ActionError('This task is already closed.', 409); this.abortTask(task.id); task.status = 'dismissed'; delete task.pausedByFounder; for (const [key, id] of Object.entries(this.data.findingTaskIds)) if (id === task.id && !this.data.dismissedFindingKeys.includes(key)) this.data.dismissedFindingKeys.push(key); break;
            }
            task.updatedAt = this.time(); this.activity(state, `Task ${action.action === 'accept' ? 'accepted' : action.action === 'dismiss' ? 'dismissed' : action.action === 'pause' ? 'paused' : action.action === 'resume' ? 'resumed' : 'queued'}`, task.title, task.departmentId); break;
          }
          case 'send_message': this.message(state, action.text, 'founder', 'Founder'); this.activity(state, 'Founder message saved', 'Added to the shared context for subsequent provider jobs. No model response has been generated.'); notice = 'Saved for the team. Agents receive this context on their next native job.'; break;
          case 'update_agent': { const agent = state.agents.find((item) => item.id === action.agentId); if (!agent) throw new ActionError('Unknown team role.', 404); const { type: _type, agentId: _agentId, ...changes } = action; Object.assign(agent, changes); this.activity(state, 'Team role updated', `${agent.name}: ${agent.role}. Changes apply to subsequent jobs.`, agent.departmentId); break; }
          case 'add_agent': if (state.agents.length >= LIMITS.agents) throw new ActionError(`A team can contain at most ${LIMITS.agents} roles.`); state.agents.push({ id: randomUUID(), name: action.name, role: action.role, departmentId: action.departmentId, provider: action.provider, enabled: true }); break;
          case 'import_template':
            if (this.job && state.mode === 'live') throw new ActionError('Pause the running job before replacing the team.', 409);
            state.company.name = action.template.name; this.mission(state, action.template.mission); state.agents = action.template.agents.map((agent) => ({ ...agent, id: randomUUID() }));
            for (const task of state.tasks) task.agentId = state.agents.find((agent) => agent.enabled && agent.departmentId === task.departmentId)?.id ?? null;
            this.activity(state, 'Team template imported', `${state.agents.length} roles loaded. Repository access, provider permissions, and task history were not imported.`); break;
          case 'inspect_repo':
            if (state.mode !== 'live') throw new ActionError('Connect a repository to run a real inspection.', 409);
            if (state.company.repoPath !== scanned!.path || this.connected !== scanned!.connect) throw new ActionError('The connected repository changed during the inspection. Inspect it again.', 409);
            this.inspect(state, scanned!.inspection); break;
          case 'run_demo_cycle':
            if (state.mode !== 'demo') throw new ActionError('Sample replay is available only in demo mode.', 409);
            if (state.config.paused) throw new ActionError('Resume the sample replay first.', 409);
            this.release(state);
            { const task = state.tasks.find((item) => item.status === 'running') ?? state.tasks.find((item) => item.status === 'queued' && !item.requiresDirection && this.dependenciesDone(state, item));
              if (task) { if (task.status === 'running') { task.status = 'review'; task.artifact ||= `SAMPLE DELIVERABLE\n${task.title}\nThis illustrates a reviewable handoff. It is not a result from an AI provider or your repository.`; task.evidence.push({ id: randomUUID(), label: 'Sample replay output', detail: 'Illustrative output; no command or provider was executed.', kind: 'report', source: 'sample', recordedAt: this.time() }); } else task.status = 'running'; task.updatedAt = this.time(); this.activity(state, 'Sample replay advanced', task.title, task.departmentId); }
              state.runtime.lastCycleAt = this.time(); notice = 'Sample only: no provider or repository commands were executed.'; }
            break;
        }
        this.refresh(state); if (state !== this.data.live) this.refresh(this.data.live);
        const titles: Record<WorkspaceAction['type'], string> = { set_mission: 'Mission revised', rename_company: 'Company renamed', connect_repo: 'Repository connected and inspected', set_mode: 'Workspace mode selected', reset_demo: 'Sample replay reset', set_config: 'Runtime configuration changed', resolve_decision: 'Founder direction recorded', task_action: 'Task state changed', create_task: 'Work proposed', set_task_preview: 'HTML preview updated', remove_worktree: 'Retained worktree removed', send_message: 'Founder message recorded', update_agent: 'Team role updated', add_agent: 'Team role added', inspect_repo: 'Repository inspected', run_demo_cycle: 'Sample replay advanced', import_template: 'Team template imported' };
        const latest = state.activity[0]; const fresh = latest && latest.id !== before[state.mode].activity[0]?.id;
        const detail = fresh ? latest.detail : notice ?? `Saved ${action.type.replaceAll('_', ' ')}; no past activity was reconstructed.`;
        // After an irreversible change, a failed save must not restore records of what no longer exists: keep the change in memory and report it, as for a provider job.
        if (irreversible) { await this.persistJob(action.type, titles[action.type], detail, irreversible); if (this.unsaved.size) notice = `${notice ?? ''} The change could not be saved; it is kept until a later save succeeds.`.trim(); }
        else await this.persist(action.type, titles[action.type], detail, action.type === 'reset_demo' ? ['demo'] : []);
        this.abortRecorded();
        if (action.type === 'connect_repo') this.connected = scanned!.connect;
        this.emit(); this.pump();
        return { state: this.getState(), ...(notice ? { notice } : {}) };
      } catch (error) { this.data = before; this.aborting.clear(); throw error; }
    });
  }

  private pump(): void {
    if (this.closed || this.job || this.data.activeMode !== 'live') return;
    const state = this.data.live;
    if (state.config.paused || !state.config.allowProviderRuns || !state.company.repoPath) return;
    const agentFor = (task: Task) => state.agents.find((agent) => agent.id === task.agentId && agent.enabled) ?? state.agents.find((agent) => agent.enabled && agent.departmentId === task.departmentId);
    // Skip queued tasks without an available teammate so they do not block later runnable ones.
    const task = state.tasks.find((item) => item.status === 'queued' && item.runType === 'cli' && !item.requiresDirection && this.dependenciesDone(state, item) && this.taskMatchesRepo(state, item) && !!agentFor(item));
    if (!task) return;
    const assigned = agentFor(task)!;
    const job = { taskId: task.id, controller: new AbortController(), invalidated: false, promise: null as Promise<void> | null }; this.job = job;
    job.promise = this.runJob(job, task.id, assigned.id).finally(() => { if (this.job === job) this.job = null; this.pump(); });
  }
  private async runJob(job: NonNullable<WorkspaceEngine['job']>, taskId: string, agentId: string): Promise<void> {
    let input: Parameters<EngineAdapters['runProviderTask']>[0] | null = null;
    let continuesOwnWorktree = false;
    // The worktree this job adopted before its CLI started (see onWorkspace below) and the task's record it replaced.
    type WorktreeRecord = { path: string | undefined; gitDir: string | undefined };
    let adopted: { path: string; previous: WorktreeRecord } | undefined;
    // Records a worktree with the registration the run confirmed for it, or with none: a registration recorded for an earlier worktree never carries over.
    const recordWorktree = (task: Task, path: string | undefined, gitDir: string | undefined) => {
      if (path) task.workspacePath = path; else delete task.workspacePath;
      if (path && gitDir) task.workspaceGitDir = gitDir; else delete task.workspaceGitDir;
    };
    // Saves the worktree under the lock before the CLI starts, so an unclean stop while it runs cannot lose it: open() recovers the task with it.
    const onWorkspace = (workspacePath: string, gitDir?: string) => this.locked(async () => {
      const state = this.data.live, task = state.tasks.find((item) => item.id === taskId); if (!task) return;
      adopted = { path: workspacePath, previous: adopted ? adopted.previous : { path: task.workspacePath, gitDir: task.workspaceGitDir } };
      if (task.workspacePath !== workspacePath || task.workspaceGitDir !== gitDir) { recordWorktree(task, workspacePath, gitDir); task.updatedAt = this.time(); }
      (this.data.jobWorkspaces ??= {})[taskId] = workspacePath;
      await this.persistJob('provider_worktree', 'Provider worktree recorded', `${task.title} runs in ${workspacePath}. It was recorded before the provider CLI started; no result is implied.`, 'The provider worktree'); this.emit();
    });
    try {
      await this.locked(async () => {
        const state = this.data.live; const task = state.tasks.find((item) => item.id === taskId); const agent = state.agents.find((item) => item.id === agentId);
        if (!task || !agent || task.status !== 'queued' || job.invalidated || this.closed || job.controller.signal.aborted) return;
        if (this.data.activeMode !== 'live' || state.config.paused || !state.config.allowProviderRuns || !state.company.repoPath || !agent.enabled || task.runType !== 'cli' || task.requiresDirection || this.directionOpen(state, task) || !this.dependenciesDone(state, task) || !this.taskMatchesRepo(state, task)) return;
        const parents = task.dependsOn.map((id) => state.tasks.find((item) => item.id === id)!);
        const cliParents = parents.filter((item) => item.runType === 'cli');
        const workspaces = [...new Set(cliParents.map((item) => item.workspacePath))];
        // Compare against the parents' recorded strings, not task.workspacePath, which holds the provider's canonical path after a run.
        const chosen = task.handoffWorkspacePath && workspaces.includes(task.handoffWorkspacePath) ? task.handoffWorkspacePath : undefined;
        if (!chosen && (workspaces.length > 1 || workspaces.some((path) => !path))) {
          const options = workspaces.flatMap((path) => {
            const sources = cliParents.filter((item) => item.workspacePath === path); if (!path || !sources.length) return [];
            return [{ id: `${HANDOFF_WORKTREE}${sources[0].id}`, label: `Continue in the worktree from “${sources[0].title}”${sources.length > 1 ? ` and ${sources.length - 1} more` : ''}`, description: 'Run this task in that retained worktree. Changes that exist only in other prerequisites’ worktrees are not included; their reports are still shared as context.' }];
          });
          options.push({ id: HANDOFF_HOLD, label: 'Hold this task', description: 'Return it to proposed without running a provider. Start it again after deciding how to combine the prerequisite changes.' });
          task.status = 'waiting'; this.ask(state, task, 'Choose a coherent worktree handoff', 'Accepted prerequisites have missing or different worktrees, and their changes are not combined automatically. Choose which retained worktree this task continues in, or hold it; it will not silently inspect the unchanged checkout.', options);
          await this.persistJob('handoff_blocked', 'Worktree handoff needs direction', 'Prerequisites have missing or different worktrees; no downstream provider was invoked.', 'The worktree handoff decision'); this.emit(); return;
        }
        task.status = 'running'; task.agentId = agent.id; task.updatedAt = this.time(); state.runtime.error = null; this.refresh(state);
        const sharedMessages = structuredClone(state.messages);
        for (const parent of parents) sharedMessages.push({ id: randomUUID(), author: 'Accepted predecessor artifact', role: 'system', text: `${parent.title}\n${parent.artifact}\nWorkspace: ${parent.workspacePath ?? 'read-only inspection; no implementation worktree'}`, taskId: parent.id, source: 'live', createdAt: this.time() });
        const upstreamWorkspacePath = chosen ?? workspaces[0] ?? task.workspacePath;
        continuesOwnWorktree = !workspaces.length && !!task.workspacePath;
        // The inherited worktree must still be the registration recorded with it, by the prerequisite that offers it or by this task.
        const upstreamGitDir = (continuesOwnWorktree ? [task] : cliParents.filter((item) => item.workspacePath === upstreamWorkspacePath)).find((item) => item.workspaceGitDir)?.workspaceGitDir;
        const rank = (decision: Decision) => decision.taskIds.includes(task.id) ? 0 : decision.departmentId === task.departmentId ? 1 : decision.departmentId === 'product' ? 2 : 3;
        const decisions = state.decisions.filter((decision) => decision.status === 'resolved').sort((a, b) => rank(a) - rank(b) || (b.answeredAt ?? '').localeCompare(a.answeredAt ?? '')).map(({ id, title, answer, departmentId, taskIds, answeredAt }) => ({ id, title, answer, departmentId, taskIds, answeredAt }));
        input = { provider: agent.provider, repoPath: state.company.repoPath!, ...(upstreamWorkspacePath ? { upstreamWorkspacePath } : {}), ...(upstreamWorkspacePath && upstreamGitDir ? { upstreamGitDir } : {}), decisions, task: structuredClone(task), agent: structuredClone(agent), mission: state.company.mission, messages: sharedMessages, signal: job.controller.signal, onWorkspace };
        this.activity(state, 'Native provider job started', `${agent.name} (${agent.provider}) is working on ${task.title}. Output will require founder review.`, task.departmentId);
        await this.persistJob('provider_started', 'Native provider job started', `${agent.name} (${agent.provider}) started ${task.title}. A start is not a completed or verified result.`, 'The provider job start'); this.emit();
      });
      if (!input) return;
      const result = await this.adapters.runProviderTask(input);
      await this.locked(async () => {
        const state = this.data.live; const task = state.tasks.find((item) => item.id === taskId);
        delete this.data.jobWorkspaces?.[taskId];
        if (!task) return;
        if (result.workspacePath) recordWorktree(task, result.workspacePath, result.workspaceGitDir);
        // A run reports no worktree once the one it adopted is gone: restore the record that adoption replaced, as if it had never been made.
        else if (adopted && task.workspacePath === adopted.path) recordWorktree(task, adopted.previous.path, adopted.previous.gitDir);
        // The task's own retained worktree is gone (or was recorded by an earlier failed worktree add): forget it so the next Start creates a fresh one instead of failing on it again.
        const forgetOwnWorktree = continuesOwnWorktree && !!result.upstreamMissing && task.workspacePath === input!.upstreamWorkspacePath;
        if (forgetOwnWorktree) recordWorktree(task, undefined, undefined);
        const error = forgetOwnWorktree ? `${result.error ?? 'The inherited task worktree does not exist.'} It was this task's own retained worktree, so the record was cleared; start the task again to run it in a fresh worktree.` : result.error;
        const output = [result.stdout, result.stderr && `STDERR\n${result.stderr}`, error].filter(Boolean).join('\n\n').slice(0, 250000);
        task.evidence.push(...(result.evidence ?? []));
        task.evidence.push({ id: randomUUID(), label: `${input!.provider} job result`, detail: `Exit code: ${result.exitCode ?? 'none'}. ${result.interrupted ? 'Interrupted.' : 'Provider output is not proof that tests passed.'}`, kind: 'command', source: 'agent', recordedAt: this.time() });
        task.artifact = boundArtifact([task.artifact, output].filter(Boolean).join('\n\n--- Native job output ---\n\n'));
        // A job invalidated while its task still shows running (close() stopped it before pausing the task) pauses the task as close() does, so it is never running without a job.
        if (job.invalidated && task.status === 'running') { task.status = 'paused'; this.data.pausedFrom[task.id] = 'queued'; }
        if (!job.invalidated && task.status === 'running') {
          const successful = result.exitCode === 0 && !result.interrupted && !result.timedOut && !result.truncated && !error;
          if (!successful) task.status = 'failed';
          else if (result.directionRequest) { task.status = 'waiting'; this.ask(state, task, 'The team needs your direction', result.directionRequest.question, result.directionRequest.options, result.directionRequest.recommendationId ?? null); }
          else if (result.blockedReason) { task.status = 'waiting'; this.ask(state, task, 'A provider job is blocked', result.blockedReason); }
          else task.status = 'review';
          state.runtime.error = task.status === 'failed' ? error ?? (result.interrupted ? 'Provider job interrupted.' : `Provider job exited ${result.exitCode ?? 'without a result'}.`) : null;
        }
        // Only a run that adopted the upstream worktree reports it as workspacePath (also when it then failed); one refused before that never touched it,
        // and one refused after adopting it but before its CLI started reports it unchanged. As in open() recovery, every other done task that records
        // the worktree returns to review, not only this task's prerequisites. Only an observed change is worded as one.
        if (input!.upstreamWorkspacePath && result.workspacePath && result.worktreeChanged !== false) {
          for (const shared of state.tasks.filter((item) => item.id !== task.id && item.status === 'done' && item.workspacePath === input!.upstreamWorkspacePath)) {
            shared.status = 'review'; shared.updatedAt = this.time(); shared.evidence.push({ id: randomUUID(), label: 'Acceptance needs another review', detail: result.worktreeChanged && !result.comparisonIncomplete ? `A later provider job for “${task.title}” changed this retained worktree. Prior acceptance no longer covers its current contents.` : `A later provider job for “${task.title}” reused this retained worktree without a complete unchanged-content proof. Review its current contents before accepting again.`, kind: 'diff', source: 'observed', recordedAt: this.time() });
            this.activity(state, 'Prior acceptance invalidated', `${shared.title}: review the retained worktree after the job for “${task.title}”.`, shared.departmentId);
          }
        }
        if (!job.invalidated && task.status === 'review') this.createQA(state, task);
        this.release(state);
        task.updatedAt = this.time(); state.runtime.activeTaskId = null; this.refresh(state);
        this.activity(state, job.invalidated ? 'Interrupted output retained' : task.status === 'review' ? 'Provider output ready for review' : task.status === 'waiting' ? 'Provider needs founder direction' : 'Provider job failed', `${task.title}. ${result.workspacePath ? 'Isolated worktree retained for inspection.' : 'No successful validation is claimed.'}`, task.departmentId);
        await this.persistJob(job.invalidated ? 'provider_interrupted' : task.status === 'failed' ? 'provider_failed' : task.status === 'waiting' ? 'provider_direction' : 'provider_completed', job.invalidated ? 'Interrupted output retained' : task.status === 'failed' ? 'Provider job failed' : task.status === 'waiting' ? 'Provider needs founder direction' : 'Provider output ready for review', `${task.title}. Provider output and recorded evidence are retained; a provider exit is not proof that tests passed.`, 'The provider job result'); this.emit();
      });
    } catch (error) {
      await this.locked(async () => {
        const state = this.data.live; const task = state.tasks.find((item) => item.id === taskId);
        delete this.data.jobWorkspaces?.[taskId];
        if (task && !job.invalidated && task.status === 'running') { task.status = 'failed'; task.updatedAt = this.time(); task.artifact = boundArtifact([task.artifact, `Job failed: ${(error as Error).message}`].filter(Boolean).join('\n\n')); }
        else if (task && job.invalidated && task.status === 'running') { task.status = 'paused'; this.data.pausedFrom[task.id] = 'queued'; task.updatedAt = this.time(); }
        state.runtime.error = (error as Error).message; this.refresh(state);
        await this.persistJob('provider_error', 'Provider job error recorded', (error as Error).message, 'The error'); this.emit();
      }).catch((failure: unknown) => { console.error('Provider job error could not be recorded:', failure); });
    }
  }

  async tick(): Promise<void> {
    if (this.closed || this.data.activeMode !== 'live') return;
    const state = this.data.live, path = state.company.repoPath, connected = this.connected;
    if (!this.inspecting && !state.config.paused && state.config.autoInspect && path && state.runtime.nextCycleAt && this.now().getTime() >= Date.parse(state.runtime.nextCycleAt)) {
      this.inspecting = true;
      try { await this.dispatch({ type: 'inspect_repo' }); }
      catch (error) {
        // Record the failure and back off until the next cycle. If saving fails too (for example, the disk is full),
        // keep the error and back-off in memory and still notify subscribers instead of rejecting out of the timer.
        // close() may have run meanwhile (the dispatch then rejects with 503); never write over the shutdown state.
        // The founder may also have switched modes, or switched or reconnected repositories, during the scan; connect_repo inspects the repository itself, so discard it.
        await this.locked(async () => {
          if (this.closed || this.data.activeMode !== 'live' || this.data.live.company.repoPath !== path || this.connected !== connected) return;
          const live = this.data.live, message = (error as Error).message;
          live.runtime.error = message; live.runtime.nextCycleAt = new Date(this.now().getTime() + live.config.cycleSeconds * 1000).toISOString();
          try { await this.persist('inspection_error', 'Inspection error recorded', message); }
          catch (saveError) { this.unsaved.add(`The error could not be saved: ${(saveError as Error).message}`); }
          this.emit();
        });
      } finally { this.inspecting = false; }
    }
    this.pump();
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true; if (this.timer) clearInterval(this.timer);
    const job = this.job; if (job) { job.invalidated = true; job.controller.abort(); }
    try {
      await this.locked(async () => {
        const live = this.data.live;
        for (const task of live.tasks) if (task.status === 'running') { task.status = 'paused'; this.data.pausedFrom[task.id] = 'queued'; task.updatedAt = this.time(); }
        if (job) { live.runtime.status = 'interrupted'; live.runtime.error = 'Server shutdown interrupted the provider job. Review retained work before resuming.'; }
        live.runtime.activeTaskId = null; live.runtime.nextCycleAt = null;
        // Only an interrupted job forces a checkpoint; otherwise one is recorded only if closing changed something, so plain restarts keep the real history.
        await this.persist('shutdown', 'Workspace server closed', job ? 'A provider job was interrupted; review retained output before resuming.' : 'Server closed without an active provider job. No provider completion is implied.', job ? [this.data.activeMode] : []); this.emit();
      });
    } finally {
      // A failed shutdown save (for example, a full disk) still waits for the aborted job and settles its process groups; close() rejects only after that.
      if (job?.promise) await Promise.race([job.promise, new Promise<void>((resolve) => { const timer = setTimeout(resolve, 5000); timer.unref(); })]);
      // The process may exit before a pending 1 s SIGKILL escalation fires; finish it so provider group members that ignore SIGTERM do not outlive the server.
      await settleProviderKills();
      this.listeners.clear();
    }
  }
}
