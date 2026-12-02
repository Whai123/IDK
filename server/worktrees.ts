import { realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { ArtifactError, retainedWorktree } from './artifacts.ts';
import { runCommand } from './providers.ts';
import type { CommandRunner } from './providers.ts';

export interface WorktreeRemoval {
  /** The canonical path Git removed. */
  workspacePath: string;
  /** The emptied mkdtemp directory that held it, when that was removed too. */
  removedDirectory: string | null;
  /** Whether `git worktree prune` then succeeded. The worktree is removed either way. */
  pruned: boolean;
}

// runProviderTask creates each fresh worktree at mkdtemp(tmpdir()/startup-team-task-)/workspace.
const TASK_DIRECTORY = /^startup-team-task-[A-Za-z0-9]{6}$/;

/**
 * Removes one retained task worktree on the founder's explicit request. The path must pass the same checks as file inspection: a separate,
 * registered worktree of the connected repository, never the checkout itself. Besides that worktree, only its own now-empty mkdtemp
 * directory in tmpdir() and Git's stale worktree registrations are removed.
 */
export async function removeTaskWorktree(input: { repoPath: string; workspacePath: string }, runner: CommandRunner = runCommand): Promise<WorktreeRemoval> {
  const { repo, workspace } = await retainedWorktree(input.repoPath, input.workspacePath, runner);
  const directory = dirname(workspace), temporary = await realpath(tmpdir()).catch(() => null);
  let removed;
  try { removed = await runner('git', ['-c', 'core.fsmonitor=false', 'worktree', 'remove', '--force', workspace], { cwd: repo, timeoutMs: 120_000, outputLimitBytes: 65_536 }); }
  catch { throw new ArtifactError('Native Git is unavailable on this server. The worktree was not removed.', 503); }
  if (removed.exitCode !== 0 || removed.timedOut || removed.interrupted) throw new ArtifactError('Git could not remove the retained worktree. It may be locked, contain submodules, or be partly removed; check git worktree list in the connected repository.', 409);
  let removedDirectory: string | null = null;
  // rmdir removes only an empty directory, so anything else placed beside the worktree is kept.
  if (temporary && dirname(directory) === temporary && TASK_DIRECTORY.test(basename(directory))) {
    try { await rmdir(directory); removedDirectory = directory; } catch { /* Not empty, or already gone: keep it. */ }
  }
  let pruned = false;
  try { const prune = await runner('git', ['-c', 'core.fsmonitor=false', 'worktree', 'prune'], { cwd: repo, timeoutMs: 30_000, outputLimitBytes: 65_536 }); pruned = prune.exitCode === 0 && !prune.timedOut && !prune.interrupted; }
  catch { /* The worktree is already removed; report that pruning did not run. */ }
  return { workspacePath: workspace, removedDirectory, pruned };
}
