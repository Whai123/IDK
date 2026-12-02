import type { Task, WorkspaceState } from './types.ts';

/** Option ID prefix, followed by a task ID, of a "Choose a coherent worktree handoff" decision option that continues in that task's worktree. */
export const HANDOFF_WORKTREE = 'handoff:worktree:';

/**
 * The other tasks that record this task's worktree as their own or as their chosen handoff. Removing the worktree clears their records too,
 * so it is allowed only once each of them is done or dismissed; the UI's confirmation names the done ones.
 */
export function sharedWorktreeTasks(state: WorkspaceState, task: Task, same: (path: string) => boolean = (path) => path === task.workspacePath): Task[] {
  return state.tasks.filter((item) => item.id !== task.id && [item.workspacePath, item.handoffWorkspacePath].some((value) => !!value && same(value)));
}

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
  // A done or dismissed task is finished with a worktree it records, and removal clears its record (done tasks cannot be dismissed, so a done
  // engineering task and its done QA handoff must not block each other). Another task that is not dismissed still relies on the worktree when it
  // records it as its own or as its chosen handoff and is not done, when it is an unfinished task that would inherit it from this task or from a
  // done task whose own worktree it is (a delivery handoff such as QA, which can start only while that task records a worktree, or any implementation
  // follow-up left with no other prerequisite worktree, which would otherwise be offered only a hold) unless its founder chose a different worktree, or when such a decision asks about it.
  const shared = sharedWorktreeTasks(state, task, same);
  // A follow-up with another prerequisite in a different retained worktree can still be offered that one by its handoff decision, so it is not stranded.
  const otherWorktree = (item: Task) => item.dependsOn.some((id) => { const parent = state.tasks.find((candidate) => candidate.id === id); return !!parent && parent.runType === 'cli' && !!parent.workspacePath && !same(parent.workspacePath); });
  const owners = new Set([task.id, ...shared.filter((item) => item.status === 'done' && !!item.workspacePath && same(item.workspacePath)).map((item) => item.id)]);
  const others = state.tasks.filter((item) => item.id !== task.id && item.status !== 'dismissed' && (
    (item.status !== 'done' && shared.includes(item))
    || (item.status !== 'done' && (item.handoff === 'delivery' || item.runType === 'cli') && item.dependsOn.some((id) => owners.has(id)) && !(item.handoffWorkspacePath && !same(item.handoffWorkspacePath)) && (item.handoff === 'delivery' || !otherWorktree(item)))
    || offering.some((decision) => decision.taskIds.includes(item.id))));
  if (others.length) return `Other tasks still use this worktree: ${others.map((item) => `“${item.title}”`).join(', ')}. It can be removed only when every other task that references it is done or dismissed, and none waits to inherit it or has an open handoff decision that offers it.`;
  // The same holds for this task when it can still start again (it is not in review, done or dismissed) and continues from a done prerequisite whose
  // own worktree this is: removal clears that prerequisite's record, after which a delivery handoff can never start and any other follow-up is only offered a hold.
  const prerequisites = task.dependsOn.filter((id) => id !== task.id && owners.has(id)).map((id) => shared.find((item) => item.id === id)!);
  if (!['review', 'done', 'dismissed'].includes(task.status) && prerequisites.length) return `This task continues from the worktree of its done prerequisite ${prerequisites.map((item) => `“${item.title}”`).join(', ')}. Removing it clears that record too, so this task could never be retried. Dismiss this task first if it is no longer needed.`;
  return null;
}
