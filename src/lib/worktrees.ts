import type { Task, WorkspaceState } from './types.ts';

/**
 * Why the founder cannot remove this task's retained worktree now, or null when the `remove_worktree` action is allowed.
 * Shared by the UI, which offers the control only when this is null, and the server, which passes a canonical-path comparison as `same` and also refuses while a provider job is reserved.
 */
export function worktreeRemovalBlocker(state: WorkspaceState, task: Task, same: (path: string) => boolean = (path) => path === task.workspacePath): string | null {
  if (state.mode !== 'live') return 'Sample replay has no retained worktrees to remove.';
  if (!task.workspacePath) return 'This task has no retained worktree.';
  if (task.status === 'queued' || task.status === 'running') return 'This task is queued or running. Pause it, or wait for it to finish, before removing its worktree.';
  if (state.tasks.some((item) => item.status === 'running')) return 'A provider job is running. Wait for it to finish, or pause it, before removing a worktree.';
  // Another task that is not dismissed and records this worktree as its own or as its chosen handoff still relies on it.
  const others = state.tasks.filter((item) => item.id !== task.id && item.status !== 'dismissed' && [item.workspacePath, item.handoffWorkspacePath].some((value) => !!value && same(value)));
  if (others.length) return `Other tasks still use this worktree: ${others.map((item) => `“${item.title}”`).join(', ')}. It can be removed only when no other task that is not dismissed references it.`;
  return null;
}
