import { lstat, realpath, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { ArtifactError, retainedWorktree } from './artifacts.ts';
import { gitPath, runCommand } from './providers.ts';
import type { CommandRunner } from './providers.ts';

export interface WorktreeRemoval {
  /** The canonical path Git removed, or the recorded path when it was already missing. */
  workspacePath: string;
  /** The emptied mkdtemp directory that held it, when that was removed too. */
  removedDirectory: string | null;
  /** Whether `git worktree prune` then succeeded. The worktree is removed either way. */
  pruned: boolean;
  /** Whether the worktree directory was already missing, so nothing was deleted and only `git worktree prune` ran. */
  missing: boolean;
}

// runProviderTask creates each fresh worktree at mkdtemp(tmpdir()/startup-team-task-)/workspace.
const TASK_DIRECTORY = /^startup-team-task-[A-Za-z0-9]{6}$/;

// Git's stale worktree registrations, pruned from the connected checkout. Reports whether pruning succeeded; it never throws.
async function prune(repo: string, runner: CommandRunner): Promise<boolean> {
  try { const result = await runner('git', ['-c', 'core.fsmonitor=false', 'worktree', 'prune'], { cwd: repo, timeoutMs: 30_000, outputLimitBytes: 65_536 }); return result.exitCode === 0 && !result.timedOut && !result.interrupted; }
  catch { return false; }
}

/**
 * Removes one retained task worktree on the founder's explicit request. The path must pass the same checks as file inspection (retainedWorktree): a
 * separate worktree of the connected repository, never the checkout itself, reached through no symlink an agent could plant, with exactly one
 * registration, which is `workspaceGitDir` when the task recorded one. Besides that worktree, only its own now-empty mkdtemp directory in tmpdir()
 * and Git's stale worktree registrations are removed.
 * When the recorded path itself no longer exists (ENOENT) and the connected checkout does, nothing is deleted: only stale registrations are
 * pruned, so the engine can clear the record. Any other path, including a dangling symlink, still has to pass the checks.
 */
export async function removeTaskWorktree(input: { repoPath: string; workspacePath: string; workspaceGitDir?: string }, runner: CommandRunner = runCommand): Promise<WorktreeRemoval> {
  const absent = await lstat(input.workspacePath).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  const checkout = absent ? await realpath(input.repoPath).then(async (path) => (await stat(path)).isDirectory() ? path : null).catch(() => null) : null;
  // A missing connected repository falls through to retainedWorktree, which refuses it.
  if (checkout) {
    let root;
    try { root = await runner('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], { cwd: checkout, timeoutMs: 6000, outputLimitBytes: 8192 }); }
    catch { throw new ArtifactError('Native Git is unavailable on this server. The missing worktree’s record was not cleared.', 503); }
    // Prune only the connected checkout's own registrations, never those of a repository that merely encloses the path.
    if (root.exitCode !== 0 || root.timedOut || root.interrupted || root.truncated || await realpath(gitPath(root.stdout)).catch(() => null) !== checkout) throw new ArtifactError('The connected repository is no longer a Git checkout. The missing worktree’s record was not cleared.', 409);
    return { workspacePath: input.workspacePath, removedDirectory: null, pruned: await prune(checkout, runner), missing: true };
  }
  const { repo, workspace } = await retainedWorktree(input.repoPath, input.workspacePath, runner, input.workspaceGitDir);
  const directory = dirname(workspace), temporary = await realpath(tmpdir()).catch(() => null);
  // Git resolves the path it is given, so a symlink planted at it since the checks would make Git remove the worktree it leads to. Check once more
  // just before Git runs; a swap in the moment between this check and Git's own resolution is not caught.
  if (await realpath(input.workspacePath).catch(() => null) !== workspace) throw new ArtifactError('The task worktree’s recorded path changed during the removal checks, so the worktree was not removed.', 403);
  let removed;
  try { removed = await runner('git', ['-c', 'core.fsmonitor=false', 'worktree', 'remove', '--force', workspace], { cwd: repo, timeoutMs: 120_000, outputLimitBytes: 65_536 }); }
  catch { throw new ArtifactError('Native Git is unavailable on this server. The worktree was not removed.', 503); }
  if (removed.exitCode !== 0 || removed.timedOut || removed.interrupted) throw new ArtifactError('Git could not remove the retained worktree. It may be locked, contain submodules, or be partly removed; check git worktree list in the connected repository.', 409);
  let removedDirectory: string | null = null;
  // rmdir removes only an empty directory, so anything else placed beside the worktree is kept.
  if (temporary && dirname(directory) === temporary && TASK_DIRECTORY.test(basename(directory))) {
    try { await rmdir(directory); removedDirectory = directory; } catch { /* Not empty, or already gone: keep it. */ }
  }
  // The worktree is already removed, so a failed prune is reported, not thrown.
  return { workspacePath: workspace, removedDirectory, pruned: await prune(repo, runner), missing: false };
}
