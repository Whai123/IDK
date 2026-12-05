import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ActionResponse, HistoryCheckpoint, HistoryResponse, TeamTemplate, WorkspaceAction, WorkspaceState } from '../src/lib/types.ts';
import { LIMITS } from '../src/lib/limits.ts';

const apiUrl = 'http://127.0.0.1:4174';

async function state(request: APIRequestContext): Promise<WorkspaceState> {
  const response = await request.get(`${apiUrl}/api/state`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function act(request: APIRequestContext, action: WorkspaceAction): Promise<WorkspaceState> {
  const response = await request.post(`${apiUrl}/api/actions`, { data: action });
  expect(response.ok()).toBeTruthy();
  const body = await response.json() as ActionResponse;
  return body.state;
}

async function settings(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
}

async function connect(page: Page, repoPath: string) {
  await settings(page);
  await page.getByLabel('Repository path', { exact: true }).fill(repoPath);
  await page.getByRole('button', { name: 'Connect repository', exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  await act(request, { type: 'reset_demo' });
  await act(request, { type: 'set_config', config: { paused: true, autoInspect: false, allowProviderRuns: false } });
});

test('sample work stays labeled and department filtering includes marketing', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.getByText('Sample workspace', { exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: 'Departments', exact: true }).getByRole('button', { name: /^Marketing/ }).click();
  const tasks = page.getByTestId('task-card');
  await expect(tasks.first()).toBeVisible();
  const snapshot = await state(request);
  const marketingTasks = snapshot.tasks.filter(task => task.departmentId === 'marketing' && task.status !== 'dismissed');
  expect(marketingTasks.length).toBeGreaterThan(0);
  for (const task of marketingTasks) {
    await expect(tasks.filter({ hasText: task.title })).toBeVisible();
  }
  const otherTask = snapshot.tasks.find(task => task.departmentId === 'engineering' && task.status !== 'dismissed');
  expect(otherTask).toBeDefined();
  await expect(tasks.filter({ hasText: otherTask!.title })).toHaveCount(0);
});

test('founder direction persists across reload and unblocks its assigned work', async ({ page, request }) => {
  await page.goto('/');
  const before = await state(request);
  const decision = before.decisions.find(item => item.status === 'open');
  expect(decision).toBeDefined();
  const card = page.getByTestId('decision-card').filter({ hasText: decision!.title });
  await expect(card).toBeVisible();
  const direction = 'Focus on developer onboarding before launch campaigns.';
  await card.getByText('Give different direction', { exact: true }).click();
  await card.getByLabel('Your direction', { exact: true }).fill(direction);
  await card.getByRole('button', { name: 'Send direction', exact: true }).click();
  await expect.poll(async () => (await state(request)).decisions.find(item => item.id === decision!.id)?.status).toBe('resolved');
  await page.reload();
  const after = await state(request);
  const resolved = after.decisions.find(item => item.id === decision!.id);
  expect(resolved?.answer).toBe(direction);
  expect(resolved?.answeredAt).toBeTruthy();
  expect(after.messages.some(message => message.role === 'founder' && message.text.includes(direction))).toBeTruthy();
  for (const taskId of decision!.taskIds) {
    const task = after.tasks.find(item => item.id === taskId);
    if (task && task.status !== 'done' && task.status !== 'dismissed') {
      expect(task.requiresDirection).toBe(false);
      const dependenciesAccepted = task.dependsOn.every(id => after.tasks.find(item => item.id === id)?.status === 'done');
      if (dependenciesAccepted) expect(task.status).not.toBe('waiting');
      else expect(task.status).toBe('waiting');
    }
  }
});

test('changing mission records a new revision and pauses affected work', async ({ page, request }) => {
  await page.goto('/');
  const before = await state(request);
  const affected = before.tasks.filter(task => !['done', 'dismissed', 'failed'].includes(task.status));
  expect(affected.length).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Edit mission', exact: true }).click();
  const mission = 'Help a new contributor install this repository in two minutes.';
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Company mission', { exact: true }).fill(mission);
  await dialog.getByRole('button', { name: 'Save mission', exact: true }).click();
  await expect.poll(async () => (await state(request)).company.mission).toBe(mission);
  const after = await state(request);
  expect(after.company.missionRevision).toBe(before.company.missionRevision + 1);
  expect(after.tasks.filter(task => affected.some(previous => previous.id === task.id) && task.status === 'paused').length).toBeGreaterThan(0);
  expect(after.decisions.some(decision => decision.status === 'open')).toBeTruthy();
  await page.reload();
  await expect(page.getByText(mission, { exact: true }).first()).toBeVisible();
});

test('connecting a fixture repo yields observed evidence and dismissed proposals stay dismissed', async ({ page, request }) => {
  const fixture = await mkdtemp(join(tmpdir(), 'founder-workspace-repo-'));
  try {
    await writeFile(join(fixture, 'package.json'), JSON.stringify({
      name: 'browser-audit-fixture',
      version: '1.0.0',
      scripts: { test: 'node --test' },
    }, null, 2));
    execFileSync('git', ['init', '--quiet', fixture]);
    await page.goto('/');
    await connect(page, fixture);
    await expect.poll(async () => (await state(request)).company.repoPath).toBe(fixture);
    await page.getByRole('button', { name: 'Inspect repository', exact: true }).click();
    await expect.poll(async () => (await state(request)).tasks.filter(task => task.source === 'repo').length).toBeGreaterThan(0);
    const inspected = await state(request);
    expect(inspected.mode).toBe('live');
    expect(inspected.tasks.every(task => task.source !== 'sample')).toBeTruthy();
    const evidence = inspected.tasks.flatMap(task => task.evidence).filter(item => item.source === 'observed');
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.some(item => /package\.json|readme/i.test(`${item.label} ${item.detail}`))).toBeTruthy();
    expect(inspected.tasks.flatMap(task => task.evidence).some(item => item.source === 'sample')).toBe(false);
    const proposal = inspected.tasks.find(task => task.source === 'repo' && task.status === 'proposed');
    expect(proposal).toBeDefined();
    await page.getByRole('navigation', { name: 'Company', exact: true }).getByRole('button', { name: /^Overview/ }).click();
    const card = page.getByTestId('task-card').filter({ hasText: proposal!.title });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Dismiss proposal', exact: true }).click();
    await expect.poll(async () => (await state(request)).tasks.find(task => task.id === proposal!.id)?.status).toBe('dismissed');
    await act(request, { type: 'inspect_repo' });
    const reinspected = await state(request);
    expect(reinspected.tasks.find(task => task.id === proposal!.id)?.status).toBe('dismissed');
    expect(reinspected.tasks.filter(task => task.title === proposal!.title && task.status === 'proposed')).toHaveLength(0);
    await page.reload();
    await expect(page.getByTestId('task-card').filter({ hasText: proposal!.title })).toHaveCount(0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('mobile navigation opens and the workspace fits the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  const marketingNav = page.getByRole('navigation', { name: 'Departments', exact: true }).getByRole('button', { name: /^Marketing/ });
  await expect(marketingNav).toBeVisible();
  await marketingNav.click();
  await expect(page.getByTestId('task-card').first()).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('a shared team template carries roles without repository paths or execution state', async ({ request }) => {
  const before = await state(request);
  const response = await request.get(`${apiUrl}/api/template`);
  expect(response.ok()).toBeTruthy();
  const template = await response.json() as TeamTemplate;
  expect(template.agents).toHaveLength(before.agents.length);
  expect(template.agents.map(agent => agent.departmentId)).toEqual(before.agents.map(agent => agent.departmentId));
  expect(template.agents.map(agent => agent.provider)).toEqual(before.agents.map(agent => agent.provider));
  expect(template).not.toHaveProperty('repoPath');
  expect(template).not.toHaveProperty('tasks');
  expect(template).not.toHaveProperty('messages');
  expect(template).not.toHaveProperty('providers');
  expect(template.agents.every(agent => !('id' in agent))).toBeTruthy();
  const imported = await act(request, {
    type: 'import_template',
    template: { ...template, name: 'Imported test company', mission: 'Build a developer-friendly onboarding flow.' },
  });
  expect(imported.company.name).toBe('Imported test company');
  expect(imported.company.mission).toBe('Build a developer-friendly onboarding flow.');
  expect(imported.agents.map(agent => ({ ...agent, id: undefined }))).toEqual(template.agents.map(agent => ({ ...agent, id: undefined })));
});

async function openOffice(page: Page) {
  await page.getByRole('navigation', { name: 'Company', exact: true }).getByRole('button', { name: /^3D Office/ }).click();
  await expect(page.getByTestId('office-scene-host')).toBeVisible();
}

test('the office shows the configured departments and offers keyboard access to sample task evidence', async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/');
  await openOffice(page);
  const snapshot = await state(request);
  expect(snapshot.departments).toHaveLength(7);
  const canvas = page.getByTestId('office-canvas');
  await expect(canvas).toHaveAttribute('data-renderer-ready', 'true');
  await expect(canvas).toHaveAttribute('data-agent-count', String(snapshot.agents.length));
  await expect(page.getByText('Sample workspace', { exact: true }).first()).toBeVisible();
  for (const department of snapshot.departments) {
    await expect(page.getByRole('button', { name: `Select ${department.name} department`, exact: true })).toBeVisible();
  }
  const directory = page.getByLabel('Office team directory', { exact: true });
  for (const agent of snapshot.agents) {
    await expect(directory.getByRole('button', { name: `Select ${agent.name}`, exact: true })).toBeVisible();
  }
  const delivered = snapshot.tasks.find(task => ['review', 'done'].includes(task.status) && task.agentId && task.evidence.length > 0)!;
  expect(delivered).toBeDefined();
  const owner = snapshot.agents.find(agent => agent.id === delivered.agentId)!;
  const teammate = directory.getByRole('button', { name: `Select ${owner.name}`, exact: true });
  await teammate.focus();
  await teammate.press('Enter');
  const inspector = page.getByTestId('office-inspector');
  await expect(inspector.getByRole('heading', { name: owner.name, exact: true })).toBeVisible();
  await inspector.getByRole('button', { name: `Inspect task: ${delivered.title}`, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: delivered.title, exact: true })).toBeVisible();
  await dialog.getByRole('tab', { name: 'Evidence', exact: true }).click();
  await expect(dialog.getByText(delivered.evidence[0].label, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('article').filter({ hasText: delivered.evidence[0].label }).getByText('Sample', { exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('office state updates retain one canvas and leaving the view releases the old scene', async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/');
  await openOffice(page);
  const canvas = page.getByTestId('office-canvas');
  await expect(canvas).toHaveAttribute('data-renderer-ready', 'true');
  const originalCanvas = await canvas.elementHandle();
  const before = await state(request);
  const agent = before.agents.find(item => item.departmentId === 'marketing')!;
  await page.getByLabel('Office team directory', { exact: true }).getByRole('button', { name: `Select ${agent.name}`, exact: true }).click();
  await act(request, { type: 'update_agent', agentId: agent.id, name: 'Updated marketing lead' });
  await expect(page.getByTestId('office-inspector').getByRole('heading', { name: 'Updated marketing lead', exact: true })).toBeVisible();
  await act(request, { type: 'add_agent', name: 'New operations teammate', role: 'Release coordinator', departmentId: 'operations', provider: 'codex' });
  await expect(canvas).toHaveAttribute('data-agent-count', String(before.agents.length + 1));
  await expect(canvas).toHaveCount(1);
  expect(await originalCanvas!.evaluate(element => element === document.querySelector('[data-testid="office-canvas"]'))).toBe(true);
  await page.getByTestId('office-inspector').getByRole('button', { name: 'Edit teammate', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await originalCanvas!.evaluate(element => element === document.querySelector('[data-testid="office-canvas"]'))).toBe(true);
  const templateResponse = await request.get(`${apiUrl}/api/template`);
  expect(templateResponse.ok()).toBeTruthy();
  const template = await templateResponse.json() as TeamTemplate;
  const imported = await act(request, { type: 'import_template', template });
  // Import replaces role IDs: an old edit form must not turn into an add form.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const remapped = imported.agents.find(item => item.name === 'Updated marketing lead')!;
  expect(remapped.id).not.toBe(agent.id);
  expect(imported.agents.some(item => item.id === agent.id)).toBe(false);
  await expect(page.getByTestId('office-inspector').getByRole('heading', { name: remapped.name, exact: true })).toBeVisible();
  await expect(page.getByLabel('Office team directory', { exact: true }).getByRole('button', { name: `Select ${remapped.name}`, exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await originalCanvas!.evaluate(element => element === document.querySelector('[data-testid="office-canvas"]'))).toBe(true);
  await page.getByRole('navigation', { name: 'Company', exact: true }).getByRole('button', { name: /^Overview/ }).click();
  await expect(canvas).toHaveCount(0);
  expect(await originalCanvas!.evaluate(element => element.isConnected)).toBe(false);
  await openOffice(page);
  await expect(canvas).toHaveCount(1);
  await expect(canvas).toHaveAttribute('data-renderer-ready', 'true');
  await expect(canvas).toHaveAttribute('data-agent-count', String(before.agents.length + 1));
  expect(pageErrors).toEqual([]);
});

test('the office remains usable on mobile when WebGL is unavailable', async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, contextId: string, ...args: unknown[]) {
      if (contextId === 'webgl' || contextId === 'webgl2' || contextId === 'experimental-webgl') return null;
      return Reflect.apply(original, this, [contextId, ...args]);
    } as typeof HTMLCanvasElement.prototype.getContext;
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await openOffice(page);
  await expect(page.getByTestId('office-webgl-fallback')).toBeVisible();
  const snapshot = await state(request);
  const agent = snapshot.agents[0];
  await page.getByLabel('Office team directory', { exact: true }).getByRole('button', { name: `Select ${agent.name}`, exact: true }).click();
  const inspector = page.getByTestId('office-inspector');
  await expect(inspector.getByRole('heading', { name: agent.name, exact: true })).toBeVisible();
  const assigned = snapshot.tasks.find(task => task.agentId === agent.id)!;
  expect(assigned).toBeDefined();
  await inspector.getByRole('button', { name: `Inspect task: ${assigned.title}`, exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: assigned.title, exact: true })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  expect(pageErrors).toEqual([]);
});

async function mission(page: Page) {
  await page.getByRole('navigation', { name: 'Company', exact: true }).getByRole('button', { name: 'Mission', exact: true }).click();
}

test('mission planning connects task ownership, prerequisite work, and clearly sourced evidence', async ({ page, request }) => {
  const snapshot = await state(request);
  await page.goto('/');
  await mission(page);
  await expect(page.getByRole('heading', { name: snapshot.company.mission, exact: true }).first()).toBeVisible();
  const qa = snapshot.tasks.find(task => task.dependsOn.length && task.departmentId === 'engineering' && task.stage === 'verify')!;
  expect(qa).toBeDefined();
  await page.locator(`.mission-nodes [data-mission-task="${qa.id}"]`).click();
  const inspector = page.getByTestId('mission-task-inspector');
  await expect(inspector.getByRole('heading', { name: qa.title, exact: true })).toBeVisible();
  await expect(inspector).toContainText(snapshot.agents.find(agent => agent.id === qa.agentId)!.name);
  for (const dependencyId of qa.dependsOn) {
    await expect(inspector).toContainText(snapshot.tasks.find(task => task.id === dependencyId)!.title);
  }
  expect(qa.status).toBe('waiting');
  expect(qa.requiresDirection).toBe(false);
  const delivered = snapshot.tasks.find(task => ['review', 'done'].includes(task.status) && task.evidence.length)!;
  await page.locator(`.mission-nodes [data-mission-task="${delivered.id}"]`).click();
  await inspector.getByRole('button', { name: 'Open workbench', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: delivered.title, exact: true })).toBeVisible();
  await dialog.getByRole('tab', { name: 'Evidence', exact: true }).click();
  await expect(dialog.getByRole('article').filter({ hasText: delivered.evidence[0].label }).getByText('Sample', { exact: true })).toBeVisible();
});

test('a founder can create bounded dependent work without implicitly starting an AI job', async ({ page, request }) => {
  const before = await state(request);
  const owner = before.agents.find(agent => agent.role === 'Quality engineer')!;
  const dependency = before.tasks.find(task => task.id === 'demo-engineering')!;
  await page.goto('/');
  await mission(page);
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const title = 'Review the first-run setup instructions';
  const description = 'Review the documented setup commands after the first-run implementation. Report one reproducibility issue and its evidence.';
  await dialog.getByLabel('Task title', { exact: true }).fill(title);
  await dialog.getByLabel('Task description', { exact: true }).fill(description);
  await dialog.getByLabel('Department', { exact: true }).selectOption('engineering');
  await dialog.getByLabel('Owner', { exact: true }).selectOption(owner.id);
  await dialog.getByLabel('Priority', { exact: true }).selectOption('high');
  await dialog.getByLabel('Dependencies', { exact: true }).selectOption([dependency.id]);
  await dialog.getByLabel('Founder direction required', { exact: true }).check();
  await dialog.getByRole('button', { name: 'Create proposal', exact: true }).click();
  await expect.poll(async () => (await state(request)).tasks.some(task => task.title === title)).toBe(true);
  const after = await state(request);
  const created = after.tasks.find(task => task.title === title)!;
  expect(created.description).toBe(description);
  expect(created.departmentId).toBe('engineering');
  expect(created.agentId).toBe(owner.id);
  expect(created.dependsOn).toEqual([dependency.id]);
  expect(created.missionRevision).toBe(before.company.missionRevision);
  expect(created.status).toBe('waiting');
  expect(created.requiresDirection).toBe(true);
  expect(created.evidence).toHaveLength(0);
  expect(created.workspacePath).toBeUndefined();
  expect(after.config.allowProviderRuns).toBe(false);
  expect(after.decisions.some(decision => decision.status === 'open' && decision.taskIds.includes(created.id))).toBe(true);
  expect(after.activity.filter(event => event.title === 'Native provider job started')).toHaveLength(0);
  await page.reload();
  await mission(page);
  await page.locator(`.mission-nodes [data-mission-task="${created.id}"]`).click();
  await expect(page.getByTestId('mission-task-inspector').getByRole('heading', { name: title, exact: true })).toBeVisible();
});

test('a direction choice shows affected work and retains unresolved QA dependencies', async ({ page, request }) => {
  const before = await state(request);
  const decision = before.decisions.find(item => item.id === 'demo-launch-channel')!;
  await page.goto('/');
  const card = page.getByTestId('decision-card').filter({ hasText: decision.title });
  const impact = card.getByTestId('decision-impact');
  await expect(impact).toBeVisible();
  for (const taskId of decision.taskIds) {
    await expect(impact).toContainText(before.tasks.find(task => task.id === taskId)!.title);
  }
  const blocked = before.tasks.find(task => decision.taskIds.includes(task.id) && task.dependsOn.some(id => before.tasks.find(parent => parent.id === id)?.status !== 'done'))!;
  const prerequisite = before.tasks.find(task => task.id === blocked.dependsOn[0])!;
  await expect(impact).toContainText(prerequisite.title);
  const recommendation = decision.options.find(option => option.id === decision.recommendationId)!;
  await card.locator(`[data-option="${recommendation.id}"]`).click();
  await expect.poll(async () => (await state(request)).decisions.find(item => item.id === decision.id)?.status).toBe('resolved');
  const after = await state(request);
  const unchangedPrerequisite = after.tasks.find(task => task.id === prerequisite.id)!;
  expect(unchangedPrerequisite.status).toBe(prerequisite.status);
  const stillBlocked = after.tasks.find(task => task.id === blocked.id)!;
  expect(stillBlocked.requiresDirection).toBe(false);
  expect(stillBlocked.status).toBe('waiting');
  await mission(page);
  await page.locator(`.mission-nodes [data-mission-task="${blocked.id}"]`).click();
  await expect(page.getByTestId('mission-task-inspector')).toContainText(prerequisite.title);
});

test('an HTML workbench preview is interactive while isolating the workspace and blocking external fetches', async ({ page, request }) => {
  const snapshot = await state(request);
  const task = snapshot.tasks.find(item => ['review', 'done'].includes(item.status) && item.departmentId === 'product')!;
  const html = '<!doctype html><html><body><h1>Sample interactive preview</h1><button id="increment">Try preview</button><output id="count">0</output><script>let previewClicks=0;document.getElementById("increment").addEventListener("click",()=>{document.getElementById("count").textContent=String(++previewClicks)});document.documentElement.dataset.previewReady="true";</script></body></html>';
  await act(request, { type: 'set_task_preview', taskId: task.id, html });
  let escapedNetworkRequests = 0;
  await page.route('https://preview-network.invalid/**', async route => {
    escapedNetworkRequests++;
    await route.fulfill({ status: 200, body: 'The preview should not reach this route.' });
  });
  await page.goto('/');
  await page.getByTestId('task-card').filter({ hasText: task.title }).getByRole('button', { name: 'View evidence', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'App preview', exact: true }).click();
  const iframe = dialog.getByTestId('task-app-preview');
  await expect(iframe).toBeVisible();
  const sandbox = (await iframe.getAttribute('sandbox'))!.split(/\s+/);
  expect(sandbox).toContain('allow-scripts');
  expect(sandbox).not.toContain('allow-same-origin');
  expect(sandbox).not.toContain('allow-top-navigation');
  const preview = page.frameLocator('iframe[title="Isolated app preview"]');
  await expect(preview.locator('html')).toHaveAttribute('data-preview-ready', 'true');
  await preview.getByRole('button', { name: 'Try preview', exact: true }).click();
  await expect(preview.locator('#count')).toHaveText('1');
  const frame = await (await iframe.elementHandle())!.contentFrame();
  expect(frame).not.toBeNull();
  const isolation = await frame!.evaluate(async () => {
    let parentBlocked = false;
    try { void parent.document.body; } catch { parentBlocked = true; }
    let networkBlocked = false;
    try { await fetch('https://preview-network.invalid/probe'); } catch { networkBlocked = true; }
    return { parentBlocked, networkBlocked, origin: window.origin };
  });
  expect(isolation).toEqual({ parentBlocked: true, networkBlocked: true, origin: 'null' });
  expect(escapedNetworkRequests).toBe(0);
  expect((await state(request)).tasks.find(item => item.id === task.id)?.preview?.source).toBe('sample');
});

test('a recorded checkpoint stays read-only while current mission and task state advance', async ({ page, request }) => {
  const capturedMission = 'Captured mission: make first-run setup reproducible.';
  await act(request, { type: 'set_mission', mission: capturedMission });
  const historyResponse = await request.get(`${apiUrl}/api/history`);
  expect(historyResponse.ok()).toBeTruthy();
  const history = await historyResponse.json() as HistoryResponse;
  const checkpointResponse = await request.get(`${apiUrl}/api/history/${history.entries[0].id}`);
  expect(checkpointResponse.ok()).toBeTruthy();
  const checkpoint = await checkpointResponse.json() as HistoryCheckpoint;
  expect(checkpoint.snapshot.company.mission).toBe(capturedMission);
  const task = checkpoint.snapshot.tasks.find(item => item.id === 'demo-engineering')!;
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Management', exact: true }).getByRole('button', { name: 'Timeline', exact: true }).click();
  await page.locator(`[data-testid="history-entry"][data-history-id="${checkpoint.id}"]`).click();
  await expect(page.getByText('Read-only replay', { exact: true })).toBeVisible();
  await mission(page);
  await expect(page.getByRole('heading', { name: capturedMission, exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create task', exact: true })).toBeDisabled();
  await page.locator(`.mission-nodes [data-mission-task="${task.id}"]`).click();
  await expect(page.getByTestId('mission-task-inspector').getByRole('heading', { name: task.title, exact: true })).toBeVisible();
  const currentMission = 'Current mission: prioritize the repository quickstart.';
  await act(request, { type: 'set_mission', mission: currentMission });
  await act(request, { type: 'task_action', taskId: task.id, action: 'dismiss' });
  await expect(page.getByRole('heading', { name: capturedMission, exact: true }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: currentMission, exact: true })).toHaveCount(0);
  const retainedResponse = await request.get(`${apiUrl}/api/history/${checkpoint.id}`);
  expect(retainedResponse.ok()).toBeTruthy();
  const retained = await retainedResponse.json() as HistoryCheckpoint;
  expect(retained.snapshot).toEqual(checkpoint.snapshot);
  expect((await state(request)).tasks.find(item => item.id === task.id)?.status).toBe('dismissed');
  await page.getByRole('button', { name: 'Return to live', exact: true }).click();
  await expect(page.getByText('Read-only replay', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: currentMission, exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create task', exact: true })).toBeEnabled();
});

test('historical workbench previews show captured HTML rather than the current artifact', async ({ page, request }) => {
  const task = (await state(request)).tasks.find(item => ['review', 'done'].includes(item.status) && item.departmentId === 'product')!;
  await act(request, { type: 'set_task_preview', taskId: task.id, html: '<!doctype html><h1>Captured preview version</h1>' });
  const historyResponse = await request.get(`${apiUrl}/api/history`);
  expect(historyResponse.ok()).toBeTruthy();
  const history = await historyResponse.json() as HistoryResponse;
  const checkpointId = history.entries[0].id;
  await act(request, { type: 'set_task_preview', taskId: task.id, html: '<!doctype html><h1>Current preview version</h1>' });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Management', exact: true }).getByRole('button', { name: 'Timeline', exact: true }).click();
  await page.locator(`[data-testid="history-entry"][data-history-id="${checkpointId}"]`).click();
  await expect(page.getByText('Read-only replay', { exact: true })).toBeVisible();
  await mission(page);
  await page.locator(`.mission-nodes [data-mission-task="${task.id}"]`).click();
  await page.getByTestId('mission-task-inspector').getByRole('button', { name: 'Open workbench', exact: true }).click();
  await page.getByRole('dialog').getByRole('tab', { name: 'App preview', exact: true }).click();
  const historicalIframe = page.getByRole('dialog').getByTestId('task-app-preview');
  await expect(historicalIframe).toHaveAttribute('src', new RegExp(`checkpoint=${checkpointId}`));
  await expect(page.frameLocator('iframe[title="Isolated app preview"]').getByRole('heading', { name: 'Captured preview version', exact: true })).toBeVisible();
  await expect(page.frameLocator('iframe[title="Isolated app preview"]').getByRole('heading', { name: 'Current preview version', exact: true })).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.getByRole('button', { name: 'Return to live', exact: true }).click();
  await page.locator(`.mission-nodes [data-mission-task="${task.id}"]`).click();
  await page.getByTestId('mission-task-inspector').getByRole('button', { name: 'Open workbench', exact: true }).click();
  await page.getByRole('dialog').getByRole('tab', { name: 'App preview', exact: true }).click();
  await expect(page.frameLocator('iframe[title="Isolated app preview"]').getByRole('heading', { name: 'Current preview version', exact: true })).toBeVisible();
});

test('form controls accept only what the server accepts and provider labels come from one list', async ({ page }) => {
  await page.goto('/');
  await settings(page);
  await expect(page.getByLabel('Company name', { exact: true })).toHaveAttribute('maxlength', String(LIMITS.companyNameChars));
  await expect(page.getByLabel('Repository path', { exact: true })).toHaveAttribute('maxlength', String(LIMITS.repoPathChars));
  await expect(page.getByLabel('Run interval (seconds)', { exact: true })).toHaveAttribute('max', String(LIMITS.cycleSecondsMax));
  const providers = page.locator('.provider-card strong');
  await expect(providers).toHaveText(['Claude Code', 'Codex']);
  await mission(page);
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Task title', { exact: true })).toHaveAttribute('maxlength', String(LIMITS.taskTitleChars));
  await expect(dialog.getByLabel('Task description', { exact: true })).toHaveAttribute('maxlength', String(LIMITS.taskDescriptionChars));
});

test('workspace updates re-render around an open preview without reloading it', async ({ page, request }) => {
  const snapshot = await state(request);
  const task = snapshot.tasks.find(item => item.status === 'review')!;
  const decision = snapshot.decisions.find(item => item.status === 'open')!;
  expect(task).toBeDefined();
  expect(decision).toBeDefined();
  const html = '<!doctype html><html><body><h1>Stateful preview</h1><button id="increment">Count clicks</button><output id="count">0</output><script>let clicks=0;document.getElementById("increment").addEventListener("click",()=>{document.getElementById("count").textContent=String(++clicks)});document.documentElement.dataset.previewReady="true";</script></body></html>';
  await act(request, { type: 'set_task_preview', taskId: task.id, html });
  await page.goto('/');
  await page.getByTestId('task-card').filter({ hasText: task.title }).getByRole('button', { name: 'View evidence', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'App preview', exact: true }).click();
  const iframe = dialog.getByTestId('task-app-preview');
  const preview = page.frameLocator('iframe[title="Isolated app preview"]');
  await expect(preview.locator('html')).toHaveAttribute('data-preview-ready', 'true');
  await preview.getByRole('button', { name: 'Count clicks', exact: true }).click();
  await expect(preview.locator('#count')).toHaveText('1');
  const originalFrame = await iframe.elementHandle();
  const decisionCard = page.getByTestId('decision-card').filter({ hasText: decision.title });
  await expect(decisionCard).toHaveCount(1);
  // Unrelated workspace changes must reach the rest of the UI while the preview keeps its in-page state.
  await act(request, { type: 'resolve_decision', decisionId: decision.id, optionId: decision.options[0].id });
  await expect(decisionCard).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('task-app-preview');
  await act(request, { type: 'send_message', text: 'Keep the preview open while the team keeps working.' });
  await act(request, { type: 'task_action', taskId: task.id, action: 'accept' });
  await expect(dialog.locator('.workbench-meta .status-label')).toHaveText('Accepted');
  await expect(dialog.getByRole('button', { name: 'Accept delivery', exact: true })).toHaveCount(0);
  await expect(preview.locator('#count')).toHaveText('1');
  await expect(iframe).toHaveCount(1);
  expect(await originalFrame!.evaluate(element => element === document.querySelector('[data-testid="task-app-preview"]'))).toBe(true);
  await preview.getByRole('button', { name: 'Count clicks', exact: true }).click();
  await expect(preview.locator('#count')).toHaveText('2');
  // Changing the previewed content itself still loads the new document.
  await act(request, { type: 'set_task_preview', taskId: task.id, html: '<!doctype html><h1>Replaced preview</h1>' });
  await expect(preview.getByRole('heading', { name: 'Replaced preview', exact: true })).toBeVisible();
  await expect(preview.locator('#count')).toHaveCount(0);
});

test('keyboard focus stays in the workbench when an update keeps the preview', async ({ page, request }) => {
  const snapshot = await state(request);
  const task = snapshot.tasks.find(item => item.status === 'review')!;
  const decision = snapshot.decisions.find(item => item.status === 'open')!;
  expect(task).toBeDefined();
  expect(decision).toBeDefined();
  await act(request, { type: 'set_task_preview', taskId: task.id, html: '<!doctype html><h1>Focus preview</h1>' });
  await page.goto('/');
  await page.getByTestId('task-card').filter({ hasText: task.title }).getByRole('button', { name: 'View evidence', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'App preview', exact: true }).click();
  const iframe = dialog.getByTestId('task-app-preview');
  await expect(iframe).toBeVisible();
  const originalFrame = await iframe.elementHandle();
  const focusInDialog = () => page.evaluate(() => document.querySelector('dialog')!.contains(document.activeElement));
  // The summary has no id to restore, so an update that replaces it must still leave focus in the open dialog.
  await dialog.locator('summary').filter({ hasText: 'Edit attached HTML' }).focus();
  await act(request, { type: 'resolve_decision', decisionId: decision.id, optionId: decision.options[0].id });
  await expect(page.getByTestId('decision-card').filter({ hasText: decision.title })).toHaveCount(0);
  expect(await focusInDialog()).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Close dialog', exact: true })).toBeFocused();
  // The busy render disables the focused action, so focus cannot follow it by id.
  await dialog.getByRole('button', { name: 'Accept delivery', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.workbench-meta .status-label')).toHaveText('Accepted');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  expect(await originalFrame!.evaluate(element => element === document.querySelector('[data-testid="task-app-preview"]'))).toBe(true);
  expect(await focusInDialog()).toBe(true);
});

test('a live task worktree is removed from the workbench only after an explicit unmerged-changes warning and never during replay', async ({ page, request }) => {
  // Only a native provider run records a worktree, so the browser is served a live state with one through intercepted API routes.
  const live = structuredClone(await state(request));
  live.mode = 'live'; live.company.repoPath = '/fixture/repo';
  for (const item of live.tasks) { if (item.status === 'running') item.status = 'paused'; delete item.workspacePath; delete item.handoffWorkspacePath; }
  const task = live.tasks.find(item => item.status === 'review')!;
  task.workspacePath = '/tmp/startup-team-task-<b>fixture</b>/workspace';
  // A done task that records the same worktree (as a done QA handoff does) does not block removal; the confirmation names it because its record is cleared too.
  const sharer = live.tasks.find(item => item.id !== task.id && !item.dependsOn.includes(task.id))!;
  sharer.status = 'done'; sharer.title = 'Verify <i>shared</i> delivery'; sharer.workspacePath = task.workspacePath;
  const removed = structuredClone(live); delete removed.tasks.find(item => item.id === task.id)!.workspacePath; delete removed.tasks.find(item => item.id === sharer.id)!.workspacePath;
  const checkpoint: HistoryCheckpoint = { id: 'fixture-worktree-checkpoint', recordedAt: '2026-01-01T00:00:00.000Z', kind: 'provider_completed', title: 'Fixture worktree checkpoint', detail: 'Intercepted fixture.', source: 'live', taskIds: [task.id], decisionIds: [], missionRevision: live.company.missionRevision, limitations: [], snapshot: live };
  const posted: unknown[] = []; let refuse = true;
  await page.route('**/api/state', route => route.fulfill({ json: live }));
  await page.route('**/api/events', route => route.fulfill({ headers: { 'Content-Type': 'text/event-stream' }, body: `retry: 600000\n\nevent: state\ndata: ${JSON.stringify(live)}\n\n` }));
  await page.route('**/api/tasks/*/files', route => route.fulfill({ json: { taskId: task.id, files: [], truncated: false } }));
  await page.route('**/api/history', route => route.fulfill({ json: { entries: [{ ...checkpoint, snapshot: undefined }], retainedLimit: 80, droppedCount: 0 } }));
  await page.route(`**/api/history/${checkpoint.id}`, route => route.fulfill({ json: checkpoint }));
  await page.route('**/api/actions', async route => {
    posted.push(route.request().postDataJSON());
    if (refuse) { refuse = false; await route.fulfill({ status: 409, json: { error: 'Fixture refusal: another task still uses this worktree.' } }); return; }
    await route.fulfill({ json: { state: removed, notice: 'Retained worktree removed. Recorded reports and evidence remain in the workbench.' } });
  });
  const openFiles = async () => {
    await mission(page);
    await page.locator(`.mission-nodes [data-mission-task="${task.id}"]`).click();
    await page.getByTestId('mission-task-inspector').getByRole('button', { name: 'Open workbench', exact: true }).click();
    await page.getByRole('dialog').getByRole('tab', { name: 'Code & diff', exact: true }).click();
  };
  await page.goto('/');
  await openFiles();
  const dialog = page.getByRole('dialog'), warning = dialog.getByText(/Unmerged changes in this worktree will be lost/);
  await expect(dialog.locator('.worktree-removal code')).toHaveText(task.workspacePath);
  await dialog.getByRole('button', { name: 'Remove worktree', exact: true }).click();
  await expect(warning).toBeVisible();
  await expect(dialog.getByText('Removing it also clears the worktree record of this done task: “Verify <i>shared</i> delivery”.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep worktree', exact: true }).click();
  await expect(warning).toHaveCount(0);
  expect(posted).toEqual([]);
  await dialog.getByRole('button', { name: 'Remove worktree', exact: true }).click();
  await dialog.getByRole('button', { name: 'Remove worktree and lose unmerged changes', exact: true }).click();
  await expect(page.getByText('Fixture refusal: another task still uses this worktree.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Remove worktree', exact: true }).click();
  await dialog.getByRole('button', { name: 'Remove worktree and lose unmerged changes', exact: true }).click();
  await expect(page.getByText('Retained worktree removed. Recorded reports and evidence remain in the workbench.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Remove worktree', exact: true })).toHaveCount(0);
  expect(posted).toEqual([{ type: 'remove_worktree', taskId: task.id }, { type: 'remove_worktree', taskId: task.id }]);
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.getByRole('navigation', { name: 'Management', exact: true }).getByRole('button', { name: 'Timeline', exact: true }).click();
  await page.locator(`[data-testid="history-entry"][data-history-id="${checkpoint.id}"]`).click();
  await expect(page.getByText('Read-only replay', { exact: true })).toBeVisible();
  await openFiles();
  await expect(dialog.getByText(/Current worktree files are unavailable during replay/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Remove worktree/ })).toHaveCount(0);
  expect(posted).toHaveLength(2);
});

test('live updates resume after the event stream is refused once', async ({ page, request }) => {
  // The dev proxy answers 502 while the API starts or restarts, and a non-200 reply closes an EventSource for good.
  let refusals = 0;
  await page.route('**/api/events', async route => {
    if (refusals === 0) { refusals++; await route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad gateway' }); return; }
    await route.continue();
  });
  await page.goto('/');
  await expect(page.locator('.connection-status')).toHaveText('Connected');
  expect(refusals).toBe(1);
  const name = 'Renamed after the stream recovered';
  await act(request, { type: 'rename_company', name });
  await expect(page.locator('.breadcrumb-company')).toHaveText(name);
});

async function refuseCreateTask(page: Page, request: APIRequestContext) {
  const marketer = (await state(request)).agents.find(agent => agent.enabled && agent.departmentId === 'marketing')!;
  expect(marketer).toBeDefined();
  await mission(page);
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Task title', { exact: true }).fill('Owner from another department');
  await dialog.getByLabel('Task description', { exact: true }).fill('The server refuses an owner outside the chosen department.');
  await dialog.getByLabel('Department', { exact: true }).selectOption('engineering');
  await dialog.getByLabel('Owner', { exact: true }).selectOption(marketer.id);
  await dialog.getByRole('button', { name: 'Create proposal', exact: true }).click();
  return dialog;
}

test('a refusal for an action taken in a dialog is shown, announced and dismissable inside that dialog', async ({ page, request }) => {
  await page.goto('/');
  const dialog = await refuseCreateTask(page, request);
  // Everything outside a modal dialog sits under its backdrop and is inert, so the notice must be inside the dialog.
  const alert = dialog.getByRole('alert');
  await expect(alert).toHaveText('Choose an enabled teammate in this department.');
  await expect(alert).toBeInViewport();
  expect(await alert.evaluate(element => { const box = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)); })).toBe(true);
  await alert.getByRole('button', { name: 'Dismiss notification', exact: true }).click();
  await expect(page.locator('.toast')).toHaveCount(0);
  await expect(dialog.getByLabel('Task title', { exact: true })).toHaveValue('Owner from another department');
  // With no dialog open, a notice is still shown in the page.
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Play sample step', exact: true }).click();
  await expect(page.locator('#app > .toast')).toBeVisible();
});

test('keyboard focus returns to the action button once the workspace responds', async ({ page }) => {
  await page.goto('/');
  const toggle = page.locator('#pause-team');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveText('Pause team');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveText('Resume team');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(toggle).toBeFocused();
  // An action that closes its dialog returns focus to the control that opened the dialog.
  await page.locator('#edit-mission').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Company mission', { exact: true }).fill('Help a new contributor install this repository in two minutes.');
  await dialog.getByRole('button', { name: 'Save mission', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(page.locator('#edit-mission')).toBeFocused();
});

test('an unsaved Sample settings choice does not carry into the Live workspace', async ({ page, request }) => {
  await act(request, { type: 'set_mode', mode: 'live' });
  const original = (await state(request)).config;
  await act(request, { type: 'set_mode', mode: 'demo' });
  try {
    await page.goto('/');
    await settings(page);
    await page.getByLabel('Company name', { exact: true }).fill('A sample company name draft');
    await page.locator('#provider-runs').check();
    await page.getByRole('button', { name: 'Save runtime settings', exact: true }).click();
    await expect(page.locator('.toast-error')).toHaveText('Provider execution is unavailable in sample replay.');
    await page.getByRole('button', { name: 'Dismiss notification', exact: true }).click();
    const live = page.getByRole('group', { name: 'Workspace mode', exact: true }).getByRole('button', { name: 'Live', exact: true });
    await live.click();
    await expect(live).toHaveAttribute('aria-pressed', 'true');
    const snapshot = await state(request);
    expect(snapshot.config.allowProviderRuns).toBe(false);
    await expect(page.locator('#provider-runs')).not.toBeChecked();
    await expect(page.getByLabel('Company name', { exact: true })).toHaveValue(snapshot.company.name);
    await page.getByLabel('Run interval (seconds)', { exact: true }).fill(String(original.cycleSeconds + 1));
    await page.getByRole('button', { name: 'Save runtime settings', exact: true }).click();
    await expect.poll(async () => (await state(request)).config.cycleSeconds).toBe(original.cycleSeconds + 1);
    expect((await state(request)).config.allowProviderRuns).toBe(false);
  } finally {
    await act(request, { type: 'set_mode', mode: 'live' });
    await act(request, { type: 'set_config', config: { allowProviderRuns: original.allowProviderRuns, autoInspect: original.autoInspect, cycleSeconds: original.cycleSeconds } });
  }
});

test('revising after a mission change asks for the revisions and records them with that choice', async ({ page, request }) => {
  await act(request, { type: 'set_mission', mission: 'Help a new contributor install this repository in two minutes.' });
  const decision = (await state(request)).decisions.find(item => item.status === 'open' && item.options.some(option => option.id === 'revise'))!;
  expect(decision).toBeDefined();
  const posted: unknown[] = [];
  page.on('request', sent => { if (sent.method() === 'POST' && sent.url().endsWith('/api/actions')) posted.push(sent.postDataJSON()); });
  await page.goto('/');
  const card = page.getByTestId('decision-card').filter({ hasText: decision.title });
  await card.locator('[data-option="revise"]').click();
  const field = card.getByLabel('Your direction', { exact: true });
  await expect(field).toBeFocused();
  expect(posted).toEqual([]);
  const revisions = 'Rewrite the onboarding checklist for the new mission first.';
  await field.fill(revisions);
  await card.getByRole('button', { name: 'Send direction', exact: true }).click();
  await expect.poll(async () => (await state(request)).decisions.find(item => item.id === decision.id)?.status).toBe('resolved');
  expect((await state(request)).decisions.find(item => item.id === decision.id)?.answer).toBe(`Revise before continuing: ${revisions}`);
  expect(posted).toEqual([{ type: 'resolve_decision', decisionId: decision.id, optionId: 'revise', answer: revisions }]);
});

test('an unrelated update keeps an open dialog scrolled to the focused field', async ({ page, request }) => {
  await page.setViewportSize({ width: 1366, height: 700 });
  await page.goto('/');
  await mission(page);
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const toggle = dialog.getByLabel('Founder direction required', { exact: true });
  await toggle.focus();
  const before = await dialog.evaluate(element => { element.scrollTop = element.scrollHeight; (window as unknown as { replacedDialog: Element }).replacedDialog = element; return element.scrollTop; });
  expect(before).toBeGreaterThan(0);
  await act(request, { type: 'send_message', text: 'An update from elsewhere while the form is open.' });
  await page.waitForFunction(() => document.querySelector('dialog') !== (window as unknown as { replacedDialog: Element }).replacedDialog);
  expect(await dialog.evaluate(element => element.scrollTop)).toBe(before);
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport();
});

test('a server notice stays after an earlier error toast would have expired', async ({ page, request }) => {
  await page.clock.install();
  await page.goto('/');
  const dialog = await refuseCreateTask(page, request);
  await expect(page.locator('.toast-error')).toHaveText('Choose an enabled teammate in this department.');
  await dialog.getByLabel('Owner', { exact: true }).selectOption('');
  await dialog.getByRole('button', { name: 'Create proposal', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const notice = page.locator('.toast');
  await expect(notice).toHaveText('Work recorded. No provider was invoked.');
  // The error toast's 10 s timer must not dismiss the later notice, which stays until dismissed or replaced.
  await page.clock.runFor(11_000);
  await expect(notice).toHaveText('Work recorded. No provider was invoked.');
});

test('long unbroken task and teammate text wraps instead of widening the page', async ({ page, request }) => {
  const title = 'Fix src/components/onboarding/FirstRunChecklistController.tsx';
  const created = await act(request, { type: 'create_task', title, description: 'Reported in https://github.com/northstar-studio/web-app/issues/1234#issuecomment-1987654321 by a customer.', departmentId: 'engineering', priority: 'medium', dependsOn: [], requiresDirection: false });
  const task = created.tasks.find(item => item.title === title)!;
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await mission(page);
  await page.locator(`.mission-nodes [data-mission-task="${task.id}"]`).click();
  const heading = page.getByTestId('mission-task-inspector').getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  expect(await heading.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  expect(await overflow()).toBeLessThanOrEqual(1);
  const agent = created.agents.find(item => item.departmentId === 'engineering')!;
  const name = 'N'.repeat(LIMITS.agentNameChars);
  await act(request, { type: 'update_agent', agentId: agent.id, name, role: 'R'.repeat(200) });
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.getByRole('navigation', { name: 'Management', exact: true }).getByRole('button', { name: /^Team/ }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);
});

test('keyboard focus returns to an action button in a dialog that stays open', async ({ page, request }) => {
  const proposal = (await state(request)).tasks.find(task => task.status === 'proposed')!;
  expect(proposal).toBeDefined();
  await page.goto('/');
  await page.getByTestId('task-card').filter({ hasText: proposal.title }).locator('[data-open-task]').click();
  const dialog = page.getByRole('dialog');
  // The team is paused, so Start is refused and the workbench stays open: focus must be on Start again, not on Close dialog.
  const start = dialog.getByRole('button', { name: 'Start task', exact: true });
  await start.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Resume the team before starting tasks.');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(start).toBeFocused();
  // A dismissed task has no actions left, and its proposal card behind the dialog is gone too, which shifts positional ids.
  // Focus stays where the dialog puts it (Close dialog), never on another button that took the old id.
  await dialog.getByRole('button', { name: 'Dismiss task', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.workbench-meta .status-label')).toHaveText('Dismissed');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Close dialog', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  // A refused Create proposal keeps focus on that button, so Enter retries instead of closing the dialog.
  const marketer = (await state(request)).agents.find(agent => agent.enabled && agent.departmentId === 'marketing')!;
  await mission(page);
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  await dialog.getByLabel('Task title', { exact: true }).fill('Owner from another department');
  await dialog.getByLabel('Task description', { exact: true }).fill('The server refuses an owner outside the chosen department.');
  await dialog.getByLabel('Department', { exact: true }).selectOption('engineering');
  await dialog.getByLabel('Owner', { exact: true }).selectOption(marketer.id);
  const create = dialog.getByRole('button', { name: 'Create proposal', exact: true });
  await create.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Choose an enabled teammate in this department.');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(create).toBeFocused();
});

test('after its decision or proposal is gone, focus never lands on the next card\'s button', async ({ page, request }) => {
  await act(request, { type: 'set_mission', mission: 'Help a new contributor install this repository in two minutes.' });
  await act(request, { type: 'create_task', title: 'A second proposal', description: 'Another proposal after the sample one.', departmentId: 'engineering', priority: 'medium', dependsOn: [], requiresDirection: false });
  await page.goto('/');
  const onBody = () => page.evaluate(() => document.activeElement === document.body);
  const decisions = page.getByTestId('decision-card');
  await expect(decisions).toHaveCount(2);
  // Positional ids shift once the resolved card is removed; the old id now names the other decision's first option.
  await decisions.first().locator('[data-option]').first().focus();
  await page.keyboard.press('Enter');
  await expect(decisions).toHaveCount(1);
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  expect(await onBody()).toBe(true);
  const proposals = page.locator('.proposal-panel').getByTestId('task-card');
  await expect(proposals).toHaveCount(2);
  await proposals.first().getByRole('button', { name: 'Dismiss proposal', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(proposals).toHaveCount(1);
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  expect(await onBody()).toBe(true);
  // A control that is still there gets focus back, also when its label changes (Settings' positional Resume team / Pause team).
  const sampleStep = page.getByRole('button', { name: 'Play sample step', exact: true });
  await sampleStep.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(sampleStep).toBeFocused();
  await settings(page);
  const toggle = page.locator('form[data-form="runtime"] [data-action="toggle-pause"]');
  await expect(toggle).toHaveText('Resume team');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveText('Pause team');
  await expect(page.locator('.busy-indicator')).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('an unsaved Sample teammate edit does not carry into the Live workspace', async ({ page, request }) => {
  await act(request, { type: 'set_mode', mode: 'live' });
  const live = (await state(request)).agents.find(agent => agent.id === 'agent-engineer')!;
  expect(live).toBeDefined();
  await act(request, { type: 'set_mode', mode: 'demo' });
  try {
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Management', exact: true }).getByRole('button', { name: /^Team/ }).click();
    // Sample and Live share seed teammate ids, so drafts keyed by teammate id would reappear in Live's form.
    await page.locator('[data-edit-agent="agent-engineer"]').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Teammate name', { exact: true }).fill('A sample-only name');
    await dialog.getByLabel('Native AI provider', { exact: true }).selectOption(live.provider === 'claude' ? 'codex' : 'claude');
    await dialog.locator('#agent-agent-engineer-enabled').setChecked(!live.enabled);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const liveMode = page.getByRole('group', { name: 'Workspace mode', exact: true }).getByRole('button', { name: 'Live', exact: true });
    await liveMode.click();
    await expect(liveMode).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-edit-agent="agent-engineer"]').click();
    await expect(dialog.getByLabel('Teammate name', { exact: true })).toHaveValue(live.name);
    await expect(dialog.getByLabel('Native AI provider', { exact: true })).toHaveValue(live.provider);
    if (live.enabled) await expect(dialog.locator('#agent-agent-engineer-enabled')).toBeChecked();
    else await expect(dialog.locator('#agent-agent-engineer-enabled')).not.toBeChecked();
  } finally {
    await act(request, { type: 'set_mode', mode: 'live' });
  }
});
