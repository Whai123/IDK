import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Task } from '../../src/lib/types.ts';
import { WorkspaceEngine } from '../../server/engine.ts';
import type { EngineAdapters } from '../../server/engine.ts';
import { WorkspaceStore, freshWorkspace } from '../../server/store.ts';

// Shared engine fixture for tests/*.test.ts: a live workspace in a temp directory with fake adapters.
// The engine runs with { scheduler: false }; call engine.tick() to drive scheduled work.
export const now = '2026-10-11T00:00:00.000Z';
export function task(id: string, extra: Partial<Task> = {}): Task {
  return { id, title: id, description: 'Perform one scoped task.', departmentId: 'marketing', agentId: 'agent-marketing', status: 'proposed', priority: 'medium', source: 'founder', runType: 'cli', missionRevision: 1, dependsOn: [], requiresDirection: false, evidence: [], artifact: '', createdAt: now, updatedAt: now, ...extra };
}
export async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) { if (Date.now() >= deadline) throw new Error('Timed out waiting for the engine.'); await new Promise<void>((resolve) => setImmediate(resolve)); }
}
export async function fixture(t: TestContext, options: { tasks?: Task[]; jobWorkspaces?: Record<string, string>; run?: EngineAdapters['runProviderTask']; remove?: EngineAdapters['removeWorktree']; findings?: Awaited<ReturnType<EngineAdapters['inspectRepository']>>['findings']; now?: () => Date } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'startup-engine-')); const repo = join(directory, 'repo'); await mkdir(repo);
  const store = new WorkspaceStore(join(directory, 'state')); const saved = freshWorkspace();
  saved.activeMode = 'live'; saved.live.company.repoPath = repo; saved.live.company.mission = 'Make one useful developer product.'; saved.live.tasks = options.tasks ?? [];
  if (options.jobWorkspaces) saved.jobWorkspaces = options.jobWorkspaces;
  await store.save(saved);
  let inspections = 0; const calls: Parameters<EngineAdapters['runProviderTask']>[0][] = []; const removals: Parameters<EngineAdapters['removeWorktree']>[0][] = [];
  const adapters: EngineAdapters = {
    checkProviders: async () => [{ id: 'claude', installed: true, authenticated: true, detail: 'Fake test provider', checkedAt: now }, { id: 'codex', installed: true, authenticated: true, detail: 'Fake test provider', checkedAt: now }],
    inspectRepository: async (path) => { inspections++; return { repoPath: path, summary: 'Observed metadata only; no scripts run.', findings: options.findings ?? [] }; },
    runProviderTask: async (input) => { calls.push(input); return options.run ? options.run(input) : { exitCode: 0, stdout: 'A draft, not a verified test result.', stderr: '', workspacePath: join(directory, 'retained') }; },
    removeWorktree: async (input) => { removals.push(input); return options.remove ? options.remove(input) : { workspacePath: input.workspacePath, removedDirectory: null, pruned: true }; },
  };
  const engine = await WorkspaceEngine.open(store, adapters, { scheduler: false, ...(options.now ? { now: options.now } : {}) });
  t.after(async () => { await engine.close(); await rm(directory, { recursive: true, force: true }); });
  return { engine, store, repo, adapters, calls, removals, inspectionCount: () => inspections };
}
