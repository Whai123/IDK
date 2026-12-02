import type { Task, WorkspaceState } from './types.ts';

/** Option ID prefix, followed by a task ID, of a "Choose a coherent worktree handoff" decision option that continues in that task's worktree. */
export const HANDOFF_WORKTREE = 'handoff:worktree:';

/**
 * Why the founder cannot remove this task's retained worktree now, or null when the `remove_worktree` action is allowed.
 * Shared by the UI, which offers the control only when this is null, and the server, which passes a canonical-path comparison as `same` and also refuses while a provider job is reserved.
 * The default string comparison matches the server's because providers record canonical worktree paths and the server canonicalizes saved ones when it opens.
 */
export function worktreeRemovalBlocker(state: WorkspaceState, task: Task, same: (path: string) => boolean = (path) => path === task.workspacePath): string | null {
  if (state.mode !== 'live') return 'Sample replay has no retained worktrees to remove.';
  if (!task.workspacePath) return 'This task has no retained worktree.';
  if (task.status === 'queued' || task.status === 'running') return 'This task is queued or running. Pause it, or wait for it to finish, before removing its worktree.';
  if (state.tasks.some((item) => item.status === 'running')) return 'A provider job is running. Wait for it to finish, or pause it, before removing a worktree.';
  // An open handoff decision that offers this worktree (through this task or another that records it) still relies on it for the tasks it asks about.
  const offers = (id: string) => { const source = state.tasks.find((item) => item.id === id); return id === task.id || (!!source?.workspacePath && same(source.workspacePath)); };
  const offering = state.decisions.filter((decision) => decision.status === 'open' && decision.options.some((option) => option.id.startsWith(HANDOFF_WORKTREE) && offers(option.id.slice(HANDOFF_WORKTREE.length))));
  // Another task that is not dismissed still relies on it when it records this worktree as its own or as its chosen handoff, when it is an
  // unfinished delivery handoff (such as QA) of this task, which can start only while this task has a worktree, or when such a decision asks about it.
  const others = state.tasks.filter((item) => item.id !== task.id && item.status !== 'dismissed' && (
    [item.workspacePath, item.handoffWorkspacePath].some((value) => !!value && same(value))
    || (item.handoff === 'delivery' && item.status !== 'done' && item.dependsOn.includes(task.id))
    || offering.some((decision) => decision.taskIds.includes(item.id))));
  if (others.length) return `Other tasks still use this worktree: ${others.map((item) => `“${item.title}”`).join(', ')}. It can be removed only when no other task that is not dismissed references it, waits to inherit it, or has an open handoff decision that offers it.`;
  return null;
}
