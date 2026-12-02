# Architecture and codebase guide

Startup Workspace is a local, single-founder web app that models an AI "startup team" of departments, agents, tasks and founder decisions. A Node HTTP server (`server/`) owns all state. The core is one in-process state machine, `WorkspaceEngine`, which persists to a single JSON file. The server can inspect a connected Git repository without running its code, and when the founder opts in it runs the native `claude` or `codex` CLIs one job at a time inside retained, detached Git worktrees. The browser UI (`src/`) is a framework-free TypeScript module that renders HTML strings and stays in sync through Server-Sent Events. The only way it changes anything is `POST /api/actions`. The app has two modes in one state file: `demo`, a sample replay that never calls a provider, and `live`, which is a real repository.

For user-facing behaviour, see the [README](../README.md), [WORKSPACE_VIEWS.md](WORKSPACE_VIEWS.md) and [LOCAL_PILOT.md](LOCAL_PILOT.md). This guide covers how the code works.

---

## 1. Repository layout

| Path | Responsibility |
|---|---|
| `server/index.ts` | HTTP server (`createWorkspaceServer`): host/origin checks, routes, SSE, static `dist/` serving. `main()` wires the engine to the real adapters and listens on `127.0.0.1`. |
| `server/engine.ts` | `WorkspaceEngine` state machine, action validation (`validateAction`, `validateTemplate`), scheduler (`tick`), provider job queue (`pump`/`runJob`), checkpoint recording. `ActionError` (HTTP status carrier). |
| `server/store.ts` | `PersistedWorkspace` shape, atomic `WorkspaceStore.load/save`, `freshWorkspace`, checkpoint creation, clipping and retention (`createCheckpoint`, `appendCheckpoint`). |
| `server/seed.ts` | The 7 `departments`, the 10 `seedAgents`, `createState(mode)` (the demo company "Northstar Studio" and an empty live company), and the server-side `inferTaskStage`. |
| `server/providers.ts` | `runCommand` (spawn with no shell, bounded output, cancellable), `checkProviders`, `runProviderTask` (worktree, prompt, CLI run, evidence capture). |
| `server/artifacts.ts` | Read-only inventory and reads of changed files in a task's retained worktree (`listTaskFiles`, `readTaskFile`). `ArtifactError`. |
| `server/inspector.ts` | `inspectRepository`: evidence-only repository scan that produces proposal findings. Never runs project scripts. |
| `src/main.ts` | The whole UI: module-level state, `render()` (an `innerHTML` swap that keeps a live preview iframe), delegated event handlers, API calls, replay mode, workbench, preview iframe. |
| `src/mission-map.ts` | Pure functions: the UI's `inferTaskStage`, `describeHandoff`, `decisionImpact`, and the SVG/HTML string `renderMissionMap`. |
| `src/office-scene.ts` | Three.js 3D office (`createOfficeScene` → `OfficeSceneController`). Lazy-loaded into its own chunk. |
| `src/lib/types.ts` | **Shared wire types** used by server, client, scripts and tests (`WorkspaceState`, `Task`, `WorkspaceAction`, …). |
| `src/lib/limits.ts` | `LIMITS`: input limits shared by `validateAction`/`validateTemplate`, the request body cap and the UI's form `maxlength`/`min`/`max` attributes. |
| `src/lib/provider-labels.ts` | `providerLabels` (`Record<ProviderId, …>` display names, glyphs and office colours) and `PROVIDER_IDS`, used by the server's provider set and the UI. |
| `src/styles.css` | Single dark theme; office and mission-map styles. |
| `index.html` | `#app` mount point, meta CSP, `/src/main.ts` entry. |
| `scripts/dev.mjs` | `npm run dev`: spawns the API (tsx, no watch) and Vite together, and stops both when either exits. |
| `scripts/local-pilot.ts` | `npm run pilot`: readiness checks, and with `--run` one bounded Codex Engineering → QA mission plus a read-only viewer (see [§4.8](#48-local-pilot-scriptslocal-pilotts)). |
| `tests/*.test.ts` | Node test runner suites (engine, http, artifacts, adapters, local-pilot, mission-map). |
| `tests/workspace.spec.ts` | Playwright end-to-end suite (the only file Playwright runs). |
| `vite.config.ts`, `playwright.config.ts`, `tsconfig.json` | Dev proxy, e2e harness, strict TS that type-checks every directory. |
| `docs/` | User-facing docs and screenshots (see [Related docs](#12-related-docs)). |

---

## 2. Runtime architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["src/main.ts<br/>string-rendered UI"]
    MM["src/mission-map.ts<br/>pure render helpers"]
    OS["src/office-scene.ts<br/>Three.js, lazy import"]
    PV["preview iframe<br/>sandbox=allow-scripts"]
  end
  subgraph API["server/index.ts on 127.0.0.1:4174"]
    HTTP["createWorkspaceServer<br/>host and origin checks, routes, SSE, dist"]
    ENG["WorkspaceEngine<br/>server/engine.ts"]
    ST["WorkspaceStore<br/>server/store.ts"]
    ART["server/artifacts.ts"]
    INS["server/inspector.ts"]
    PRV["server/providers.ts"]
  end
  DISK[("STARTUP_STATE_DIR/workspace.json")]
  REPO[("connected Git repo")]
  WT[("retained worktrees<br/>tmpdir/startup-team-task-*")]
  CLI["claude / codex CLIs"]

  UI -- "POST /api/actions" --> HTTP
  UI -- "GET /api/state, history, files, template" --> HTTP
  HTTP -- "SSE /api/events, full state" --> UI
  PV -- "GET /api/tasks/:id/preview" --> HTTP
  UI --> MM
  UI -. "dynamic import" .-> OS
  HTTP --> ENG
  HTTP --> ART
  ENG --> ST --> DISK
  ENG -- "EngineAdapters" --> INS
  ENG -- "EngineAdapters" --> PRV
  INS -- "git status, bounded reads" --> REPO
  PRV -- "git worktree add --detach" --> REPO
  PRV -- "spawn, prompt on stdin" --> CLI
  CLI -- "edits" --> WT
  ART -- "git diff, ls-files, bounded reads" --> WT
```

During development the browser talks to Vite on `:5173`, which proxies `/api` to `127.0.0.1:${STARTUP_PORT||4174}` (see `vite.config.ts`). In production, `npm start` serves `dist/` and the API from one port.

**What happens when the founder clicks Start on a live task:**

1. `src/main.ts` calls `requestAction({type:'task_action', taskId, action:'start'})` → `POST /api/actions`.
2. `server/index.ts` checks `Host`, `Origin` and `sec-fetch-site`, parses at most 256 KiB of JSON, and calls `engine.dispatch(body)`.
3. `dispatch` runs `validateAction` (outside the lock). Then, inside `locked()`, it deep-clones `this.data` as a rollback point and applies the start guards, so the task becomes `queued`. It then calls `refresh()` and `persist('task_action', …)`, which records a checkpoint and saves atomically, then `emit()` to SSE subscribers and `pump()`.
4. The HTTP response carries `{state, notice?}`. Every open `/api/events` stream receives the same state.
5. `pump()` picks the first eligible queued `cli` task that has an available agent and starts `runJob` without awaiting it. The job has three phases:
   1. A locked reservation that re-checks every gate, sets the task to `running` and persists `provider_started`.
   2. An **unlocked** `runProviderTask` call (worktree plus CLI).
   3. A locked result apply that moves the task to `review`, `waiting` or `failed`. It may also create a QA task, then calls `release()`, persists `provider_*` and emits.
6. The UI re-renders on each SSE `state` event.

---

## 3. Data model

All shared wire types live in `src/lib/types.ts`. Changing one changes the wire contract and the persisted file format. Module-local types live with their module (`PersistedWorkspace` in `server/store.ts`, `EngineAdapters` in `server/engine.ts`, `OfficeSelection` in `src/office-scene.ts`).

| Type | Key fields / notes |
|---|---|
| `WorkspaceState` | `schemaVersion: 1`, `mode: 'demo'\|'live'`, `company {name, mission, missionRevision, repoPath}`, `departments[]`, `agents[]`, `tasks[]`, `decisions[]`, `messages[]`, `activity[]`, `providers[]`, `config: RuntimeConfig`, `runtime {status, lastCycleAt, nextCycleAt, activeTaskId, error}` |
| `Task` | `status: TaskStatus`, `departmentId`, `agentId\|null`, `dependsOn: string[]`, `handoff?: 'delivery'\|'acceptance'`, `stage?`, `requiresDirection`, `evidence[]`, `artifact` (accumulated output text), `workspacePath?` (retained worktree, set only from provider results), `handoffWorkspacePath?` (founder's worktree-handoff choice), `pausedByFounder?` (set by the `pause` action, cleared by `resume` and `dismiss`; decision release does not restore such a task), `preview? {html, source, updatedAt}`, `source: 'sample'\|'repo'\|'founder'`, `runType: 'sample'\|'audit'\|'cli'`, `missionRevision` |
| `Decision` | `status: 'open'\|'resolved'`, `options[]`, `recommendationId`, `taskIds[]` (the tasks it gates), `answer`, `answeredAt`, `source` |
| `Evidence` | `kind: 'file'\|'command'\|'report'\|'diff'`, `source: 'sample'\|'observed'\|'agent'`. Observed evidence and agent claims are kept apart on purpose. |
| `Agent` | `departmentId`, `provider: 'claude'\|'codex'`, `enabled` |
| `RuntimeConfig` | `paused`, `autoInspect`, `allowProviderRuns`, `cycleSeconds` (10–86400). Seed default: `{paused:false, autoInspect:false, allowProviderRuns:false, cycleSeconds:60}` |
| `HistoryEntry` / `HistoryCheckpoint` | Checkpoint metadata (`kind`, `taskIds`, `decisionIds`, `limitations[]`). A checkpoint adds a clipped `snapshot: WorkspaceState`. |
| `WorkspaceAction` / `ActionResponse` | The mutation union (see [§4.6](#46-http-api-serverindexts)); response `{state, notice?}` |
| `TaskFilesResponse` / `TaskFileResponse` | Worktree inventory and file content returned by `server/artifacts.ts` |

How the types link: `Task.agentId` → `Agent.id`. `Task.dependsOn` → `Task.id`, and only this field creates a real dependency; stages are layout only. `Decision.taskIds` → `Task.id`. Department ids come from the fixed 7-value `DepartmentId` union.

### Persisted file (`server/store.ts`)

```ts
interface PersistedWorkspace {
  schemaVersion: 1;
  activeMode: 'demo' | 'live';         // which state the API serves
  demo: WorkspaceState; live: WorkspaceState;
  findingTaskIds: Record<string, string>;  // `${repoPath}\0${key}` -> taskId (findings, 'workspace-audit', `qa:${parentId}`)
  dismissedFindingKeys: string[];          // keys never re-proposed for that repo path
  pausedFrom: Record<string, TaskStatus>;  // status to restore on resume / decision release (release skips founder-paused tasks)
  unstartedTaskIds?: string[];             // founder-created tasks never started -> release() returns them to 'proposed'
  history?: Record<'demo'|'live', { checkpoints: HistoryCheckpoint[]; droppedCount: number }>; // newest first
}
```

`findingTaskIds`, `dismissedFindingKeys`, `pausedFrom` and `unstartedTaskIds` are **global, not per mode**.

- `findingTaskIds` and `dismissedFindingKeys` are never pruned.
- A `pausedFrom` entry is deleted only when its task is restored (`resume` or `resolve_decision`), so entries for dismissed or reset tasks remain.
- `unstartedTaskIds` loses an id on `start`, and `reset_demo` prunes the old demo task ids from it.

### Task status lifecycle

```mermaid
stateDiagram-v2
    [*] --> proposed: create_task or finding
    [*] --> waiting: same, with requiresDirection
    [*] --> queued: auto QA handoff (createQA)
    [*] --> review: repository audit task
    proposed --> queued: start
    failed --> queued: start
    queued --> running: pump/runJob (live) or run_demo_cycle
    queued --> waiting: worktree handoff blocked
    running --> review: successful job
    running --> waiting: direction request or blocked report
    running --> failed: nonzero exit, timeout, truncation, error
    waiting --> proposed: release(), id in unstartedTaskIds
    waiting --> queued: release(), otherwise
    review --> done: accept
    done --> review: downstream job changed the shared worktree
    proposed --> paused: pause, mission change or repo switch
    queued --> paused: pause, mission change or repo switch
    running --> paused: pause, mission change, forced pause
    waiting --> paused: pause, mission change or repo switch
    paused --> queued: resume, or resolve_decision unless pausedByFounder, restores pausedFrom
    paused --> proposed: same, when pausedFrom is proposed (for example a held handoff)
    paused --> waiting: resume with unmet dependencies, unless pausedFrom is proposed
```

Rules not shown in the diagram:

- **`dismiss`** works from any status except `done` and `dismissed`.
- In demo, `run_demo_cycle` moves `running → review` without calling a provider.
- **Repo switch.** `connect_repo` to a different path pauses every non-terminal `source:'repo'` task. Like `mission()`, it does not overwrite the `pausedFrom` of a task that is already `paused`.
- `paused` restores the status saved in `pausedFrom` (`pausedStatus()`), which is usually `proposed`, `queued` or `waiting`; `queued` is the default. Workspaces saved by older versions can hold `paused` there; both restores treat it as missing.
- **Founder pauses.** The `pause` action sets `pausedByFounder`. `resolve_decision` still clears such a task's direction gate and updates its `missionRevision`, but leaves it `paused` until the founder resumes it. Engine pauses (mission change, repo switch, forced pauses) and older saved tasks have no marker and are restored as before.
- `resume` restores `pausedFrom` (keeping `proposed` even if a prerequisite was reopened meanwhile) and then calls `release()`, so a task whose blockers cleared while it was paused moves on to `queued` (or `proposed` if never started).
- **"Terminal" statuses** are `done`, `dismissed`, `review` and `failed` (the `terminal` set in `engine.ts`). Mission changes, repo switches and decision resolution skip tasks in these statuses. `src/mission-map.ts` has its own copy, `terminalStatuses`.
- **Forced pauses of `running`** happen in four places: server start recovery in `open()`, `set_mode demo` and `reset_demo` while a job runs, `set_config` with `paused` or with `allowProviderRuns:false`, and `close()`.

`runtime.status` is derived by `refresh()` in priority order: `paused`, `working`, `interrupted`, `scheduled` (live with `autoInspect` and a repo), then `waiting`. `refresh()` never sets `interrupted` itself; it only keeps it when the status is already `interrupted` (set by `open()` recovery or `close()`) and `runtime.error` is non-null. `resume`, `inspect` and the next job start clear `runtime.error`. A failed job sets `runtime.error` but leaves the status `scheduled` or `waiting`.

---

## 4. Server modules

### 4.1 Store and checkpoints: `server/store.ts`

- **Location.** `WorkspaceStore` takes any directory; the file is `<dir>/workspace.json`. The server's `main()` (`server/index.ts`) passes `resolve(process.env.STARTUP_STATE_DIR ?? '.startup-workspace')`, which is resolved against the **process cwd**. The pilot ignores `STARTUP_STATE_DIR` and uses its own `.startup-os/local-pilot/run-*` directory.
- **`save()`.** It creates the directory with `mkdir` mode `0o700`, writes `.workspace-<uuid>.tmp` with flag `wx` and mode `0o600` as pretty JSON, calls `fsync`, renames over `workspace.json`, then fsyncs the directory. On error it unlinks the temp file.
- **`load()`.** `ENOENT` returns `freshWorkspace()`, which starts in **`demo`** mode. Malformed JSON or a non-object throws a plain error; shape, history and `unstartedTaskIds` problems throw "…The original state has been left intact." In every case the server **refuses to start**: there is no auto-repair and no backup.
  - Only top-level shape and history are validated. Individual tasks are not.
  - `schemaVersion !== 1` is rejected. No migration framework exists; upgrades are soft (optional fields read with `?.`/`??=`, and `task.stage ??= inferTaskStage(...)` in `WorkspaceEngine.open`).
- **Checkpoints.** `createCheckpoint` clips **snapshots only**; the live state is never clipped.
  - Tier 1: artifact to 8192 characters, last 32 evidence items, evidence detail to 2048, previews over 16384 characters dropped, 80 messages, 80 activity items, message text and activity detail to 4000.
  - Tier 2 runs if the checkpoint is still over 1 MiB: task descriptions to 512, artifacts to 1024, the last 4 evidence items at 512 each, all previews dropped, decision context and answers to 1024, 20 messages and 20 activity items.
  - Tier 3 then drops tasks and then decisions, unchanged ones first, until the checkpoint fits, always keeping at least one of each.
  - Every clip is listed in `limitations`.
- **Retention.** `appendCheckpoint` `unshift`s, so entries are **newest first**. It pops the oldest past `HISTORY_RETAINED_LIMIT = 80` per mode or `HISTORY_BYTE_LIMIT = 8 MiB` per mode, incrementing `droppedCount`.
- **Locking.** No cross-process lock exists. Two servers that share a state dir silently overwrite each other.

### 4.2 Engine: `server/engine.ts`

**Construction and lifecycle.** `WorkspaceEngine.open(store, adapters, {now?, scheduler?})` runs these steps in order:

1. Backfills `stage` on tasks that lack it.
2. Records a `baseline` checkpoint for any mode that has no history.
3. Recovers live `running` tasks to `paused`, with runtime `interrupted`.
4. Runs `adapters.checkProviders()`. This spawns the CLIs before the port is bound. Live statuses are copied into demo.
5. Persists `recovery` or `workspace_opened`. The save always happens, but a plain restart records no checkpoint (see `checkpointView` below); recovery records one in live.
6. Starts a 1 s `setInterval(tick)` unless `scheduler: false`.

`close()` invalidates and aborts the job, pauses live `running` tasks, persists `shutdown` and then waits up to 5 s for the job.

`EngineAdapters` is `{inspectRepository, checkProviders, runProviderTask}`. These are injected so that tests and the pilot can substitute fakes. `engine.ts` declares its own structural copies of the adapter types (`Finding`, `Inspection`, `ProviderResult` and an inline input type) rather than importing them from `inspector.ts` and `providers.ts`. A field added to `ProviderTaskResult` or `InspectionFinding` therefore compiles but is ignored by the engine, and the engine cannot pass `timeoutMs`.

**Concurrency.**

- `locked(op)` is a promise-chain mutex. It is **not reentrant**: never await `locked()` or `dispatch()` from inside a locked operation, or it deadlocks. `pump()` is safe inside the lock only because `runJob` enqueues its own lock and nobody awaits it.
- `dispatch(input)`:
  1. Validates outside the lock.
  2. Inside the lock, rejects with 503 if the engine is closed.
  3. Deep-clones `this.data` as `before`.
  4. Applies the action.
  5. Calls `refresh()` on the active state and on live.
  6. Persists, with checkpoint `kind` equal to the action `type`. Titles come from the `titles` record.
  7. Calls `emit()` and `pump()`, then returns `{state, notice?}`.

  Any throw restores `before`. The rollback cannot undo an `AbortController.abort()` that has already fired.
- `persist()` records a checkpoint only for modes whose state actually changed, or for modes it is forced to record. It compares `checkpointView()` of each mode against `this.persisted`, which ignores `providers[].checkedAt` and `runtime.nextCycleAt`: a restart re-checks providers and re-arms the schedule, and neither alone is worth a checkpoint. Switching `activeMode` alone records nothing.
- **Persistence failures.** Only `dispatch` rolls back; `persist()` itself restores only `data.history`.
  - `runJob` saves (`handoff_blocked`, `provider_started`, the result and `provider_error`) go through `persistJob()`. On a failed save it keeps the in-memory change (a provider run cannot be undone), adds "<change> could not be saved: <error>" to a private `unsaved` set, logs it and returns, so `emit()` still runs and the job slot is released. A start that could not be saved still runs.
  - `getState()` appends `unsaved` reports to the live `runtime.error`. They are never written to `workspace.json`; the next successful save also saves the kept changes, so `persist()` clears them.
  - In `tick()`, if the `inspection_error` save also fails, the error and the backed-off `nextCycleAt` stay in memory and the save failure is shown as an unsaved report. After `close()`, `tick()`'s error handler changes and saves nothing. The scheduler timer catches anything else `tick()` rejects with and logs it.

**Dependencies and handoffs** (`dependenciesDone`):

- Default rule: every parent must be `done`. A missing parent id blocks the task forever.
- `handoff === 'delivery'`: the parent may be `review` or `done`, **and** must have a `workspacePath`. `'acceptance'` exists in the type but is never assigned, so it behaves like the default.
- `createQA(parent)` runs after a non-invalidated job ends in `review`. It only fires for an engineering parent that is not itself a `delivery` handoff and has a `workspacePath`.
  - It needs an enabled engineering agent whose role matches `/quality|\bqa\b|test/i`.
  - It is deduplicated by `${repoPath}\0qa:${parentId}`.
  - The QA task is created **`queued`** with `handoff:'delivery'` and `stage:'verify'`, so it runs automatically in the parent's worktree.
- **Worktree coherence.** At reservation, the engine collects the `workspacePath` values of all `cli` parents. If there is more than one distinct path, or any parent has none, and the task's `handoffWorkspacePath` is not one of those paths, the task goes to `waiting` with the decision "Choose a coherent worktree handoff", and the engine persists `handoff_blocked` without calling a provider. Changes in different worktrees are never combined automatically.
  - The decision offers one `handoff:worktree:<parentId>` option per distinct parent worktree, plus `handoff:hold`.
  - Choosing a worktree records it as the task's `handoffWorkspacePath` (the parent's recorded string). Reservations accept it as long as it is still one of the parents' paths, including re-runs after the provider has stored its canonical path in `workspacePath`. `task.workspacePath` stays unset until a provider actually adopts the worktree.
  - `handoff:hold`, or a free-text answer without an option, clears `handoffWorkspacePath` and returns a `waiting` task to `proposed` (a `paused` one gets `pausedFrom: 'proposed'`) instead of re-queuing it into the same block.
- **Upstream worktree.** It is the chosen path, else `workspaces[0]`, else `task.workspacePath`. That is how a re-run after direction continues in its own earlier worktree. If that own worktree is gone (the result has `upstreamMissing`), the engine clears `task.workspacePath` so the next Start creates a fresh one; a missing prerequisite worktree is not cleared.
- **Re-review.** If the job used an upstream worktree and `result.worktreeChanged !== false` (including `undefined`), every `done` parent that shares that path goes back to `review` with a `diff` evidence entry "Acceptance needs another review". This happens even for failed or invalidated jobs.

**Decisions and direction gating.**

- `ask(state, task, …)`:
  - Does nothing if an open decision already covers the task.
  - Otherwise sets `requiresDirection = true` and `unshift`s a decision. The default single option is `continue`.
  - The decision `source` is `sample` in demo, `repo` for repo tasks, and `founder` otherwise.
- `resolve_decision`:
  - The decision must be `open`, otherwise 409. The option `revise` requires `answer` text.
  - It stores `answer = "label: text"` and pushes a founder message "Shared direction — …", which becomes provider context.
  - Each linked non-terminal task that is no longer gated gets the current `missionRevision`; those that are `paused` without `pausedByFounder` also return to their `pausedFrom` status (default `queued`). Founder-paused tasks stay paused until `resume`.
  - Finally it calls `release()`.
- `release(state)`:
  - Recomputes `requiresDirection` for every task from the open decisions.
  - Moves each `waiting` task with satisfied dependencies to `proposed` if its id is in `unstartedTaskIds`, otherwise to `queued`, where `pump()` may run it automatically.
  - The `resume` action also calls `release()`.

**Mission changes** (`mission()`, triggered by `set_mission`, by `connect_repo` with `mission`, and by `import_template`):

- Nothing happens if the mission text is unchanged. Otherwise `missionRevision++`.
- Every non-terminal task is paused **except** `runType:'audit'` tasks and the demo's sample support and operations tasks. For each paused task the engine records `pausedFrom`, aborts any running job and sets `requiresDirection`.
- If any tasks were paused, it opens one product decision with the options `continue` and `revise`.

**Proposals and repository scoping** (`inspect()`):

- Findings are keyed `${repoPath}\0${finding.key}`. A finding is skipped if its key is already in `findingTaskIds` or `dismissedFindingKeys`, and **this dedup lasts forever**.
- New finding tasks are `source:'repo'`, `runType:'cli'` and `proposed`, or `waiting` plus a decision when the finding sets `requiresDirection`. Each is assigned to the first enabled agent in its department.
- One audit task per repo (`…\0workspace-audit`, `runType:'audit'`, status `review`, department `operations`) is refreshed on every inspection unless it is `dismissed` or `done`.
- `taskMatchesRepo`: tasks that are registered in `findingTaskIds` belong to that repo. Founder-created tasks match **any** repo.

**Scheduler and provider queue.**

- `tick()` does nothing outside live mode. When `autoInspect` is on, the team is not paused, a repo is connected and `nextCycleAt` has passed, it dispatches `inspect_repo`; an error is recorded as `inspection_error` (a repeat of the same error adds no checkpoint), unless `close()` ran meanwhile. Every tick then calls `pump()`.
- `set_config` always resets `nextCycleAt = null`, which restarts the cycle.
- `pump()` runs **at most one job**, in live mode only, and only with `allowProviderRuns` on and a repo connected.
  - It picks the first `queued` `cli` task, in array order, that is ungated, has its dependencies done, matches the repo and has an available agent.
  - If the assigned agent is disabled, it falls back to any enabled agent in the same department, and `runJob` overwrites `task.agentId` with that agent.
  - Queued tasks with neither an enabled assigned agent nor an enabled agent in their department are skipped, so they do not block later runnable tasks; they run once an agent is enabled.
- `runJob`:
  - Phase 1 re-checks every gate. If any gate fails, the task stays `queued`.
  - Phase 3 appends output (stdout, stderr and error, clipped to 250 000 characters) to `task.artifact`.
  - A job succeeds only when `exitCode === 0 && !interrupted && !timedOut && !truncated && !error`. On success, a `directionRequest` or `blockedReason` moves the task to `waiting`; otherwise it moves to `review`.
- Provider context:
  - **All** messages (uncapped), plus one `system` message per parent containing its title, artifact and worktree. `promptFor` then keeps only the last 20 messages and clips each to 2000 characters (see [§4.3](#43-providers-serverprovidersts)), so a downstream role, including the automatic QA handoff, sees only the start of the parent's raw output stream, not its final report.
  - **All** resolved decisions, ranked: linked to the task, then same department, then product, then other, then newest `answeredAt`.

**Demo vs live.**

- `getState`, history and the template all read only `activeMode`.
- Demo restrictions:
  - `allowProviderRuns:true` is refused (409).
  - `inspect_repo` is live-only and `run_demo_cycle` is demo-only.
  - `pump`/`runJob` require live mode.
- `reset_demo` rebuilds the demo with `createState('demo')` and keeps live intact.

### 4.3 Providers: `server/providers.ts`

**`runCommand(command, args, {cwd, input, signal, timeoutMs, outputLimitBytes})`** is the only subprocess primitive. `checkProviders`, `runProviderTask` (`commandRunner`), `listTaskFiles`/`readTaskFile` and the pilot accept an injectable `CommandRunner`. `inspectRepository` calls `runCommand` directly, so it always runs real git and can only be replaced as a whole through `EngineAdapters`.

- It calls `spawn` with `shell:false` and, on POSIX, `detached`. Input always goes through stdin and is never put in argv.
- Limits: default timeout 120 s; one 4 MiB output cap shared by stdout and stderr.
- On abort, timeout or truncation it SIGTERMs the **process group** and SIGKILLs it 1 s later.
- It resolves on `'close'`. Spawn errors such as `ENOENT` **reject**.
- No `env` option is passed, so children inherit the server's full `process.env`.

**`checkProviders()`** probes `claude` and `codex`, where the provider id is the executable name on PATH:

1. `<id> --version` (5 s).
2. An auth probe (8 s):
   - Codex: `codex login status`, read with a text regex.
   - Claude: `claude auth status --json`, read from the JSON fields `loggedIn` or `authenticated`.

Only fixed `detail` strings are returned. Raw status output, which can include account identifiers, is never returned. The result `authenticated: boolean | null` uses `null` for unknown.

**`runProviderTask(input)`** steps:

1. Re-checks the provider and requires `installed && authenticated === true`. **Unknown auth blocks the run.**
2. The connected repo must have a commit (`git rev-parse --verify HEAD`) and must be **completely clean** (`git status --porcelain=v1 -z --untracked-files=normal`); untracked files count as dirty.
3. Chooses the workspace:
   - **Inherited** (`upstreamWorkspacePath`): the path is realpath'd, must not be the original checkout, and must share the repo's `--git-common-dir` and be its own `--show-toplevel`. The upstream may be dirty by design. A missing inherited worktree returns `upstreamMissing` with "The inherited task worktree does not exist…" before any provider starts.
   - **Fresh**: `mkdtemp(tmpdir()/startup-team-task-)/workspace`, created with `git -c core.hooksPath=<nonexistent> worktree add --detach <ws> HEAD`. `workspacePath` is reported only after the add succeeds.
   - **Missing paths.** Node reports a missing spawn `cwd` as `spawn <cmd> ENOENT`, so the runner is wrapped (`withCwdCheck`) to tell a missing directory from a missing executable. A missing connected repo, inherited worktree, fresh worktree or `TMPDIR` each get their own message; only a missing executable reports "A required native CLI is unavailable".
4. Takes `snapshotWorkspace` before the run: a SHA-256 of the tracked diff plus `lstat` metadata of untracked files. It never reads their contents.
5. Runs the CLI with `cwd` set to the worktree and the prompt from `promptFor()` on stdin:
   - Codex: `codex exec --json --sandbox workspace-write --color never -`
   - Claude: `claude -p --output-format stream-json --verbose --permission-mode acceptEdits`
   - Timeout defaults to 300 s, clamped to 1 s–1 h. The engine passes no timeout; only the pilot's adapter sets 600 s. The output cap defaults to 4 MiB, clamped to 1 KiB–8 MiB.
6. Captures evidence:
   - process and worktree bookkeeping as `kind:'command'` records (inherited workspace, isolated revision, process exit, diff failure, workspace comparison), on every run;
   - Codex `command_execution` events, as per-command `command` evidence;
   - the agent's final report, with `source:'agent'`;
   - `git diff --no-ext-diff --no-textconv HEAD --`, run without the abort signal so partial work is captured;
   - up to 100 untracked names;
   - a before/after comparison, which sets `worktreeChanged`.
7. Returns: `finalReport` parses the last JSONL envelope (Codex `item.completed`/`agent_message`, Claude `result`) as a JSON object `{status: completed|needs_direction|blocked, summary, question, options, recommendationId}`. A malformed `needs_direction` sets **both** `blockedReason` and `error`, so the engine marks the task `failed`, not `waiting`. A missing or unparseable final report (including a Claude `result` with `is_error:true`) is not an error: an exit-0 run still goes to `review`, and no "Agent final report" evidence is recorded.

Production code (`server/`, `scripts/`) never removes or prunes worktrees; only the test fixtures clean up their own. `promptFor` bounds the context: the last 20 messages, each clipped to 2000 characters; decisions within a 20 000-character budget ranked by relevance, with omissions stated; and the mission, title, description and each decision answer clipped to 6000, 1000, 8000 and 4000 characters. It also states the behavioural contract: no publishing, deploying, credential reads, commits or merges.

### 4.4 Artifacts: `server/artifacts.ts`

These are read-only views of a task's retained worktree, served through `/api/tasks/:id/files|file|preview`. Limits: `MAX_FILES = 200`, `MAX_FILE_BYTES = 256 KiB`, `MAX_LIST_BYTES = 256 KiB`.

- **`taskWorkspace`** checks the task's worktree:
  - the task exists (else 404) and has a `workspacePath`, and a repo is connected (else 409);
  - both paths realpath (else 409), and the workspace differs from the repo and is a directory (else 403);
  - `--show-toplevel` matches and `--git-common-dir` is the same for both (else 403);
  - the workspace is **registered** in `git worktree list --porcelain -z` (else 403).

  Every git call in this module goes through the `git()` helper, which always passes `-c core.fsmonitor=false`. A non-zero exit or timeout gives 409; a git that cannot be spawned gives 503.
- **Path safety.**
  - `safeRelativePath`: no NUL, CR, LF or backslash; not absolute (POSIX or win32); no empty, `.` or `..` segments.
  - `protectedPath`: matches segments case-insensitively. It hides `.git`, `.ssh`, `.env*`, key files, `credential(s)`, `secret(s)`, `token(s)`, `api_key` and similar names. It over-matches on purpose, and hidden files are not counted as truncation.
  - `canonicalFile`: realpath plus a containment check, then `protectedPath` again on the resolved path to block symlink aliases.
- **`inventory`.** Tracked changes come from `git diff --name-status -z HEAD` (only the codes A, D, M and T) and new files from `git ls-files --others --exclude-standard`. Git-ignored files never appear. `previewable` requires a file that is not deleted, has a known language, passes `canonicalFile`, and is an `lstat` regular file with `nlink === 1` and size ≤ 256 KiB.
- **`readTaskFile`.** It re-validates the workspace **and rebuilds the whole inventory** on every call; the path must be an exact inventory entry.
  - It opens the file with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` and runs `fstat`: the file must be regular with `nlink === 1` (else 403) and at most 256 KiB (else 413).
  - On Linux it re-checks `/proc/self/fd/<fd>`.
  - A NUL byte or invalid UTF-8 gives 415.
  - It returns JSON only and never serves HTML as an active document.

### 4.5 Inspector: `server/inspector.ts`

`inspectRepository(repoPath)` is evidence-only. It spawns nothing but `git`.

1. Calls `realpath` and requires a directory. `git rev-parse --show-toplevel` must equal the path, so subdirectories are rejected.
2. Runs `git -c core.fsmonitor=false status --short` (64 KiB cap). Failure or truncation is fatal.
3. Uses `boundedRead` (≤ 65 536 B, `O_NOFOLLOW`, contained) to read the first README found and the manifests. Only `package.json` is parsed.
4. Probes the test directories `tests`, `test`, `__tests__`, `src/__tests__` and `spec`. The probe is not recursive.

Finding keys are `engineering:invalid-package-json`, `product:define-first-outcome` (direction), `support:document-quickstart`, `engineering:confirm-project-stack` (direction), `engineering:locate-verification`, `engineering:document-entry-command` and `marketing:draft-project-preview` (direction when the README is missing or under 80 characters). All evidence has `kind:'file'`. An oversized or escaping README or manifest aborts the inspection; it is not reported as a finding.

### 4.6 HTTP API: `server/index.ts`

`createWorkspaceServer(engine, {distDirectory?, maxBodyBytes?})` returns `{server, closeStreams}` and does not listen. `main()` validates `STARTUP_PORT`, opens the engine, then listens on `127.0.0.1:${STARTUP_PORT ?? 4174}`. If listening fails (for example, the port is in use), it still calls `engine.close()`, so the attempt has already loaded state, recovered running tasks, checked providers and written checkpoints. On SIGINT or SIGTERM it closes the SSE streams, then the server, then the engine. `main()` runs only when the file is the entry point; the pilot and the tests import `createWorkspaceServer`, so keep `server/index.ts` free of import-time side effects.

Request pipeline, in order:

1. **Host allow-list.** `Host` must be exactly `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`, otherwise 403. This guards against DNS rebinding.
2. **POST.** If an `Origin` header is present it must equal `http://<Host>`, and `sec-fetch-site: cross-site` is refused. Only `/api/actions` is accepted.
3. **Other methods.** Anything other than GET, HEAD or POST gets 405.

Errors are JSON `{error}`. `ActionError` and `ArtifactError` carry their own status; anything else becomes 500 with the raw message.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/actions` | Body is a `WorkspaceAction`. Requires `application/json`, no compression and ≤ 256 KiB. Calls `engine.dispatch`. Returns `ActionResponse`. |
| GET/HEAD | `/api/state` | Active-mode `WorkspaceState`. |
| GET/HEAD | `/api/history` | `HistoryResponse`: active-mode entries without snapshots, `retainedLimit`, `droppedCount`. |
| GET/HEAD | `/api/history/:id` | Full `HistoryCheckpoint`. 404 if unknown or if it belongs to the other mode. |
| GET/HEAD | `/api/tasks/:id/files` | `listTaskFiles`: changed-file inventory of the task worktree. |
| GET/HEAD | `/api/tasks/:id/file?path=` | `readTaskFile`. Requires exactly one `path`. |
| GET/HEAD | `/api/tasks/:id/preview[?path=\|?checkpoint=]` | HTML served with `PREVIEW_CSP`. With `path`, the source is a changed `.html`/`.htm` file. With `checkpoint`, it is that snapshot's `task.preview.html`. With neither, it is the current `task.preview.html`. Limit 256 KiB. |
| GET/HEAD | `/api/template` | `TeamTemplate` download (`team-template.json`) with agent ids stripped. |
| GET | `/api/events` | SSE: `retry: 1500`, then `event: state` with the full state on every change. Under backpressure only the latest state is kept. Heartbeat every 15 s. |
| GET/HEAD | other `/api/*` | 404 `Unknown endpoint.` |
| GET/HEAD | anything else | Static `dist/`, resolved against the cwd. Lexical and realpath containment checks; SPA fallback to `index.html` for paths without a dot. |

**Actions** (`validateAction` rejects unknown keys; strings are trimmed and NUL-free):

| `type` | Fields | Notable guards / effects |
|---|---|---|
| `set_mission` | `mission` (≤ 4000, nonempty) | `mission()`: pause + decision |
| `rename_company` | `name` (≤ 80) | |
| `connect_repo` | `path` (≤ 4096), `mission?` | Realpath; must be a directory; 409 while a job runs. Inspects the repo, switches to live, pauses old-repo `repo` tasks, re-checks providers. Inspection runs **inside the lock**. |
| `set_mode` | `mode` | Entering demo pauses the running live job |
| `reset_demo` | — | Rebuilds the demo; live kept; forces a demo checkpoint |
| `set_config` | `config: Partial<RuntimeConfig>` | `allowProviderRuns:true` gets 409 in demo. `paused` or disallowing runs pauses the running job. Always resets `nextCycleAt`. |
| `resolve_decision` | `decisionId`, `optionId?`, `answer?` (at least one) | Option `revise` needs `answer`; releases gated tasks. On a worktree-handoff decision, `handoff:worktree:<parentId>` records the task's `handoffWorkspacePath` (409 if that parent has none), and anything else parks the task in `proposed` ([§4.2](#42-engine-serverenginets)). |
| `task_action` | `taskId`, `action: start\|pause\|resume\|dismiss\|accept` | See the [lifecycle](#task-status-lifecycle). In live, `start` of a `cli` task needs `allowProviderRuns` and a repo. |
| `create_task` | `title` (≤ 160), `description` (≤ 8000), `departmentId`, `agentId?`, `priority?`, `dependsOn?` (≤ 100, unique), `requiresDirection?` | The agent must be enabled and in the same department. Dependencies must exist, not be dismissed and match the repo. The task becomes `proposed` or `waiting`, never started. |
| `set_task_preview` | `taskId`, `html` (≤ 64 KiB) or `null` | `null` removes the preview |
| `send_message` | `text` (≤ 8000) | Becomes context for later provider jobs |
| `update_agent` | `agentId`, `name?`, `role?`, `provider?`, `enabled?` | |
| `add_agent` | `name`, `role`, `departmentId`, `provider` | Max 100 agents |
| `inspect_repo` | — | Live only |
| `run_demo_cycle` | — | Demo only; not while paused |
| `import_template` | `template` (1–100 agents) | 409 when the active mode is live and a provider job is running. Reassigns `agentId` on **every** task; triggers a mission change. |

### 4.7 Seed: `server/seed.ts`

`createState('live')` returns "My Company" with an empty mission, no tasks and the 10 seed agents. `createState('demo')` returns "Northstar Studio" with 11 fixed `demo-*` tasks and the open decision `demo-launch-channel`. e2e tests depend on these ids. The departments array is **copied into each state**, and the UI reads `state.departments`. The server validates department ids against the seed `departments` constant.

### 4.8 Local pilot: `scripts/local-pilot.ts`

Operator steps are in [LOCAL_PILOT.md](LOCAL_PILOT.md). The module exports `parsePilotArgs`, `checkPilotReadiness`, `launchLocalPilot` and `observePilotOutcome`, which the tests call directly; `main()` runs only when the file is the entry point.

- **Readiness.** Node ≥ 22.18, a committed and clean repo, Git-ignored pilot storage, writable Git, checkout, temp and Codex storage, and Codex installed and signed in. `dist/` is optional.
- **State.** Each `--run` opens a fresh engine (`scheduler:false`) in `<repo>/.startup-os/local-pilot/run-*`. That directory must be Git-ignored, or the run's own state dirties the checkout and the clean-repo gate fails. The pilot then dispatches `connect_repo`, `import_template` (roles `Product engineer` and `Quality engineer`), a setup `send_message` and `create_task`, enables provider runs and starts the task.
- **Bounded adapters.** `boundedAdapters` drops every inspector finding and allows exactly two Codex jobs: the engineering task run by role `Product engineer`, and its QA task (found by `handoff:'delivery'` and `dependsOn:[engineeringId]`) run by role `Quality engineer` in the engineering worktree. Changing `createQA` (role regex, `handoff`, `dependsOn`) or those role strings breaks the pilot. Its provider runs use a 600 s timeout.
- **Read-only viewer.** The engine is wrapped in a `Proxy` whose `dispatch` throws a 403 `ActionError`. The request listener is replaced: `/api/*` is forwarded to `createWorkspaceServer`, and everything else gets a self-refreshing evidence page under a strict CSP. Only `dispatch` is blocked, so every new `/api/*` endpoint and any engine method it calls is reachable here too.
- **Stopping.** `finish()` enqueues the stop `set_config` (`allowProviderRuns:false`, `paused:true`) synchronously, including from the state subscriber. Because `locked()` is FIFO, the stop runs before the next reserved `runJob` phase 1, which re-checks permissions. Keep that call synchronous.
- **Outcome.** `observePilotOutcome` maps the engineering and QA statuses to `ready_for_review`, `needs_direction`, `failed`, `interrupted` or `blocked`; a 25-minute deadline gives `timed_out`. The result goes to `pilot-result.json` in the state directory.

---

## 5. Client

### 5.1 `src/main.ts`

- **No framework.**
  - State lives in module-level `let`s: `state`, `liveState`, `checkpoint`, `history`, `view`, `modal`, `busy`, `drafts`, the office variables, and so on.
  - `render()` rebuilds `app.innerHTML` from template-literal view functions. Every interpolated server or user string **must** go through `esc()`.
  - `render()` preserves the focused element id and its selection, `[data-scroll]` offsets, `<details data-remember>` open state, and form drafts (`data-draft` → `drafts`).
  - After each render, buttons without an id get positional ids `workspace-control-<n>`.
- **Events.** Handlers are delegated on `#app` (`input`, `change`, `click`, `submit`, `keydown`). Clicks are routed by `data-*` attributes in a fixed order (`data-focus-office-task`, `data-mission-task`, `data-history-id`, `data-workbench-tab`, …, `data-view`, `data-department`, `data-mode`, `data-open-task`, `data-edit-agent`, `data-decision`/`data-option`, `data-task-action`, `data-copy-artifact`), then by a `data-action` switch. Forms are routed by `data-form`.
- **Views.** `type View = 'overview' | 'mission' | 'timeline' | 'office' | 'department' | 'team' | 'settings'`. Routing is in memory only: there is no URL or hash, so a reload returns to `overview`. `overview()` serves both overview and department.
- **Modals.** A native `<dialog>` with `showModal()`. `type Modal` kinds are `task` (the workbench), `agent`, `mission`, `conversation`, `add-agent` and `create-task`.
- **Workbench tabs.** `document`, `evidence`, `files`, `checks` (every `command` evidence entry, bookkeeping included) and `preview`. File inventories and contents are lazy-loaded and cached by `taskKey = id:updatedAt:workspacePath`; the caches are never evicted.
- **State sync.**
  - At startup the module opens `EventSource('/api/events')` and calls `load()` (`GET /api/state`). Both deliver full state, and the "Try again" button calls `load()` again. There is no polling.
  - `assertState()` checks `schemaVersion`, `company`, `config`, `runtime` and the `tasks`/`agents`/`departments` arrays.
  - `requestAction()` is the only mutation path:
    - It **drops** a second action while one is `busy`; there is no queue.
    - It refuses to run during replay.
    - On success it adopts `payload.state` and shows `payload.notice` in the toast area. Unlike `toast()`, it is not auto-dismissed.
    - It closes the modal only for a hard-coded list of action types (`set_mission` from the mission modal, `update_agent`, `add_agent`, `create_task`).
- **Preview iframe retention.** SSE `open`, `error` and `state` events always re-render, except that a `state` event is not rendered during replay. An iframe reloads whenever it leaves the document, so the office detach/reattach pattern does not work for it. Instead, when the open workbench shows a preview iframe and the new markup has one with the same `src` under the same chain of element tags, `swapAroundPreview()` keeps that iframe and its ancestors (the dialog, `.workbench-layout`, `#workbench-tab-panel`) in place and replaces every other node around them. Otherwise `render()` does the plain swap. A changed `src` (new `?version=`, `?path=` or `?checkpoint=`) still loads a new document. A kept dialog is not re-opened with `showModal()`; if the focused control cannot be restored by id, focus moves to the dialog's close button.
- **Replay mode.**
  - `selectCheckpoint(id)` swaps `state` to the checkpoint snapshot; `liveState` keeps updating in the background.
  - `replaying()` is true while a checkpoint is selected **or loading**. While it is true, every form control and editing button is disabled. `selectCheckpoint` closes any open modal; while the checkpoint loads only the `conversation` modal can open, and once it has loaded the `task` and `conversation` modals can.
  - The Files tab shows only recorded `diff` evidence.
  - `returnToLive()` restores `liveState`.
  - The scrubber math assumes history entries are newest first.
- **Preview sandbox.** The iframe is `sandbox="allow-scripts"` with **no `allow-same-origin`**, so it has an opaque origin, and `referrerpolicy="no-referrer"`. Its `src` uses `?checkpoint=` in replay, otherwise `?path=` for a changed file, otherwise `?version=<updatedAt>` as a cache-buster that the server ignores. The server adds `PREVIEW_CSP` (`sandbox allow-scripts; default-src 'none'; connect-src 'none'; …`).
- **Office lifecycle.**
  - `import('./office-scene')` is cached in `officeModule`.
  - The `#office-scene-host` element is **detached before every `innerHTML` swap and reattached** in place of `#office-scene-mount`, so the WebGL canvas survives re-renders.
  - `officeGeneration` stops a late import from attaching to a stale host.
  - `disposeOffice()` runs when the user leaves the view and on `pagehide`.

### 5.2 `src/office-scene.ts`

`createOfficeScene(container, onSelect)` returns an `OfficeSceneController` with `update(state)`, `focus(selection)`, `resetView()`, `setMotion(enabled)` and `dispose()`.

- **Rendering.** It uses an orthographic camera with OrbitControls. Department zones are a hard-coded `zones` array; a department missing from it is not drawn. Each department shows at most 12 agents and 8 non-dismissed tasks, and the scene draws at most 30 dependency arcs.
- **`update()`.** It builds a JSON **signature** of the relevant fields. If the signature is unchanged, it only re-renders. Any change triggers a full teardown and rebuild of `dynamicGroup`. A new visual that reads a field must add that field to the signature.
- **Picking.** Raycasting walks up to the nearest ancestor that has `userData.selection`.
- **Motion and lifecycle.**
  - The continuous animation loop runs only when motion is enabled **and** `prefers-reduced-motion` is off; otherwise frames render on demand.
  - Context loss is handled.
  - `dispose()` releases every tracked geometry, material and texture, and calls `forceContextLoss()`.
- **Fallbacks.** There are two. three 0.186 needs WebGL2:
  - `office-webgl-fallback` comes from this module, when the renderer constructor throws.
  - `office-ui-fallback` comes from `main.ts`, when the import, construction or `update` fails.
- **Accessibility.** The canvas is not keyboard-accessible. The DOM `.office-directory` in `main.ts` is the accessible alternative.

### 5.3 `src/mission-map.ts`

These are pure functions over `WorkspaceState`:

- `inferTaskStage(task, state)`: an explicit `stage` wins; otherwise `audit` maps to `operations`, engineering maps to `verify` or `build`, and other departments map statically. This is a separate implementation from `server/seed.ts`, with a different regex.
- `describeHandoff(task, state)`: the same readiness rules as the engine's `dependenciesDone`. It also counts open decisions that reference the task.
- `decisionImpact(decision, state)`: a downstream walk that is safe on cycles and does not mutate its input.
- `renderMissionMap(state, selectedTaskId)`: returns an HTML string with one SVG lane per stage. Task nodes are `<foreignObject>` buttons carrying `data-mission-task`. Everything is escaped with the module's local `escape()`.

`main.ts` string-patches the exact substring `<div class="mission-map-scroll">` to add `tabindex`, `data-scroll` and an aria-label. If that markup changes, the patch fails silently.

---

## 6. Safety and trust boundaries

| Boundary | Mechanism | Where |
|---|---|---|
| Network exposure | The API listens on `127.0.0.1` only. A Host allow-list blocks DNS rebinding. POST needs a matching `Origin` (when present) and no `sec-fetch-site: cross-site`. `/api/actions` is the single mutation route. **There is no authentication**; a local POST without `Origin` (curl) is accepted. | `server/index.ts` |
| Dev server | Vite binds `0.0.0.0:5173`. Its proxy always rewrites `Host`, and rewrites `Origin` only for same-origin (Vite-served) requests, so those pass the API checks; cross-origin browser requests are still refused. Requests without an `Origin` also pass, so the LAN exposure of `npm run dev` is bounded only by Vite's own host checks. | `vite.config.ts` |
| Request limits | JSON only, ≤ 256 KiB, no content encoding. `requestTimeout` 30 s, `headersTimeout` 10 s. | `server/index.ts` |
| App shell | `APP_CSP` header plus a meta CSP in `index.html` (`script-src 'self'`). Both apply. All markup is escaped. | `server/index.ts`, `index.html`, `esc()` |
| HTML preview | `PREVIEW_CSP` with `sandbox allow-scripts` and `connect-src 'none'`; iframe `sandbox="allow-scripts"` without `allow-same-origin`; `no-store`, `nosniff`, `no-referrer`. | `server/index.ts`, `src/main.ts` |
| Opt-in execution | `allowProviderRuns` defaults to false and is refused in demo. `create_task` never starts work. Start requires direction resolved and prerequisites accepted. `autoInspect` defaults to false. The inspector never runs project scripts. | `server/engine.ts`, `server/inspector.ts` |
| Provider isolation | A clean committed repo is required. Work happens in a detached worktree under `tmpdir()` with hooks disabled on add. Codex runs with `--sandbox workspace-write`; Claude with `--permission-mode acceptEdits`. No shell; the prompt goes on stdin. Process-group kill, timeouts and output caps. Children **inherit the full server environment**. | `server/providers.ts` |
| Credential hygiene | Provider status output is never returned. Snapshots record only `lstat` metadata of untracked files. `protectedPath` hides credential-like paths from the workbench. | `server/providers.ts`, `server/artifacts.ts` |
| File inspection | Relative-path validation, a protected-path filter, realpath containment, a worktree registration check, `O_NOFOLLOW`, `nlink === 1`, size limits, binary/UTF-8 rejection, and an fd re-check on Linux. | `server/artifacts.ts` |
| Static files | Lexical and realpath containment against `dist/`. | `server/index.ts` |
| Evidence vs claims | `Evidence.source` separates `sample`, `observed` and `agent`. An agent's final report is `agent`. Codex `command_execution` events are the only per-command evidence. Every run also records process and worktree bookkeeping as `kind:'command'`, and the engine adds a `<provider> job result` entry with `source:'agent'`. The workbench Checks tab shows all `command` entries, so a command entry is not on its own a check that ran. Success requires a clean exit with no truncation, timeout or error. Nothing is accepted automatically (`review → done` only through `accept`). Every checkpoint states that it is "not a Git snapshot, a rollback, or proof that tests passed." | `server/providers.ts`, `server/engine.ts` |
| State at rest | Directory mode `0o700`, file mode `0o600`, atomic rename with fsync. | `server/store.ts` |

---

## 7. Configuration and scripts

| Variable | Default | Used by |
|---|---|---|
| `STARTUP_PORT` | `4174` | API listen port (`server/index.ts`, validated as 1–65535) and the Vite proxy target (`vite.config.ts`) |
| `STARTUP_STATE_DIR` | `.startup-workspace`, relative to the **cwd** | `WorkspaceStore` directory. Playwright sets it to `tmpdir()/founder-workspace-playwright-<pid>`. |
| `CHROMIUM_PATH` | `/usr/bin/chromium` | Playwright browser executable |
| `CODEX_HOME` | `~/.codex` | Pilot readiness "Writable Codex storage" check |
| `TMPDIR` | OS default | Location of provider worktrees (`os.tmpdir()`) |

Ports: the API runs on `127.0.0.1:4174`. Vite runs on `0.0.0.0:5173` with `strictPort`. The pilot viewer runs on `127.0.0.1` at a random port.

| Script | Command | Notes |
|---|---|---|
| `dev` | `node scripts/dev.mjs` | API (tsx, **no watch**) plus Vite. If one exits, both stop. |
| `dev:api` | `tsx watch server/index.ts` | API with reload on change |
| `start` / `preview` | `tsx server/index.ts` | Serves `dist/` and the API. `preview` is **not** `vite preview`. |
| `build` | `tsc --noEmit && vite build` | Type-checks `src`, `server`, `scripts`, `tests` and the config files |
| `pilot` | `tsx scripts/local-pilot.ts` | Readiness checks only; `-- --run` runs the billable mission ([LOCAL_PILOT.md](LOCAL_PILOT.md)) |
| `test` | `tsx --test tests/*.test.ts` | Node test runner |
| `test:e2e` | `playwright test` | Runs `tests/workspace.spec.ts` only |

TypeScript settings: `moduleResolution: "Bundler"`, `allowImportingTsExtensions` and `verbatimModuleSyntax` are on. Code run by tsx (server, scripts, tests, and the `src` modules they import) imports with explicit `.ts`. `src/main.ts` is bundled only by Vite and uses extensionless imports, so the extension is a convention there, not a requirement. Type-only imports must use `import type`. Node ≥ 22.18 runs the `.ts` files through `tsx`. The only runtime dependency is `three@0.186.1`, and every version in `package.json` is pinned exactly.

---

## 8. Testing

| Suite | Covers | Fixture approach |
|---|---|---|
| `tests/engine.test.ts`, `tests/engine-pause.test.ts`, `tests/engine-jobs.test.ts` | Demo rules, decisions/release, mission pauses, demo/live separation, finding dedup, template validation, opt-in and serialized provider jobs, queue races, aborts, direction re-runs, the QA handoff, restart recovery, history retention/clipping/shutdown, `create_task`, `set_task_preview`, scheduler save failures, worktree-handoff choices, shared input limits. `engine-pause`: founder pauses, resume re-evaluation, repo-switch `pausedFrom`, legacy restores. `engine-jobs`: `runJob` save failures, the inspection/`close()` race, skipping tasks without an agent, restart checkpoints | `fixture(t, {tasks, run, findings, now})` in `tests/helpers/engine-fixture.ts`: temp dir with a non-git `repo/` and a `state/` store; `workspace.json` pre-written with `activeMode:'live'`; fake `EngineAdapters` that record calls (the default fake run returns a `<tmp>/retained` path that does not exist); `{scheduler:false}`, calling `engine.tick()` manually. Helpers `task()` and `waitFor()` |
| `tests/http.test.ts` | Origin rejection; 400/413/415/405; the SSE stream; static symlink and `%2e%2e` escapes; the template omits `repoPath` | Real engine with no-op adapters; fake `dist/`; `maxBodyBytes: 2048`; port 0 |
| `tests/artifacts.test.ts` | Inventory, protected paths, traversal, foreign repo or worktree, symlinks and hard links, size/binary/UTF-8 limits, runner failures (409/503), preview CSP and checkpoint previews | Real git repo plus `git worktree add --detach`; preview routes use a duck-typed fake engine |
| `tests/adapters.test.ts` | Sanitized provider status, the inspector, dirty/unborn repo refusal, exact CLI argv, command evidence, direction parsing, prompt decisions, timeout/truncation errors, upstream validation, worktree comparison, `runCommand` abort and cap, failed worktree add, deleted repo/worktrees, missing `TMPDIR` and missing-CLI classification | Real git repos from `repository(commit)`; `providerRunner()` stubs `claude`/`codex` (including `--version`, `login` and `auth`, because `runProviderTask` re-runs the provider check) and forwards `git` to the real `runCommand`; `input()` builds the task input; `cleanup()` removes the worktrees. No model CLI ever runs |
| `tests/local-pilot.test.ts` | Argument parsing, readiness-only default, the two-job mission, refusals, outcomes, the read-only viewer | Temp repo whose `.gitignore` contains `.startup-os/`; a strict runner that forwards `git` to the real `runCommand`, answers `codex --version` and `codex login status`, and throws on any other native command |
| `tests/mission-map.test.ts` | `inferTaskStage`, `describeHandoff`, `decisionImpact`, `renderMissionMap` escaping and edges | Pure, over `createState('live')` and one `createState('demo')` render |
| `tests/workspace.spec.ts` | UI flows: decisions, mission, repo connect/dismiss, mobile overflow, 3D office and its WebGL fallback, mission inspector, preview sandbox, the preview kept live (and focus kept in the workbench) across unrelated updates, timeline replay, form limits and provider labels. The template round-trip goes through the API only; the UI export/import path and `office-ui-fallback` are untested | `npm run dev` with an isolated `STARTUP_STATE_DIR`; the API is called directly at a hard-coded `http://127.0.0.1:4174`; `beforeEach` runs `reset_demo` and pauses |

Running a subset:

```sh
npx tsx --test tests/engine.test.ts                                  # one file
npx tsx --test --test-name-pattern="output-limit" tests/engine.test.ts  # one test by name
npx playwright test -g "<test title>"                                # one e2e test
```

Requirements:

- `git` on PATH with worktree support. Fixtures pass `-c user.name/-c user.email`, so no global identity is needed.
- For e2e, Chromium at `CHROMIUM_PATH`. SwiftShader flags let WebGL render headless. With full Chromium's new headless mode, trusted clicks are not routed into the process-isolated `sandbox="allow-scripts"` preview frame, so the preview interaction test fails; `chrome-headless-shell` or a headed run under `xvfb-run` passes. Headed Chromium is unaffected.
- Nothing may be listening on `:5173` (`reuseExistingServer:false` plus `strictPort`) or `:4174`. The spec hard-codes the API at `127.0.0.1:4174` and Playwright does not override `STARTUP_PORT`, so with `:4174` taken, setup actions such as `reset_demo` can reach whatever server already listens there.

Test conventions:

- Name unit tests `*.test.ts`. A new e2e file also needs a `testMatch` change in `playwright.config.ts`.
- Always open the engine with `{scheduler:false}`.
- `dispatch` returns before a provider job runs (`runJob` is not awaited), so wait for job effects with `waitFor()`.
- A fake `runProviderTask` that receives `upstreamWorkspacePath` must return `worktreeChanged:false`, or the engine sends `done` parents back to `review`. That re-review path currently has no test.
- e2e selectors rely on exact UI copy, `data-testid`s and seed ids (`demo-launch-channel`, `demo-engineering`).

---

## 9. Common change recipes

**Add a workspace action (any state mutation).**

1. Add a variant to `WorkspaceAction` in `src/lib/types.ts`.
2. Add a `case` to `validateAction` in `server/engine.ts`. Use `keys()` to reject unknown fields, and validate with `string`, `choice` and `bool`. `string()` requires an explicit maximum: add it to `LIMITS` in `src/lib/limits.ts` and use the same constant for the form control's `maxlength`.
3. Add a `case` to the `dispatch` switch. Throw `ActionError(msg, status)` for refusals; the rollback is automatic. Add an entry to `titles`, which is typed `Record<WorkspaceAction['type'], string>`, so `tsc` flags a missing one. Persist, checkpoint (`kind` = the type), emit and `pump()` all happen for you.
4. In `src/main.ts`, call `requestAction({...})` from a `data-action`/`data-form` handler. Disable the control in replay (`disabled()`), and if it is a form control, rely on the post-render replay disabling. A new `data-*` click attribute goes into the click handler's ordered `if` chain before the `data-action` switch. If the action is submitted from a modal, add its type to the modal-closing condition in `requestAction`.
5. Add tests in `tests/engine.test.ts`, plus `tests/http.test.ts` if the validation is HTTP-visible.

Do not add new POST routes; `/api/actions` is the single mutation endpoint the origin checks were designed around.

**Add a read-only endpoint.**

1. Add a branch in `createWorkspaceServer` after the POST handling and before the `/api/*` 404 fallthrough. Use `json(response, status, value)`, and throw `ActionError` or `ArtifactError` with a status. Routes match in order: a new path under `/api/history/` must come before the checkpoint regex (otherwise `/api/history/summary` returns 404 "Unknown history checkpoint."), or use a path that no earlier pattern matches.
2. The host check already covers it. The endpoint is also reachable through the pilot viewer, whose read-only `Proxy` blocks only `dispatch` ([§4.8](#48-local-pilot-scriptslocal-pilotts)), so call only non-mutating engine methods or extend that `Proxy`.
3. If it reads worktree files, go through `server/artifacts.ts`. Do not touch `fs` directly.
4. Add a test in `tests/http.test.ts`.

**Add a task status.**

1. Extend `TaskStatus`. `tsc` will then flag `statusLabels` in `src/main.ts` and `src/mission-map.ts` and `statusColors` in `src/office-scene.ts`.
2. Decide terminal membership in **both** `terminal` (`server/engine.ts`) and `terminalStatuses` (`src/mission-map.ts`).
3. Add the transitions in the `task_action` cases and `runJob`, and check `release()`, `pump()` and `refresh()`.
4. Update the hard-coded status lists, which `tsc` does not flag:
   - `src/main.ts`: the control gating in `taskDialog`; the panel filters (`activePanel`, `deliveredPanel`, `proposalPanel`); the counts in `sidebar()` and `missionCard()`; `agentStatus()`; the open-task count in `officeInspector()`; the status dot in `officeDirectory()`.
   - `src/office-scene.ts`: the agent status-light selection and the arc readiness and colour logic in `update()`.
   - `dependenciesDone` (`server/engine.ts`) and its mirror `describeHandoff` (`src/mission-map.ts`), if the status should satisfy prerequisites.
   - The CSS `.status-<status>` / `.mission-status-<status>` classes. Only some statuses have them today, so this usually means adding new ones.
5. `WorkspaceStore.load` does not validate per-task fields, so older files keep loading.

**Add a department.**

1. Extend `DepartmentId`, then update:
   - `departments` in `server/seed.ts`, which drives server validation;
   - at least one seed agent in `seedAgents()` (`server/seed.ts`). Without an enabled teammate, `create_task` for the department is refused (409), its inspector findings get `agentId: null`, and `pump()` never runs them;
   - the hard-coded "seven departments" copy in the demo activity (`createState`);
   - both `inferTaskStage` maps (`server/seed.ts`, `src/mission-map.ts`);
   - `zones` in `src/office-scene.ts`, or the department is not drawn;
   - `deptIcon` and `departmentIntro` in `src/main.ts`;
   - the `.dept-<id>` class in `src/styles.css`.
2. Plan a migration for existing data. `state.departments` is persisted and the UI reads it, so an existing `workspace.json` will not show the new department until its state is recreated or migrated (`reset_demo` handles only the demo).

**Add a provider.**

1. Extend `ProviderId` in `src/lib/types.ts`. `tsc` then flags the `Record<ProviderId, …>` tables that need an entry:
   - `providerLabels` in `src/lib/provider-labels.ts`. Every UI label, the provider select, the settings cards and `PROVIDER_IDS` (and so the server's `providers` validation set and `checkProviders`) derive from it.
   - `AUTH_STATUS_ARGS` and `RUN_ARGS` in `server/providers.ts`. The `runProviderTask` guard accepts any provider with `RUN_ARGS`.
2. Then update by hand in `server/providers.ts`, because `tsc` does not flag these:
   - the auth-output parsing in `checkProvider` (anything that is not `codex` is parsed as Claude's JSON);
   - the final-message envelope in `finalReport` (an unknown provider yields no final report);
   - `commandEvidence`, if the CLI emits command events.

   If you add a result field, also add it to `ProviderResult` in `server/engine.ts`; `tsc` will not flag the omission.
3. Add a `.<id>-symbol` colour class in `src/styles.css` for the provider glyph.
4. Test with the stub runner pattern in `tests/adapters.test.ts`.

**Add a view.**

1. Extend `type View` in `src/main.ts`.
2. Write a `fooView(): string` that escapes every interpolation, and add it to the view ternary in `render()`.
3. Add a `data-view="foo"` nav button in `sidebar()`, and the view's title to the `current` ternary in `topbar()` (otherwise the breadcrumb falls back to "Company overview").
4. If the view needs data, load it in the `data-view` click branch, the way `timeline` calls `loadHistory()`.
5. Cover it in `tests/workspace.spec.ts`.

**Add an inspector finding.** Push a finding with a stable `key` (`<department>:<slug>`) in `inspectRepository`. Keys are deduplicated per repo path forever, so renaming a key re-proposes the finding on existing repos. A new finding field must also be added to `Finding` in `server/engine.ts`; `tsc` will not flag the omission. Test it in `tests/adapters.test.ts`.

---

## 10. Gotchas and invariants

**Engine and state**

- `locked()` is not reentrant. Never await `dispatch()` or `locked()` inside a locked operation.
- `connect_repo` and `inspect_repo` run the repository inspection inside the global lock, and `connect_repo` also runs the provider check there. A slow inspection blocks every action and the application of provider results.
- A repo finding that requires direction is **not** added to `unstartedTaskIds`. When the founder answers, it goes to `queued`, and with `allowProviderRuns` on it runs automatically. Founder-created tasks go back to `proposed` instead.
- Turning off `allowProviderRuns`, or pausing, does not dequeue `queued` tasks. Turning runs back on starts them immediately.
- Founder-created tasks match any repo. After `connect_repo` to a new path, only `source:'repo'` tasks are paused.
- `task.artifact` and `messages` grow without bound. Only `activity` is capped (250). Every dispatch deep-clones all data, history included, and every persist rewrites the whole pretty-printed file with fsync.
- After `close()`, a provider job's result phase can still persist. `close()` waits at most 5 s for it.
- Several rules are implemented more than once and do not agree:
  - The QA-agent role regex in `createQA` (`/quality|\bqa\b|test/i`) differs from the engineering "verify" regexes in the two `inferTaskStage` implementations (`server/seed.ts`, `src/mission-map.ts`), which also differ from each other.
  - The office's dependency arcs ignore `workspacePath` and open decisions, while `describeHandoff` checks both.

**Providers, worktrees, files**

- When provider auth is `null` (unknown), every run is blocked.
- A failed or interrupted `git worktree add` reports no `workspacePath`, but its `mkdtemp` directory is left in `tmpdir()`.
- Worktrees pile up in `tmpdir()` and in `git worktree list`. Once the porcelain listing passes 256 KiB, file inspection fails. Usually it fails with 409, because `runCommand` kills git mid-write and the `git()` helper sees a non-zero exit. It returns 403 ("not a registered retained worktree") only if git finished before the kill.
- A diff over 1 MiB is truncated and usually killed, recording "Diff inspection failed" or a truncated "Tracked file diff". Either way the comparison is incomplete and `worktreeChanged` is true.
- Claude runs never produce per-command evidence; only Codex `command_execution` events do. Both still get the bookkeeping `command` entries shown in the Checks tab.

**HTTP, dev and tooling**

- `dist/` and the default state dir are resolved against the cwd. Start the server from the repo root.
- `npm run dev` does not reload the API on change. Use `npm run dev:api` for watch mode.
- Playwright overrides only `STARTUP_STATE_DIR`, not `STARTUP_PORT`. The spec hard-codes `:4174`, and Playwright waits only for `:5173`.
- Form limits come from `LIMITS` in `src/lib/limits.ts`, the same constants `validateAction` uses. Two checks run in JavaScript before sending, because an attribute cannot express them: the preview's UTF-8 byte size (`maxlength` counts UTF-16 units, while the server also caps bytes), and a template import's serialized request size against the 256 KiB body limit.

**Client**

- `render()` is an `innerHTML` swap. Escape everything, and keep the office host detach/reattach pattern intact.
- Never re-insert the preview iframe or one of its ancestors (with `appendChild`, `replaceWith` or `innerHTML` on an ancestor): it reloads and loses its in-page state. Changing the preview's markup nesting makes `swapAroundPreview()` fall back to a full swap, which also reloads it.
- Positional `workspace-control-<n>` ids can send focus restoration to the wrong button when lists reorder.
- `main.ts` depends on exact markup strings: `<div class="mission-map-scroll">` and the first `<h3>` of the office inspector.
- Server notices from `requestAction` are not auto-dismissed; they stay until dismissed or replaced.
- History is newest first, and the replay scrubber depends on that order.
- `src/lib/types.ts` is the wire contract and the persisted format at the same time.

---

## 11. Where to look first

| Question | Start at |
|---|---|
| Why did a task change status? | `dispatch` / `release` / `runJob` in `server/engine.ts`, then the checkpoint `kind` in the Timeline |
| Why didn't a queued task run? | `pump()` gates: live mode, `allowProviderRuns`, repo, `paused`, `requiresDirection`, `dependenciesDone`, `taskMatchesRepo`, enabled agent (a task without one is skipped) |
| Why did a provider run fail before launching? | Early returns in `runProviderTask` (auth, commit, clean repo, upstream identity) |
| Why is a file missing from the workbench? | `protectedPath`, `--exclude-standard`, the `MAX_FILES` cap, the worktree registration check in `server/artifacts.ts` |
| Why didn't the UI update? | The SSE handlers at the bottom of `src/main.ts`, replay mode, `swapAroundPreview()`, the office `update()` signature |

---

## 12. Related docs

- [README.md](../README.md): what the product does, how to run it, and the development checks.
- [WORKSPACE_VIEWS.md](WORKSPACE_VIEWS.md): user-facing meaning of the mission map, handoffs, workbench, preview, office and timeline.
- [LOCAL_PILOT.md](LOCAL_PILOT.md): operator guide for `npm run pilot`.
- [FOUNDER_WORKFLOW.md](FOUNDER_WORKFLOW.md) and [AI_STARTUP_VISION.md](AI_STARTUP_VISION.md): hypothetical scenarios and vision. They are **not** specifications of current behaviour.
- [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md): Three.js and OrbitControls license.
