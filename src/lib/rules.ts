import type { Task, TaskStage } from './types.ts';

// Classification rules shared by the server (seed, engine) and the UI (mission map), so they cannot disagree.

const stageIds = new Set<TaskStage>(['idea', 'design', 'build', 'verify', 'launch', 'support', 'operations']);

/** Whether a role verifies delivered work: the engine gives such an engineering role the automatic QA handoff, and its engineering work is in the verify stage. */
export function isQualityRole(role: string): boolean {
  return /\b(qa|quality|test|tests|testing|testers?|verify|verifier|verification)\b/i.test(role);
}

/** Stages organize the work; only dependsOn establishes an actual handoff. An explicit stage wins. */
export function inferTaskStage(task: Pick<Task, 'departmentId' | 'title'> & Partial<Pick<Task, 'stage' | 'runType' | 'handoff'>>, role = ''): TaskStage {
  if (task.stage && stageIds.has(task.stage)) return task.stage;
  if (task.runType === 'audit') return 'operations';
  if (task.departmentId === 'engineering') return task.handoff === 'delivery' || isQualityRole(role) || /\b(qa|quality|verify|verification|acceptance|checks|tests?)\b/i.test(task.title) ? 'verify' : 'build';
  return ({ product: 'idea', design: 'design', marketing: 'launch', sales: 'launch', support: 'support', operations: 'operations' } as const)[task.departmentId];
}
