# Architecture and codebase guide

Startup Workspace is a local, single-founder web app that models an AI "startup team" of departments, agents, tasks and founder decisions. A Node HTTP server (`server/`) owns all state. The core is one in-process state machine, `WorkspaceEngine`, which persists to a single JSON file. The server can inspect a connected Git repository without running its code, and when the founder opts in it runs the native `claude` or `codex` CLIs one job at a time inside retained, detached Git worktrees. The browser UI (`src/`) is a framework-free TypeScript module that renders HTML strings and stays in sync through Server-Sent Events. The only way it changes anything is `POST /api/actions`. The app has two modes in one state file: `demo`, a sample replay that never calls a provider, and `live`, which is a real repository.

For user-facing behaviour, see the [README](../README.md), [WORKSPACE_VIEWS.md](WORKSPACE_VIEWS.md) and [LOCAL_PILOT.md](LOCAL_PILOT.md). This guide covers how the code works.

---

## 1. Repository layout

| Path | Responsibility |
|---|---|
| `server/index.ts` | HTTP server (`createWorkspaceServer`): host/origin checks, routes, SSE, static `dist/` serving. `main()` wires the engine to the real adapters and listens on `127.0.0.1`. |
| `server/engine.ts` | `WorkspaceEngine` state machine, action validation (`validateAction`, `validateTemplate`), repository scans before the lock (`scan`), scheduler (`tick`), provider job queue (`pump`/`runJob`), live-record bounds (`boundArtifact`, `boundState`), checkpoint recording. `ActionError` (HTTP status carrier). |
| `server/store.ts` | `PersistedWorkspace` shape, atomic `WorkspaceStore.load/save`, `freshWorkspace`, checkpoint creation, clipping and retention (`createCheckpoint`, `appendCheckpoint`). |
| `server/seed.ts` | The 7 `departments`, the 10 `seedAgents`, `createState(mode)` (the demo company "Northstar Studio" and an empty live company), and a re-export of the shared `inferTaskStage` from `src/lib/rules.ts` (the engine imports it from here). |
| `server/providers.ts` | `runCommand` (spawn with no shell, bounded output, cancellable), `checkProviders`, `runProviderTask` (worktree, cleanup after a failed add (`discardFailedAdd`), prompt, CLI run, evidence capture). |
| `server/artifacts.ts` | Read-only inventory and reads of changed files in a task's retained worktree (`listTaskFiles`, `readTaskFile`), and `retainedWorktree`, the worktree identity check that removal reuses. `ArtifactError`. |
| `server/worktrees.ts` | `removeTaskWorktree` (returns `WorktreeRemoval`): removes one validated, registered task worktree for the founder's `remove_worktree` action, then its empty `startup-team-task-*` directory, then prunes stale registrations. When the recorded directory is already missing, it deletes nothing and only prunes (see [§4.9](#49-worktree-removal-serverworktreests)). |
| `server/inspector.ts` | `inspectRepository`: evidence-only repository scan that produces proposal findings. Never runs project scripts. |
| `src/main.ts` | The whole UI: module-level state, `render()` (an `innerHTML` swap that keeps a live preview iframe), delegated event handlers, API calls, replay mode, workbench, preview iframe. |
| `src/mission-map.ts` | Pure functions: `inferTaskStage(task, state)` (a wrapper that looks up the task agent's role and calls the shared rule in `src/lib/rules.ts`), `describeHandoff`, `decisionImpact`, and the SVG/HTML string `renderMissionMap`. |
| `src/office-scene.ts` | Three.js 3D office (`createOfficeScene` → `OfficeSceneController`). Lazy-loaded into its own chunk. Exports `dependencyArc`, the office's arc-readiness rule, built on `describeHandoff`. |
| `src/lib/types.ts` | **Shared wire types** used by server, client, scripts and tests (`WorkspaceState`, `Task`, `WorkspaceAction`, …). |
| `src/lib/limits.ts` | `LIMITS`: input limits shared by `validateAction`/`validateTemplate`, the request body cap and the UI's form `maxlength`/`min`/`max` attributes. |
| `src/lib/provider-labels.ts` | `providerLabels` (`Record<ProviderId, …>` display names, glyphs and office colours) and `PROVIDER_IDS`, used by the server's provider set and the UI. |
| `src/lib/rules.ts` | Classification rules shared by the server and the UI, so they cannot disagree: `inferTaskStage(task, role?)` (stage inference) and `isQualityRole(role)` (the roles that verify delivered work, matched as whole words: qa, quality, test/tests/testing/tester(s), verify/verifier/verification). `createQA` and the engineering verify-stage rule both use `isQualityRole`. |
| `src/lib/worktrees.ts` | `worktreeRemovalBlocker(state, task, same?)`: why a task's worktree cannot be removed now, or `null`. Shared by the engine (which passes a canonical-path comparison as `same`) and the workbench's removal control. `sharedWorktreeTasks(state, task, same?)`: the other tasks that record the worktree as `workspacePath` or `handoffWorkspacePath`; the blocker, the engine's record clearing and the confirmation's list of done sharers all use it. Also `HANDOFF_WORKTREE`, the worktree-handoff decision option prefix. |
| `src/lib/code-fences.ts` | `FENCE_LINE`, the code-fence rule of `renderDocument`, and `fenceToReopen(text, start)`, the fence line `boundArtifact` puts after its marker when a clip leaves a code block open. Shared so the server's clipping and the document view cannot disagree. |
| `src/styles.css` | Single dark theme; office and mission-map styles. |
| `index.html` | `#app` mount point, meta CSP, `/src/main.ts` entry. |
| `scripts/dev.mjs` | `npm run dev`: spawns the API (tsx, no watch) and Vite together, and stops both when either exits. |
| `scripts/local-pilot.ts` | `npm run pilot`: readiness checks, and with `--run` one bounded Codex Engineering → QA mission plus a read-only viewer (see [§4.8](#48-local-pilot-scriptslocal-pilotts)). |
| `tests/*.test.ts` | Node test runner suites (engine and `engine-*`, http, artifacts, adapters, worktrees, local-pilot, mission-map, rules). |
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
    WTR["server/worktrees.ts"]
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
  ENG -- "EngineAdapters, remove_worktree only" --> WTR
  INS -- "git status, bounded reads" --> REPO
  PRV -- "git worktree add --detach, remove --force after a failed add" --> REPO
  PRV -- "spawn, prompt on stdin" --> CLI
  CLI -- "edits" --> WT
  ART -- "git diff, ls-files, bounded reads" --> WT
  WTR -- "retainedWorktree checks" --> ART
  WTR -- "git worktree remove --force, prune" --> WT
```

During development the browser talks to Vite on `:5173`, which proxies `/api` to `127.0.0.1:${STARTUP_PORT||4174}` (see `vite.config.ts`). In production, `npm start` serves `dist/` and the API from one port.

**What happens when the founder clicks Start on a live task:**

1. `src/main.ts` calls `requestAction({type:'task_action', taskId, action:'start'})` → `POST /api/actions`.
2. `server/index.ts` checks `Host`, `Origin` and `sec-fetch-site`, parses at most 256 KiB of JSON, and calls `engine.dispatch(body)`.
3. `dispatch` runs `validateAction` (outside the lock; `connect_repo` and `inspect_repo` also scan the repository there, see [§4.2](#42-engine-serverenginets)). Then, inside `locked()`, it deep-clones `this.data` as a rollback point and applies the start guards, so the task becomes `queued`. It then calls `refresh()` and `persist('task_action', …)`, which records a checkpoint and saves atomically, then `emit()` to SSE subscribers and `pump()`.
4. The HTTP response carries `{state, notice?}`. Every open `/api/events` stream receives the same state.
5. `pump()` picks the first eligible queued `cli` task that has an available agent and starts `runJob` without awaiting it. The job has three phases:
   1. A locked reservation that re-checks every gate, sets the task to `running` and persists `provider_started`.
   2. An **unlocked** `runProviderTask` call (worktree plus CLI).
   3. A locked result apply that moves the task to `review`, `waiting` or `failed`. It may also create a QA task, then calls `release()`, persists `provider_*` and emits.
6. The UI re-renders on each SSE `state` event.

---

## 3. Data model

All shared wire types live in `src/lib/types.ts`. Changing one changes the wire contract and the persisted file format. Module-local types live with their module (`PersistedWorkspace` in `server/store.ts`, `EngineAdapters` in `server/engine.ts`, `WorktreeRemoval` in `server/worktrees.ts`, `OfficeSelection` in `src/office-scene.ts`).

| Type | Key fields / notes |
|---|---|
| `WorkspaceState` | `schemaVersion: 1`, `mode: 'demo'\|'live'`, `company {name, mission, missionRevision, repoPath}`, `departments[]`, `agents[]`, `tasks[]`, `decisions[]`, `messages[]` (at most 500), `activity[]` (at most 250), `providers[]`, `config: RuntimeConfig`, `runtime {status, lastCycleAt, nextCycleAt, activeTaskId, error}` |
| `Task` | `status: TaskStatus`, `departmentId`, `agentId\|null`, `dependsOn: string[]`, `handoff?: 'delivery'\|'acceptance'`, `stage?`, `requiresDirection`, `evidence[]`, `artifact` (accumulated output text; only the most recent 1 000 000 characters are kept, behind a clip marker), `workspacePath?` (retained worktree: set from provider results as a canonical path, cleared by `remove_worktree` and when a re-run finds its own worktree missing), `handoffWorkspacePath?` (founder's worktree-handoff choice), `pausedByFounder?` (set by the `pause` action, cleared by `resume` and `dismiss`; decision release does not restore such a task), `preview? {html, source, updatedAt}`, `source: 'sample'\|'repo'\|'founder'`, `runType: 'sample'\|'audit'\|'cli'`, `missionRevision` |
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
  findingTaskIds: Record<string, string>;  // `${repoPath}\0${key}` -> taskId (findings, 'workspace-audit', `qa:${parentId}`, `founder:${taskId}`)
  dismissedFindingKeys: string[];          // keys never re-proposed for that repo path
  pausedFrom: Record<string, TaskStatus>;  // status to restore on resume / decision release (release skips founder-paused tasks)
  unstartedTaskIds?: string[];             // founder-created tasks and repository findings never started -> release() returns them to 'proposed'
  history?: Record<'demo'|'live', { checkpoints: HistoryCheckpoint[]; droppedCount: number }>; // newest first
}
```

`findingTaskIds`, `dismissedFindingKeys`, `pausedFrom` and `unstartedTaskIds` are **global, not per mode**.

- `findingTaskIds` and `dismissedFindingKeys` are never pruned.
- A `pausedFrom` entry is deleted only when its task is restored (`resume` or `resolve_decision`), so entries for dismissed or reset tasks remain.
- `unstartedTaskIds` loses an id on `start`, and `reset_demo` prunes the old demo task ids from it.
- `WorkspaceEngine.open()` backfills `unstartedTaskIds` for workspaces saved by older versions. It adds live tasks that are registered under a finding key (not `qa:`, `founder:` or `workspace-audit`), have `source:'repo'` and `runType:'cli'`, are `proposed` or `waiting` (or `paused` from one of those), and have no evidence with `source:'agent'`. A legacy finding that the old `release()` already moved to `queued` cannot be told apart from an explicit Start, so it stays queued.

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
- **Repo switch.** `connect_repo` to a different path pauses every non-terminal task that is `source:'repo'` or registered in `findingTaskIds`, which includes founder tasks created while a repo was connected. Like `mission()`, it does not overwrite the `pausedFrom` of a task that is already `paused`.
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
- **Checkpoints.** `createCheckpoint` clips snapshots more tightly than the live state, which the engine bounds separately (artifacts and messages only; see [Bounded live record](#42-engine-serverenginets) in §4.2).
  - Tier 1: artifact to 8192 characters, last 32 evidence items, evidence detail to 2048, previews over 16384 characters dropped, 80 messages, 80 activity items, message text and activity detail to 4000.
  - Tier 2 runs if the checkpoint is still over 1 MiB: task descriptions to 512, artifacts to 1024, the last 4 evidence items at 512 each, all previews dropped, decision context and answers to 1024, 20 messages and 20 activity items.
  - Tier 3 then drops tasks and then decisions, unchanged ones first, until the checkpoint fits, always keeping at least one of each.
  - Every clip is listed in `limitations`.
- **Retention.** `appendCheckpoint` `unshift`s, so entries are **newest first**. It pops the oldest past `HISTORY_RETAINED_LIMIT = 80` per mode or `HISTORY_BYTE_LIMIT = 8 MiB` per mode, incrementing `droppedCount`.
- **Locking.** No cross-process lock exists. Two servers that share a state dir silently overwrite each other.

### 4.2 Engine: `server/engine.ts`

**Construction and lifecycle.** `WorkspaceEngine.open(store, adapters, {now?, scheduler?})` runs these steps in order:

1. Backfills `stage` on tasks that lack it.
2. Records a `baseline` checkpoint for any mode that has no history, then bounds each mode's artifacts and messages (`boundState`, see [Bounded live record](#42-engine-serverenginets) below).
3. Canonicalizes the live tasks' `workspacePath` and `handoffWorkspacePath` with `realpath`, keeping a missing path as recorded, so one worktree has one spelling and the UI's string comparison in `worktreeRemovalBlocker` agrees with the server's canonical one.
4. Recovers live `running` tasks to `paused`, with runtime `interrupted`.
5. Backfills `unstartedTaskIds` for repository findings saved by older versions (see [Persisted file](#persisted-file-serverstorets)).
6. Runs `adapters.checkProviders()`. This spawns the CLIs before the port is bound. Live statuses are copied into demo.
7. Persists `recovery` or `workspace_opened`. The save always happens, but a plain restart records no checkpoint (see `checkpointView` below); recovery records one in live, and so does any other change the steps above make (such as a clipped artifact).
8. Starts a 1 s `setInterval(tick)` unless `scheduler: false`.

`close()` invalidates and aborts the job, pauses live `running` tasks, persists `shutdown` and then waits up to 5 s for the job.

`EngineAdapters` is `{inspectRepository, checkProviders, runProviderTask, removeWorktree}`. These are injected so that tests and the pilot can substitute fakes. `engine.ts` declares its own structural copies of the adapter types (`Finding`, `Inspection`, `ProviderResult`, and inline types for the run input and the removal input and result) rather than importing them from `inspector.ts`, `providers.ts` and `worktrees.ts`. A field added to `ProviderTaskResult`, `InspectionFinding` or `WorktreeRemoval` therefore compiles but is ignored by the engine, and the engine cannot pass `timeoutMs`.

**Concurrency.**

- `locked(op)` is a promise-chain mutex. It is **not reentrant**: never await `locked()` or `dispatch()` from inside a locked operation, or it deadlocks. `pump()` is safe inside the lock only because `runJob` enqueues its own lock and nobody awaits it.
- `dispatch(input)`:
  1. Validates outside the lock.
  2. For `connect_repo` and `inspect_repo` only, awaits `scan()` before the lock (see [Repository scans](#42-engine-serverenginets) below). Every other action joins the lock queue synchronously, so it stays ordered before a job reservation that a later `pump()` enqueues; the pilot's stop ordering depends on this ([§4.8](#48-local-pilot-scriptslocal-pilotts)).
  3. Inside the lock, rejects with 503 if the engine is closed.
  4. Deep-clones `this.data` as `before`.
  5. Applies the action.
  6. Calls `refresh()` on the active state and on live.
  7. Persists, with checkpoint `kind` equal to the action `type`. Titles come from the `titles` record.
  8. Calls `emit()` and `pump()`, then returns `{state, notice?}`.

  Any throw restores `before`. The rollback cannot undo an `AbortController.abort()` that has already fired, or a worktree Git has already removed: once `remove_worktree`'s adapter call returns, the case sets `irreversible` and the action is saved through `persistJob()` instead of `persist()`, so a failed save keeps the cleared record in memory instead of rolling it back.
- `persist()` records a checkpoint only for modes whose state actually changed, or for modes it is forced to record. It compares `checkpointView()` of each mode against `this.persisted`, which ignores `providers[].checkedAt` and `runtime.nextCycleAt`: a restart re-checks providers and re-arms the schedule, and neither alone is worth a checkpoint. Switching `activeMode` alone records nothing.
- **Persistence failures.** Only `dispatch` rolls back; `persist()` itself restores only `data.history`.
  - `runJob` saves (`handoff_blocked`, `provider_started`, the result and `provider_error`) go through `persistJob()`. On a failed save it keeps the in-memory change (a provider run cannot be undone), adds "<change> could not be saved: <error>" to a private `unsaved` set, logs it and returns, so `emit()` still runs and the job slot is released. A start that could not be saved still runs.
  - `remove_worktree` saves through `persistJob()` too ("The worktree removal could not be saved: …"), and its notice then adds that the change is kept until a later save succeeds.
  - `getState()` appends `unsaved` reports to the live `runtime.error`. They are never written to `workspace.json`; the next successful save also saves the kept changes, so `persist()` clears them.
  - In `tick()`, if the `inspection_error` save also fails, the error and the backed-off `nextCycleAt` stay in memory and the save failure is shown as an unsaved report. After `close()`, `tick()`'s error handler changes and saves nothing. The scheduler timer catches anything else `tick()` rejects with and logs it.

**Dependencies and handoffs** (`dependenciesDone`):

- Default rule: every parent must be `done`. A missing parent id blocks the task forever.
- `handoff === 'delivery'`: the parent may be `review` or `done`, **and** must have a `workspacePath`. `'acceptance'` exists in the type but is never assigned, so it behaves like the default.
- `createQA(parent)` runs after a non-invalidated job ends in `review`. It only fires for an engineering parent that is not itself a `delivery` handoff and has a `workspacePath`.
  - It needs an enabled engineering agent whose role passes `isQualityRole` (`src/lib/rules.ts`). This is the same rule that puts that role's engineering work in the verify stage, and it matches whole words only, so "Attestation engineer" does not qualify.
  - It is deduplicated by `${repoPath}\0qa:${parentId}`.
  - The QA task is created **`queued`** with `handoff:'delivery'` and `stage:'verify'`, so it runs automatically in the parent's worktree.
- **Worktree coherence.** At reservation, the engine collects the `workspacePath` values of all `cli` parents. If there is more than one distinct path, or any parent has none, and the task's `handoffWorkspacePath` is not one of those paths, the task goes to `waiting` with the decision "Choose a coherent worktree handoff", and the engine persists `handoff_blocked` without calling a provider. Changes in different worktrees are never combined automatically.
  - The decision offers one `handoff:worktree:<parentId>` option per distinct parent worktree, plus `handoff:hold`. The `HANDOFF_WORKTREE` prefix lives in `src/lib/worktrees.ts`, because an open decision that offers a worktree blocks its removal.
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

**Repository scans** (`scan()`). The repository inspection and the provider check can be slow, so `connect_repo` and `inspect_repo` run them before the lock and do not block other actions or provider results. The action then re-validates under the lock what the scan depended on.

- `scan()` refuses with 503 if the engine is closed.
  - `inspect_repo`: requires live mode and a connected repo (409), records the last applied connect number, and inspects the connected path.
  - `connect_repo`: takes a request number (`connectRequests`), realpaths the path (400 if missing), requires a directory (400), refuses with 409 while a job holds the slot, then runs `inspectRepository` and `checkProviders`.
  - Both numbers are taken synchronously at dispatch, before the first `await`.
- Under the lock, `connect_repo` re-checks the job slot (409) and is refused with 409 ("A later repository connection was applied…") when a later-requested `connect_repo` has already been applied, so connects apply in request order whichever scan finishes first. `connected` records the applied request number, and is set only after a successful save.
- Under the lock, `inspect_repo` is refused with 409 ("The connected repository changed during the inspection. Inspect it again.") if the live repo path differs from the scanned one or any `connect_repo` was applied during the scan, including a switch back or a reconnect of the same path.
- `inspect(state, scan)` is synchronous and only applies a scan.

**Proposals and repository scoping** (`inspect()`):

- Findings are keyed `${repoPath}\0${finding.key}`. A finding is skipped if its key is already in `findingTaskIds` or `dismissedFindingKeys`, and **this dedup lasts forever**.
- New finding tasks are `source:'repo'`, `runType:'cli'` and `proposed`, or `waiting` plus a decision when the finding sets `requiresDirection`. Each is assigned to the first enabled agent in its department. Their ids go into `unstartedTaskIds`, so, like founder-created tasks, a finding needs an explicit Start: a direction finding returns to `proposed` when its decision is answered.
- One audit task per repo (`…\0workspace-audit`, `runType:'audit'`, status `review`, department `operations`) is refreshed on every inspection unless it is `dismissed` or `done`.
- `taskMatchesRepo`: tasks that are registered in `findingTaskIds` belong to that repo. In live mode with a repo connected, `create_task` registers the new task under `${repoPath}\0founder:${taskId}`, so it belongs to that repo like repo tasks: `connect_repo` to another path pauses it, `start`, `resume` and the `create_task` dependency check refuse it there (409), and `pump()`/`runJob` skip it. Founder tasks created with no repo connected, and founder tasks saved by older versions, are not registered and match **any** repo.

**Scheduler and provider queue.**

- `tick()` does nothing outside live mode. When `autoInspect` is on, the team is not paused, a repo is connected, `nextCycleAt` has passed and no scheduled scan is still in progress (the in-memory `inspecting` flag), it dispatches `inspect_repo`. An error is recorded as `inspection_error` (a repeat of the same error adds no checkpoint), unless `close()` ran meanwhile, the active mode is no longer live, or the repo path or applied connect changed during the scan; such a failure is discarded. Every tick then calls `pump()`.
- `set_config` always resets `nextCycleAt = null`, which restarts the cycle.
- `pump()` runs **at most one job**, in live mode only, and only with `allowProviderRuns` on and a repo connected.
  - It picks the first `queued` `cli` task, in array order, that is ungated, has its dependencies done, matches the repo and has an available agent.
  - If the assigned agent is disabled, it falls back to any enabled agent in the same department, and `runJob` overwrites `task.agentId` with that agent.
  - Queued tasks with neither an enabled assigned agent nor an enabled agent in their department are skipped, so they do not block later runnable tasks; they run once an agent is enabled.
- `runJob`:
  - Phase 1 re-checks every gate. If any gate fails, the task stays `queued`.
  - Phase 3 appends output (stdout, stderr and error, clipped to 250 000 characters per job) to `task.artifact` and then bounds the artifact with `boundArtifact`. A thrown job error's "Job failed: …" append is bounded the same way.
  - A job succeeds only when `exitCode === 0 && !interrupted && !timedOut && !truncated && !error`. On success, a `directionRequest` or `blockedReason` moves the task to `waiting`; otherwise it moves to `review`.
- Provider context:
  - All retained messages (at most `MESSAGES_RETAINED_LIMIT`, 500), plus one `system` message per parent containing its title, artifact and worktree. `promptFor` then keeps only the last 20 messages and clips each to 2000 characters (see [§4.3](#43-providers-serverprovidersts)), so a downstream role, including the automatic QA handoff, sees only the start of the parent's retained output, not its final report. After a clip, that excerpt starts with the clip marker and the oldest retained output.
  - **All** resolved decisions, ranked: linked to the task, then same department, then product, then other, then newest `answeredAt`.

**Bounded live record.** Every dispatch deep-clones the data and every save rewrites it, so the engine caps the two fields that grow with every job and message. Both constants are exported from `server/engine.ts`.

- `task.artifact` keeps the most recent `ARTIFACT_RETAINED_CHARS` (1 000 000) characters behind one `[Earlier output clipped: N earlier characters were removed …]` marker line (`boundArtifact`). N adds up across clips, and a clip never starts inside a surrogate pair.
  - When the cut falls inside a code block, or leaves a partial first line that would read as a fence on its own, the marker ends with " The clip fell inside a code block, which is reopened below.]" and is followed by one fence line from `fenceToReopen` (`src/lib/code-fences.ts`): the block's own backticks and language word, at most 100 characters. The retained text then renders as code or prose where it did before.
  - That fence belongs to the marker. It is not counted in N or against the cap, and a later clip strips it and recomputes it. Both marker forms match `CLIPPED_ARTIFACT`, so markers saved by older versions still parse.
- `message()` keeps the most recent `MESSAGES_RETAINED_LIMIT` (500) messages, dropping the oldest. `activity` keeps the newest 250.
- `open()` applies both caps to each mode (`boundState`) before its first save, so an oversized `workspace.json` from an older version is clipped the first time a newer server opens it, and the clip appears in that open's checkpoint.
- Evidence lists, decisions and the task list are not capped.

**Worktree removal** (`remove_worktree`). The founder's explicit action is the only path that deletes a retained worktree; accepting a delivery never merges or removes one. (A failed `git worktree add` is never retained; `runProviderTask` cleans up after it itself, [§4.3](#43-providers-serverprovidersts).)

- References are compared canonically: inside the lock, the case realpaths every task's `workspacePath` and `handoffWorkspacePath` and treats each spelling that resolves to the task's worktree as an alias. A path that no longer exists keeps its recorded spelling.
- `worktreeRemovalBlocker` (`src/lib/worktrees.ts`) must return `null`, else 409 with its reason. It refuses outside live mode, without a `workspacePath`, for a `queued` or `running` task, and while any task is `running`. It then names every other non-dismissed task that still relies on the worktree:
  - one that records it as `workspacePath` or `handoffWorkspacePath` (`sharedWorktreeTasks`) and is not `done`;
  - an unfinished (not `done`) dependent of the task, or of a `done` sharer whose own `workspacePath` is this worktree, that would inherit it: a `delivery` handoff, which can start only while that task records a worktree, or a `cli` follow-up with no other prerequisite in a different retained worktree, whose handoff decision would otherwise offer only a hold. A follow-up whose founder chose a different worktree (`handoffWorkspacePath`) does not count;
  - the tasks of an open "Choose a coherent worktree handoff" decision whose `handoff:worktree:<id>` option is this task or another task that records the same worktree.

  `done` and `dismissed` sharers do not block: removal clears their records, and `done` tasks cannot be dismissed. Last, a task that can still start again (not `review`, `done` or `dismissed`) is refused when it depends on a `done` prerequisite whose own `workspacePath` is this worktree. Clearing that record would leave a delivery handoff unable to start and offer any other follow-up only a hold. Once the task is dismissed, the worktree can be removed through either task.
- The engine then refuses while a job holds the slot or with no repo (409), and for a task of another repository (`taskMatchesRepo`, 409 "Reconnect this task’s repository before removing its worktree."). The UI cannot mirror that last check, because `findingTaskIds` is not in `WorkspaceState`. Only then does it call `adapters.removeWorktree({repoPath, workspacePath})` **inside the lock** ([§4.9](#49-worktree-removal-serverworktreests)).
- On success it clears the path from the task (and a matching `handoffWorkspacePath`) and from every `done` or `dismissed` sharer, adds observed `kind:'command'` evidence to each, and records activity and a notice. Their wording depends on the adapter result's `missing`, which is optional in the engine's inline type:
  - normally the evidence and the activity are "Retained worktree removed";
  - with `missing:true` the evidence is "Retained worktree already missing" (its detail says nothing was deleted), the activity is "Missing retained worktree cleared", and the notice says the worktree was already missing.

  The save goes through `persistJob()` (see the persistence failures above).

**Demo vs live.**

- `getState`, history and the template all read only `activeMode`.
- Demo restrictions:
  - `allowProviderRuns:true` is refused (409).
  - `inspect_repo` is live-only and `run_demo_cycle` is demo-only.
  - `pump`/`runJob` require live mode.
- `reset_demo` rebuilds the demo with `createState('demo')` and keeps live intact.

### 4.3 Providers: `server/providers.ts`

**`runCommand(command, args, {cwd, input, signal, timeoutMs, outputLimitBytes})`** is the only subprocess primitive. `checkProviders`, `runProviderTask` (`commandRunner`), `listTaskFiles`/`readTaskFile`, `removeTaskWorktree` and the pilot accept an injectable `CommandRunner`. `inspectRepository` calls `runCommand` directly, so it always runs real git and can only be replaced as a whole through `EngineAdapters`.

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
   - **Fresh**: `realpath(mkdtemp(tmpdir()/startup-team-task-))/workspace`, created with `git -c core.hooksPath=<nonexistent> worktree add --detach <ws> HEAD`. `workspacePath` is reported only after the add succeeds. After a failed, interrupted or thrown add, the run removes the worktree Git partly created and its empty mkdtemp directory, and keeps anything else (see the end of this section). Fresh and inherited worktrees both report a canonical path, so one worktree has one spelling even when `tmpdir()` is a symlink (`/var` on macOS).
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

Providers never remove or prune a retained worktree. Only the founder's `remove_worktree` action does, through `removeTaskWorktree` in `server/worktrees.ts` ([§4.9](#49-worktree-removal-serverworktreests)); the pilot's bounded adapters refuse it (403).

The one exception is a fresh `git worktree add` that fails, is interrupted or throws. That run records no `workspacePath`, so `remove_worktree` could never reach what it left, and `discardFailedAdd` cleans up only what the run created:

- If `lstat` shows a real directory (never a symlink) at the exact path `<mkdtemp>/workspace`, it runs `git -c core.fsmonitor=false worktree remove --force <path>` from the repo through the same runner, without the abort signal (30 s, 64 KiB). With a single `--force` and no `prune`, Git itself refuses a locked worktree and any path it did not register.
- It then `rmdir`s the mkdtemp directory, which removes it only if it is empty.
- Anything else (a locked or unregistered partial worktree, a symlink or other non-directory, other files) is kept, with `command` evidence "Failed worktree add left files". A removal through Git records "Partly created worktree removed"; an add that left nothing records no cleanup evidence.
- Cleanup never throws, so the add failure stays the error the run reports.

`promptFor` bounds the context: the last 20 messages, each clipped to 2000 characters; decisions within a 20 000-character budget ranked by relevance, with omissions stated; and the mission, title, description and each decision answer clipped to 6000, 1000, 8000 and 4000 characters. It also states the behavioural contract: no publishing, deploying, credential reads, commits or merges.

### 4.4 Artifacts: `server/artifacts.ts`

These are read-only views of a task's retained worktree, served through `/api/tasks/:id/files|file|preview`. Limits: `MAX_FILES = 200`, `MAX_FILE_BYTES = 256 KiB`, `MAX_LIST_BYTES = 256 KiB`, `MAX_WORKTREE_LIST_BYTES = 16 MiB`.

- **`taskWorkspace`** checks that the task exists (else 404) and has a `workspacePath`, and that a repo is connected (else 409). It then delegates to the exported **`retainedWorktree(repoPath, workspacePath, runner)`**, which worktree removal reuses and which returns the canonical `{repo, workspace}`:
  - both paths realpath (else 409), and the workspace differs from the repo and is a directory (else 403);
  - `--show-toplevel` matches and `--git-common-dir` is the same for both (else 403);
  - the workspace is **registered** in `git worktree list --porcelain -z` (else 403). Every retained or stale worktree adds a listing entry, so this listing has its own bound (`MAX_WORKTREE_LIST_BYTES`, 30 s). A truncated listing authorizes nothing. An exact match with the canonical path is tried before a `realpath` of each listed entry.

  Every git call in this module goes through the `git()` helper, which always passes `-c core.fsmonitor=false` and takes an optional output cap (default `MAX_LIST_BYTES`) and timeout (default 6 s); only the registration listing raises them. A non-zero exit or timeout gives 409; a git that cannot be spawned gives 503.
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
| `connect_repo` | `path` (≤ 4096), `mission?` | Before the lock (`scan()`): realpath, must be a directory, 409 while a job holds the slot, then the repo inspection and the provider check. Under the lock: 409 if a job started meanwhile or a later-requested `connect_repo` was already applied. Switches to live, pauses the old repo's tasks (`source:'repo'` and registered founder tasks), applies the inspection and provider statuses. |
| `set_mode` | `mode` | Entering demo pauses the running live job |
| `reset_demo` | — | Rebuilds the demo; live kept; forces a demo checkpoint |
| `set_config` | `config: Partial<RuntimeConfig>` | `allowProviderRuns:true` gets 409 in demo. `paused` or disallowing runs pauses the running job. Always resets `nextCycleAt`. |
| `resolve_decision` | `decisionId`, `optionId?`, `answer?` (at least one) | Option `revise` needs `answer`; releases gated tasks. On a worktree-handoff decision, `handoff:worktree:<parentId>` records the task's `handoffWorkspacePath` (409 if that parent has none), and anything else parks the task in `proposed` ([§4.2](#42-engine-serverenginets)). |
| `task_action` | `taskId`, `action: start\|pause\|resume\|dismiss\|accept` | See the [lifecycle](#task-status-lifecycle). In live, `start` of a `cli` task needs `allowProviderRuns` and a repo, and `start` and `resume` refuse (409) a task registered to another repo. |
| `create_task` | `title` (≤ 160), `description` (≤ 8000), `departmentId`, `agentId?`, `priority?`, `dependsOn?` (≤ 100, unique), `requiresDirection?` | The agent must be enabled and in the same department. Dependencies must exist, not be dismissed and match the repo (409). The task becomes `proposed` or `waiting`, never started. In live mode with a repo connected it is registered under `${repoPath}\0founder:${id}` and belongs to that repo. |
| `set_task_preview` | `taskId`, `html` (≤ 64 KiB) or `null` | `null` removes the preview |
| `remove_worktree` | `taskId` | 404 for an unknown task. 409 from `worktreeRemovalBlocker`: not live, no worktree, task `queued` or `running`, any task `running`, other non-dismissed tasks that are not `done` and reference the worktree, wait to inherit it or are asked about it by an open handoff decision (named), or a task that can still start again from a `done` prerequisite's worktree. Also 409 while a job holds the slot, with no repo, or for a task of another repository. Git runs **inside the lock**; its refusals are 403, 409 or 503 ([§4.9](#49-worktree-removal-serverworktreests)). A worktree directory that is already missing is cleared rather than refused. Clears the recorded paths of the task and its `done` or `dismissed` sharers, adds observed `command` evidence ("Retained worktree removed" or "Retained worktree already missing"), activity and a notice; saved through `persistJob()` ([§4.2](#42-engine-serverenginets)). |
| `send_message` | `text` (≤ 8000) | Becomes context for later provider jobs |
| `update_agent` | `agentId`, `name?`, `role?`, `provider?`, `enabled?` | |
| `add_agent` | `name`, `role`, `departmentId`, `provider` | Max 100 agents |
| `inspect_repo` | — | Live only. The scan runs before the lock; 409 ("The connected repository changed during the inspection") if the repo path changed or any `connect_repo` was applied meanwhile. |
| `run_demo_cycle` | — | Demo only; not while paused |
| `import_template` | `template` (1–100 agents) | 409 when the active mode is live and a provider job is running. Reassigns `agentId` on **every** task; triggers a mission change. |

### 4.7 Seed: `server/seed.ts`

`createState('live')` returns "My Company" with an empty mission, no tasks and the 10 seed agents. `createState('demo')` returns "Northstar Studio" with 11 fixed `demo-*` tasks and the open decision `demo-launch-channel`. e2e tests depend on these ids. The departments array is **copied into each state**, and the UI reads `state.departments`. The server validates department ids against the seed `departments` constant. `inferTaskStage` is re-exported from `src/lib/rules.ts`, the same rule the mission view uses.

### 4.8 Local pilot: `scripts/local-pilot.ts`

Operator steps are in [LOCAL_PILOT.md](LOCAL_PILOT.md). The module exports `parsePilotArgs`, `checkPilotReadiness`, `launchLocalPilot` and `observePilotOutcome`, which the tests call directly; `main()` runs only when the file is the entry point.

- **Readiness.** Node ≥ 22.18, a committed and clean repo, Git-ignored pilot storage, writable Git, checkout, temp and Codex storage, and Codex installed and signed in. `dist/` is optional.
- **State.** Each `--run` opens a fresh engine (`scheduler:false`) in `<repo>/.startup-os/local-pilot/run-*`. That directory must be Git-ignored, or the run's own state dirties the checkout and the clean-repo gate fails. The pilot then dispatches `connect_repo`, `import_template` (roles `Product engineer` and `Quality engineer`), a setup `send_message` and `create_task`, enables provider runs and starts the task.
- **Bounded adapters.** `boundedAdapters` drops every inspector finding and allows exactly two Codex jobs: the engineering task run by role `Product engineer`, and its QA task (found by `handoff:'delivery'` and `dependsOn:[engineeringId]`) run by role `Quality engineer` in the engineering worktree. Changing `createQA` (`handoff`, `dependsOn`), `isQualityRole` in `src/lib/rules.ts`, or those role strings breaks the pilot. Its provider runs use a 600 s timeout. Its `removeWorktree` always throws a 403 `ActionError`: the pilot keeps both retained worktrees for review.
- **Read-only viewer.** The engine is wrapped in a `Proxy` whose `dispatch` throws a 403 `ActionError`. The request listener is replaced: `/api/*` is forwarded to `createWorkspaceServer`, and everything else gets a self-refreshing evidence page under a strict CSP. Only `dispatch` is blocked, so every new `/api/*` endpoint and any engine method it calls is reachable here too.
- **Stopping.** `finish()` enqueues the stop `set_config` (`allowProviderRuns:false`, `paused:true`) synchronously, including from the state subscriber. Because `locked()` is FIFO, the stop runs before the next reserved `runJob` phase 1, which re-checks permissions. Keep that call synchronous.
- **Outcome.** `observePilotOutcome` maps the engineering and QA statuses to `ready_for_review`, `needs_direction`, `failed`, `interrupted` or `blocked`; a 25-minute deadline gives `timed_out`. The result goes to `pilot-result.json` in the state directory.

### 4.9 Worktree removal: `server/worktrees.ts`

`removeTaskWorktree({repoPath, workspacePath}, runner?)` is the production `removeWorktree` adapter, wired in `main()`; the pilot's bounded adapters refuse removal ([§4.8](#48-local-pilot-scriptslocal-pilotts)). The engine calls it only for `remove_worktree`, after its own eligibility checks ([§4.2](#42-engine-serverenginets)).

1. **Already-missing directory.** If `lstat` of the recorded path fails with `ENOENT` and `realpath(repoPath)` is a directory, it checks that directory with `git -c core.fsmonitor=false rev-parse --show-toplevel` (6 s). A git that cannot be spawned gives 503. A failure, truncation, or a top level other than that directory (a non-Git directory, or a directory inside a checkout) gives 409. Otherwise it deletes nothing, runs only the prune of step 5 from the checkout and returns `{workspacePath: <recorded path>, removedDirectory: null, pruned, missing: true}`.
   - A missing repo path, or one that is not a directory, falls through to step 2, where `retainedWorktree` refuses it (409).
   - A path that exists, including a dangling symlink, and any other `lstat` error, such as `ENOTDIR`, also go through the checks of step 2.
2. Validates the path with `retainedWorktree` ([§4.4](#44-artifacts-serverartifactsts)): a separate, registered worktree of the connected repo, never the checkout. Its refusals (403, 409, 503) pass through as `ArtifactError`s.
3. Runs `git -c core.fsmonitor=false worktree remove --force <canonical path>` from the repo (120 s, 64 KiB output). A non-zero exit, timeout or interruption gives 409; a git that cannot be spawned gives 503.
4. `rmdir`s the parent directory only if it sits directly under `realpath(tmpdir())`, is named `startup-team-task-` plus six alphanumerics, and is empty. Anything else is kept.
5. Runs `git -c core.fsmonitor=false worktree prune` (30 s) from the checkout. A failure is reported as `pruned:false`, not as an error, because the worktree is already gone.
6. Returns `WorktreeRemoval {workspacePath, removedDirectory, pruned, missing}` (`missing:false` on this path), which the engine writes into the evidence detail.

---

## 5. Client

### 5.1 `src/main.ts`

- **No framework.**
  - State lives in module-level `let`s: `state`, `liveState`, `checkpoint`, `history`, `view`, `modal`, `busy`, `drafts`, the office variables, and so on.
  - `render()` rebuilds `app.innerHTML` from template-literal view functions. Every interpolated server or user string **must** go through `esc()`.
  - `render()` preserves the focused element id and its selection, `[data-scroll]` offsets, `<details data-remember>` open state, and form drafts (`data-draft` → `drafts`).
  - After each render, buttons without an id get positional ids `workspace-control-<n>`.
- **Events.** Handlers are delegated on `#app` (`input`, `change`, `click`, `submit`, `keydown`). Clicks are routed by `data-*` attributes in a fixed order (`data-focus-office-task`, `data-mission-task`, `data-history-id`, `data-workbench-tab`, …, `data-preview-remove`, `data-remove-worktree`, `data-remove-worktree-cancel`, `data-remove-worktree-confirm`, …, `data-view`, `data-department`, `data-mode`, `data-open-task`, `data-edit-agent`, `data-decision`/`data-option`, `data-task-action`, `data-copy-artifact`), then by a `data-action` switch. Forms are routed by `data-form`.
- **Views.** `type View = 'overview' | 'mission' | 'timeline' | 'office' | 'department' | 'team' | 'settings'`. Routing is in memory only: there is no URL or hash, so a reload returns to `overview`. `overview()` serves both overview and department.
- **Modals.** A native `<dialog>` with `showModal()`. `type Modal` kinds are `task` (the workbench), `agent`, `mission`, `conversation`, `add-agent` and `create-task`.
- **Workbench tabs.** `document`, `evidence`, `files` (labelled "Code & diff"), `checks` (every `command` evidence entry, bookkeeping included) and `preview`. The `document` tab renders `task.artifact` with `renderDocument`, a minimal Markdown renderer; its code-fence rule is `FENCE_LINE` from `src/lib/code-fences.ts`, which `boundArtifact` also uses to keep a clipped artifact's code blocks balanced. File inventories and contents are lazy-loaded and cached by `taskKey = id:updatedAt:workspacePath`; the caches are never evicted.
- **Worktree removal.** The `files` tab shows a **Remove worktree** control (`worktreeRemoval()`) only outside replay and only when `worktreeRemovalBlocker(state, task)` returns `null`; the server re-checks every condition and also refuses a task of another repository, which the UI cannot see.
  - The first click opens an inline confirmation that warns that unmerged changes, including untracked and ignored files, are lost. It also lists the other `done` tasks that record the worktree (`sharedWorktreeTasks`), whose records the removal clears too. Only its confirm button sends `remove_worktree`.
  - The open confirmation is the module-level `worktreeRemovalConfirm`, keyed by `taskKey`, so any update to the task closes it. Opening another task's workbench resets it.
  - The buttons have explicit ids (`remove-worktree-<taskId>`, `remove-worktree-confirm-<taskId>`, `remove-worktree-cancel-<taskId>`) so focus can move between them across renders.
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
  - `replaying()` is true while a checkpoint is selected **or loading**. While it is true, every form control and editing button is disabled; the post-render selector in `render()` lists the editing buttons (`[data-preview-remove]`, `[data-remove-worktree]`, `[data-remove-worktree-confirm]`, …). `selectCheckpoint` closes any open modal; while the checkpoint loads only the `conversation` modal can open, and once it has loaded the `task` and `conversation` modals can.
  - The Files tab shows only recorded `diff` evidence and no removal control.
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
- **`update()`.** It builds a JSON **signature** of the relevant fields, including each task's `!!workspacePath` and the `taskIds` of each open decision. If the signature is unchanged, it only re-renders. Any change triggers a full teardown and rebuild of `dynamicGroup`. A new visual that reads a field must add that field to the signature.
- **Dependency arcs.** The exported pure `dependencyArc(task, parent, state)` uses the mission view's `describeHandoff`. An arc is blocked when the parent is not a ready prerequisite (a `delivery` handoff needs a `review` or `done` parent with a `workspacePath`; otherwise the parent must be `done`) or when the task needs founder direction (its `requiresDirection` flag or an open decision that references it). A parent's own `requiresDirection` does not block. A blocked arc is drawn thicker and amber, and its tooltip gives `describeHandoff`'s reason. Failed and paused parents keep their own arc colours.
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

- `inferTaskStage(task, state)`: looks up the task's agent role and calls the shared `inferTaskStage` in `src/lib/rules.ts`, the same rule the server uses to assign `task.stage`. An explicit `stage` wins. Otherwise `audit` maps to `operations`. Engineering maps to `verify` for a `delivery` handoff, an `isQualityRole` agent, or a title that contains qa/quality/verify/verification/acceptance/checks/test(s) as a whole word, and to `build` otherwise. Other departments map statically.
- `describeHandoff(task, state)`: the same readiness rules as the engine's `dependenciesDone`. It also counts open decisions that reference the task. The office's `dependencyArc` is built on it.
- `decisionImpact(decision, state)`: a downstream walk that is safe on cycles and does not mutate its input.
- `renderMissionMap(state, selectedTaskId)`: returns an HTML string with one SVG lane per stage. Task nodes are `<foreignObject>` buttons carrying `data-mission-task`. Everything is escaped with the module's local `escape()`.

`main.ts` string-patches the exact substring `<div class="mission-map-scroll">` to add `tabindex`, `data-scroll` and an aria-label. If that markup changes, the patch fails silently.

---

## 6. Safety and trust boundaries

| Boundary | Mechanism | Where |
|---|---|---|
| Network exposure | The API listens on `127.0.0.1` only. A Host allow-list blocks DNS rebinding. POST needs a matching `Origin` (when present) and no `sec-fetch-site: cross-site`. `/api/actions` is the single mutation route. **There is no authentication**; a local POST without `Origin` (curl) is accepted. | `server/index.ts` |
| Dev server | Vite binds `127.0.0.1:5173` unless `STARTUP_DEV_HOST` opts into another address (`devServerHost()`), and then it logs a warning. Its proxy always rewrites `Host`, and rewrites `Origin` only for same-origin (Vite-served) requests, so those pass the API checks; cross-origin browser requests are still refused. Requests without an `Origin` also pass, so with `STARTUP_DEV_HOST` set, anyone who can reach the development server can control the workspace. | `vite.config.ts` |
| Request limits | JSON only, ≤ 256 KiB, no content encoding. `requestTimeout` 30 s, `headersTimeout` 10 s. | `server/index.ts` |
| App shell | `APP_CSP` header plus a meta CSP in `index.html` (`script-src 'self'`). Both apply. All markup is escaped. | `server/index.ts`, `index.html`, `esc()` |
| HTML preview | `PREVIEW_CSP` with `sandbox allow-scripts` and `connect-src 'none'`; iframe `sandbox="allow-scripts"` without `allow-same-origin`; `no-store`, `nosniff`, `no-referrer`. | `server/index.ts`, `src/main.ts` |
| Opt-in execution | `allowProviderRuns` defaults to false and is refused in demo. `create_task` never starts work. Start requires direction resolved and prerequisites accepted. `autoInspect` defaults to false. The inspector never runs project scripts. | `server/engine.ts`, `server/inspector.ts` |
| Provider isolation | A clean committed repo is required. Work happens in a detached worktree under `tmpdir()` with hooks disabled on add. Codex runs with `--sandbox workspace-write`; Claude with `--permission-mode acceptEdits`. No shell; the prompt goes on stdin. Process-group kill, timeouts and output caps. Children **inherit the full server environment**. | `server/providers.ts` |
| Credential hygiene | Provider status output is never returned. Snapshots record only `lstat` metadata of untracked files. `protectedPath` hides credential-like paths from the workbench. | `server/providers.ts`, `server/artifacts.ts` |
| File inspection | Relative-path validation, a protected-path filter, realpath containment, a worktree registration check, `O_NOFOLLOW`, `nlink === 1`, size limits, binary/UTF-8 rejection, and an fd re-check on Linux. | `server/artifacts.ts` |
| Worktree removal | Only the founder's explicit `remove_worktree` deletes a retained worktree; nothing removes retained worktrees automatically. The UI asks for confirmation with an unmerged-changes warning that names the `done` tasks whose records are also cleared. Refused in demo, while a job runs, for a task of another repository, while another task that is neither `done` nor `dismissed` references the worktree or one waits to inherit it, and for a task that could then never be retried from its `done` prerequisite's worktree. The path must pass the same `retainedWorktree` checks as file inspection, so the checkout and foreign or forged directories are never removed. A recorded directory that is already missing (`ENOENT`) deletes nothing; it only prunes the connected checkout's registrations. Git does the removal (`worktree remove --force`, then `prune`); the action's only other deletion is an `rmdir` of the empty `startup-team-task-*` parent directly under the canonical `tmpdir()`. The only automatic deletion is `runProviderTask` cleaning up after its own failed `git worktree add`: one `worktree remove --force` of that run's exact fresh path (a real directory, never a symlink), then an `rmdir` of its empty mkdtemp directory. That run never recorded the worktree, and the cleanup never prunes. The pilot refuses removal (403). | `server/worktrees.ts`, `server/engine.ts`, `src/lib/worktrees.ts`, `server/providers.ts` |
| Static files | Lexical and realpath containment against `dist/`. | `server/index.ts` |
| Evidence vs claims | `Evidence.source` separates `sample`, `observed` and `agent`. An agent's final report is `agent`. Codex `command_execution` events are the only per-command evidence. Every run also records process and worktree bookkeeping as `kind:'command'`, and the engine adds a `<provider> job result` entry with `source:'agent'`. The workbench Checks tab shows all `command` entries, so a command entry is not on its own a check that ran. Success requires a clean exit with no truncation, timeout or error. Nothing is accepted automatically (`review → done` only through `accept`). Every checkpoint states that it is "not a Git snapshot, a rollback, or proof that tests passed." | `server/providers.ts`, `server/engine.ts` |
| State at rest | Directory mode `0o700`, file mode `0o600`, atomic rename with fsync. | `server/store.ts` |

---

## 7. Configuration and scripts

| Variable | Default | Used by |
|---|---|---|
| `STARTUP_DEV_HOST` | `127.0.0.1` | Development server listen address (`vite.config.ts`). Any other value exposes the workspace to whoever can reach it; a warning is logged |
| `STARTUP_PORT` | `4174` | API listen port (`server/index.ts`, validated as 1–65535) and the Vite proxy target (`vite.config.ts`) |
| `STARTUP_STATE_DIR` | `.startup-workspace`, relative to the **cwd** | `WorkspaceStore` directory. Playwright sets it to `tmpdir()/founder-workspace-playwright-<pid>`. |
| `CHROMIUM_PATH` | `/usr/bin/chromium` | Playwright browser executable |
| `CODEX_HOME` | `~/.codex` | Pilot readiness "Writable Codex storage" check |
| `TMPDIR` | OS default | Location of provider worktrees (`os.tmpdir()`) |

Ports: the API runs on `127.0.0.1:4174`. Vite runs on `127.0.0.1:5173` (or `STARTUP_DEV_HOST`) with `strictPort`. The pilot viewer runs on `127.0.0.1` at a random port.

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
| `tests/engine.test.ts`, `tests/engine-pause.test.ts`, `tests/engine-jobs.test.ts` | Demo rules, decisions/release, mission pauses, demo/live separation, finding dedup, template validation, opt-in and serialized provider jobs, queue races, aborts, direction re-runs, the QA handoff, restart recovery, history retention/clipping/shutdown, `create_task`, `set_task_preview`, scheduler save failures, worktree-handoff choices, shared input limits. `engine-pause`: founder pauses, resume re-evaluation, repo-switch `pausedFrom`, legacy restores. `engine-jobs`: `runJob` save failures, the inspection/`close()` race, skipping tasks without an agent, restart checkpoints | `fixture(t, {tasks, run, remove, findings, now})` in `tests/helpers/engine-fixture.ts`: temp dir with a non-git `repo/` and a `state/` store; `workspace.json` pre-written with `activeMode:'live'`; fake `EngineAdapters` that record calls (`calls` for runs, `removals` for worktree removals; the default fake run returns a `<tmp>/retained` path that does not exist, and the default fake removal reports success with `pruned:true`); `{scheduler:false}`, calling `engine.tick()` manually. Helpers `task()` and `waitFor()` |
| `tests/engine-scoping.test.ts` | S1: scans outside the lock (slow `inspect_repo` and `connect_repo` scans do not block other actions), re-validation under the lock (an inspection overtaken by a switch, a switch back or a reconnect; the job re-check; connects applied in request order), scheduled-scan overlap and discard. S2: direction findings, also after a mission pause and from older saves, return to `proposed` and need Start. S3: founder-task repo scoping and the no-repo and legacy cases | The engine fixture; tests replace methods on the returned `adapters` object (the engine holds the same object) and hold scans open with a promise `gate()` |
| `tests/engine-worktrees.test.ts` | `remove_worktree` validation; cleared paths, observed evidence and checkpoint; a worktree shared by an engineering task and its QA handoff, removed once both are `done`, clearing both records; a directory deleted outside the app, cleared with its done sharers by pruning its registration; refusals in demo, for queued or running tasks, during a job, for a task of another repository (before any Git work), for shared worktrees (including a symlinked alias), an unfinished delivery handoff, an open handoff decision, and a failed task that continues from a done prerequisite's worktree (which is then retried there); a failed save after removal keeps the change; a refused or failed removal leaves records and history unchanged | The engine fixture with `remove`; the missing-directory test passes the real `removeTaskWorktree` and makes the fixture's `repo/` a real Git repo |
| `tests/engine-growth.test.ts` | Artifact clipping and marker counts across job results and job errors, surrogate-safe clipping, clips inside a fenced code block (the reopened fence, counts that exclude it, repeated clips, and a reopen that leaves a clipped artifact unchanged), a per-cut property test of `fenceToReopen` against the `FENCE_LINE` rendering rule, the 500-message cap for founder, mission and shared-direction messages, and bounding of an oversized saved workspace when it opens | The engine fixture, plus a close, edit and reopen of the saved workspace |
| `tests/http.test.ts` | Origin rejection; 400/413/415/405; the SSE stream; static symlink and `%2e%2e` escapes; the template omits `repoPath` | Real engine with no-op adapters; fake `dist/`; `maxBodyBytes: 2048`; port 0 |
| `tests/artifacts.test.ts` | Inventory, protected paths, traversal, foreign repo or worktree, symlinks and hard links, size/binary/UTF-8 limits, runner failures (409/503), a registration listing over 256 KiB, preview CSP and checkpoint previews | Real git repo plus `git worktree add --detach`; preview routes use a duck-typed fake engine |
| `tests/worktrees.test.ts` | `removeTaskWorktree` removes the worktree, its empty `startup-team-task-*` directory and its registration and nothing else, keeps any other parent, and refuses the checkout, foreign or forged directories, a dangling symlink and an `ENOTDIR` path; a missing worktree directory only prunes its registration, and is told apart from a missing, non-Git, file or nested repo path (409, nothing pruned) and an unspawnable git (503); `worktreeRemovalBlocker` eligibility as the UI sees it, including done sharers, a done sharer's unfinished delivery handoff and the done-prerequisite rule | Real git repo with worktrees created the way `runProviderTask` creates them; a recording runner that forwards to the real `runCommand` |
| `tests/adapters.test.ts` | Sanitized provider status, the inspector, dirty/unborn repo refusal, exact CLI argv, command evidence, direction parsing, prompt decisions, timeout/truncation errors, upstream validation, worktree comparison, one canonical worktree path under a symlinked `tmpdir()`, `runCommand` abort and cap, failed worktree add, cleanup after a failed, interrupted or thrown add (only the run's own empty directory and a worktree Git registered at its exact path; a locked worktree, a symlink and other files are kept and reported), deleted repo/worktrees, missing `TMPDIR` and missing-CLI classification | Real git repos from `repository(commit)`; `providerRunner()` stubs `claude`/`codex` (including `--version`, `login` and `auth`, because `runProviderTask` re-runs the provider check) and forwards `git` to the real `runCommand`; `input()` builds the task input; `cleanup()` removes the worktrees; `withTemporaryDirectory()` points `TMPDIR` at a fresh directory so a test sees everything a run leaves there. No model CLI ever runs |
| `tests/local-pilot.test.ts` | Argument parsing, readiness-only default, the two-job mission, refusals, outcomes, the read-only viewer | Temp repo whose `.gitignore` contains `.startup-os/`; a strict runner that forwards `git` to the real `runCommand`, answers `codex --version` and `codex login status`, and throws on any other native command |
| `tests/mission-map.test.ts` | `inferTaskStage`, `describeHandoff`, `decisionImpact`, `renderMissionMap` escaping and edges, and the office's `dependencyArc` agreeing with `describeHandoff` (missing worktree, open decision, resolved decision) | Pure, over `createState('live')` and one `createState('demo')` render. It imports `src/office-scene.ts`, which loads three in Node |
| `tests/rules.test.ts` | The server (`server/seed.ts`) and mission-view `inferTaskStage` give the same stage over a table of roles and titles; the automatic QA handoff goes to exactly the engineering roles whose work infers `verify` | Pure over `createState('live')` for the stage table; the engine fixture (with `update_agent` setting the QA agent's role) for the handoff |
| `tests/workspace.spec.ts` | UI flows: decisions, mission, repo connect/dismiss, mobile overflow, 3D office and its WebGL fallback, mission inspector, preview sandbox, the preview kept live (and focus kept in the workbench) across unrelated updates, timeline replay, form limits, provider labels, and worktree removal (confirmation, including the done sharer it lists, refusal, success, hidden in replay). The template round-trip goes through the API only; the UI export/import path and `office-ui-fallback` are untested | `npm run dev` with an isolated `STARTUP_STATE_DIR`; the API is called directly at a hard-coded `http://127.0.0.1:4174`; `beforeEach` runs `reset_demo` and pauses. Only a provider run records a worktree, so the worktree-removal test serves a live state with one by intercepting the API with `page.route` (state, events, files, history and actions) |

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
   - If the action makes a change outside the workspace that cannot be undone, set `irreversible` right after it, as `remove_worktree` does, so a failed save keeps the record instead of rolling it back.
   - If it needs a slow scan, follow `connect_repo` and `inspect_repo`: scan in `scan()` before the lock and re-validate under it. Any other `await` in the case holds the global lock.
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
   - `src/office-scene.ts`: the agent status-light selection and the arc colour logic in `update()` (arc readiness comes from `dependencyArc`, which follows `describeHandoff`).
   - `dependenciesDone` (`server/engine.ts`) and its mirror `describeHandoff` (`src/mission-map.ts`), which also drives `dependencyArc`, if the status should satisfy prerequisites.
   - `worktreeRemovalBlocker` (`src/lib/worktrees.ts`): which statuses block removal (`queued`, `running`), which referencing tasks and delivery handoffs stop relying on a worktree (`done` or `dismissed`), which tasks count as able to start again for the done-prerequisite check (all but `review`, `done` and `dismissed`), and the `done` filter of the confirmation's sharer list in `worktreeRemoval()` (`src/main.ts`).
   - The CSS `.status-<status>` / `.mission-status-<status>` classes. Only some statuses have them today, so this usually means adding new ones.
5. `WorkspaceStore.load` does not validate per-task fields, so older files keep loading.

**Add a department.**

1. Extend `DepartmentId`, then update:
   - `departments` in `server/seed.ts`, which drives server validation;
   - at least one seed agent in `seedAgents()` (`server/seed.ts`). Without an enabled teammate, `create_task` for the department is refused (409), its inspector findings get `agentId: null`, and `pump()` never runs them;
   - the hard-coded "seven departments" copy in the demo activity (`createState`);
   - the department-to-stage map in the shared `inferTaskStage` (`src/lib/rules.ts`);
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

**Add an engine adapter** (a new side effect the engine triggers, like `removeWorktree`).

1. Add the method to `EngineAdapters` in `server/engine.ts`, with inline structural types; the engine does not import the implementing module's types.
2. Implement it in a server module that takes an injectable `CommandRunner` if it spawns anything.
3. Update every `EngineAdapters` implementation. `tsc` flags each one that misses the method:
   - `main()` in `server/index.ts`;
   - `adaptersFor` and `boundedAdapters` in `scripts/local-pilot.ts` (decide whether the pilot allows it; it refuses removal with 403);
   - `fixture()` in `tests/helpers/engine-fixture.ts` (record the calls and accept an override, like `remove`/`removals`);
   - the fixtures in `tests/http.test.ts` and `tests/local-pilot.test.ts`.
4. Call it only from a `dispatch` case or `runJob`, and decide whether it runs inside the lock or before it ([§4.2](#42-engine-serverenginets)).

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
- `connect_repo` and `inspect_repo` scan outside the lock, so anything a scan depends on must be re-validated under the lock (the repo path, the applied connect number, the job slot). `connect_repo` is refused (409) whenever a job holds the slot, before or after its scan, and that includes a finished job that is still saving its result.
- `remove_worktree` does all its filesystem and Git work inside the global lock: the engine's per-task `realpath` loop, the `retainedWorktree` checks (or the missing-directory `rev-parse`) and the Git commands (up to 120 s for the removal and 30 s for the prune). A slow removal blocks every action and the application of provider results.
- After Git removes a worktree, a failed save does not roll back: the cleared record stays in memory and is reported in the live `runtime.error` until a later save succeeds. If none does, `workspace.json` still records the removed path.
- Turning off `allowProviderRuns`, or pausing, does not dequeue `queued` tasks. Turning runs back on starts them immediately.
- Founder tasks created with no repo connected, and founder tasks saved by older versions, are not registered in `findingTaskIds`. They still match any repo and are not paused by a repo switch.
- `task.artifact` is capped at 1 000 000 characters and `messages` at 500 entries, oldest dropped first; `activity` is capped at 250. Evidence lists, decisions and the task list are not capped. Every dispatch deep-clones all data, history included, and every persist rewrites the whole pretty-printed file with fsync.
- After `close()`, a provider job's result phase can still persist. `close()` waits at most 5 s for it.
- `dependenciesDone` (engine) and `describeHandoff` (mission view, and through `dependencyArc` the office) implement the same prerequisite rule separately. Change them together.

**Providers, worktrees, files**

- When provider auth is `null` (unknown), every run is blocked.
- A failed or interrupted `git worktree add` records no `workspacePath`. `runProviderTask` removes the worktree Git registered at its exact path and its empty mkdtemp directory, but a locked or unregistered partial worktree (as a git killed mid-add can leave), a symlink or other content is kept in `tmpdir()` with "Failed worktree add left files" evidence. `remove_worktree` cannot reach it, so it must be removed by hand after checking `git worktree list`.
- Retained worktrees still accumulate in `tmpdir()` and in `git worktree list` until the founder removes each one from the workbench; nothing removes them automatically. The registration check reads up to 16 MiB of listing (tens of thousands of entries) within 30 s.
- A `cli` follow-up with a second prerequisite in a different retained worktree does not block removal of the first one; its handoff decision then offers only the remaining worktree (and `handoff:hold`), so that prerequisite's changes are not carried forward.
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
- The workbench's removal control runs `worktreeRemovalBlocker`, and its confirmation `sharedWorktreeTasks`, with plain string comparison, while the server compares canonically. They agree only because providers record canonical paths and `open()` canonicalizes saved ones.
- `boundArtifact` reopens a code block that a clip cuts through, but it does not rebalance an artifact that an older version already clipped. Its old marker has no reopened fence, so `renderDocument` can still swap code and prose styling in that retained text until it is clipped again, and even a re-clip computes the fence from the text after the old marker only.
- `FENCE_LINE` toggles on every line that starts with `` ``` `` (after optional whitespace) and does not match backtick counts or info strings. Change it only in `src/lib/code-fences.ts`, since the server's clipping and the document view share it.
- History is newest first, and the replay scrubber depends on that order.
- `src/lib/types.ts` is the wire contract and the persisted format at the same time.

---

## 11. Where to look first

| Question | Start at |
|---|---|
| Why did a task change status? | `dispatch` / `release` / `runJob` in `server/engine.ts`, then the checkpoint `kind` in the Timeline |
| Why didn't a queued task run? | `pump()` gates: live mode, `allowProviderRuns`, repo, `paused`, `requiresDirection`, `dependenciesDone`, `taskMatchesRepo` (a founder task created while a repo was connected belongs to that repo), enabled agent (a task without one is skipped) |
| Why did a provider run fail before launching? | Early returns in `runProviderTask` (auth, commit, clean repo, upstream identity) |
| Why is a file missing from the workbench? | `protectedPath`, `--exclude-standard`, the `MAX_FILES` cap, the worktree registration check (`retainedWorktree`) in `server/artifacts.ts` |
| Why can't a worktree be removed? | `worktreeRemovalBlocker` and `sharedWorktreeTasks` in `src/lib/worktrees.ts` (the message names the blocking tasks or the done prerequisite), then the `remove_worktree` case in `server/engine.ts` (job slot, repo, `taskMatchesRepo`), `retainedWorktree` and `removeTaskWorktree` (including its missing-directory branch) |
| Why is a `startup-team-task-*` directory left in `tmpdir()`? | A retained worktree (removed only from the workbench), or what a failed add kept: `discardFailedAdd` in `server/providers.ts` and the run's "Failed worktree add left files" evidence |
| Why does a clipped document show code as prose? | `boundArtifact` in `server/engine.ts` (an older marker has no reopened fence), `fenceToReopen` and `FENCE_LINE` in `src/lib/code-fences.ts`, `renderDocument` in `src/main.ts` |
| Why was an inspection refused or discarded? | `scan()` and the `connect_repo`/`inspect_repo` re-checks in `dispatch`, then the `inspecting` flag and error handler in `tick()` |
| Why didn't the UI update? | The SSE handlers at the bottom of `src/main.ts`, replay mode, `swapAroundPreview()`, the office `update()` signature |

---

## 12. Related docs

- [README.md](../README.md): what the product does, how to run it, and the development checks.
- [WORKSPACE_VIEWS.md](WORKSPACE_VIEWS.md): user-facing meaning of the mission map, handoffs, workbench, preview, office and timeline.
- [LOCAL_PILOT.md](LOCAL_PILOT.md): operator guide for `npm run pilot`.
- [FOUNDER_WORKFLOW.md](FOUNDER_WORKFLOW.md) and [AI_STARTUP_VISION.md](AI_STARTUP_VISION.md): hypothetical scenarios and vision. They are **not** specifications of current behaviour.
- [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md): Three.js and OrbitControls license.
