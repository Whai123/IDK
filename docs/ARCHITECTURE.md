# Architecture and codebase guide

Startup Workspace is a local, single-founder web app that models an AI "startup team" of departments, agents, tasks and founder decisions. A Node HTTP server (`server/`) owns all state. The core is one in-process state machine, `WorkspaceEngine`, which persists to a single JSON file. The server can inspect a connected Git repository without running its code, and when the founder opts in it runs the native `claude` or `codex` CLIs one job at a time inside retained, detached Git worktrees. The browser UI (`src/`) is a framework-free TypeScript module that renders HTML strings and stays in sync through Server-Sent Events. The only way it changes anything is `POST /api/actions`. The app has two modes in one state file: `demo`, a sample replay that never calls a provider, and `live`, which is a real repository.

For user-facing behaviour, see the [README](../README.md), [WORKSPACE_VIEWS.md](WORKSPACE_VIEWS.md) and [LOCAL_PILOT.md](LOCAL_PILOT.md). This guide covers how the code works.

---

## 1. Repository layout

| Path | Responsibility |
|---|---|
| `server/index.ts` | HTTP server (`createWorkspaceServer`): host/origin checks, routes, SSE, static `dist/` serving. `main()` wires the engine to the real adapters and listens on `127.0.0.1`. |
| `server/engine.ts` | `WorkspaceEngine` state machine, action validation (`validateAction`, `validateTemplate`), repository scans before the lock (`scan`), scheduler (`tick`), provider job queue (`pump`/`runJob`), live-record bounds (`boundArtifact`, `boundState`), checkpoint recording. `ActionError` (HTTP status carrier). |
| `server/store.ts` | `PersistedWorkspace` shape, atomic `WorkspaceStore.load/save`, cleanup of interrupted saves (`removeInterruptedSaves`), `freshWorkspace`, checkpoint creation, clipping and retention (`createCheckpoint`, `appendCheckpoint`). |
| `server/seed.ts` | The 7 `departments`, the 10 `seedAgents`, `createState(mode)` (the demo company "Northstar Studio" and an empty live company), and a re-export of the shared `inferTaskStage` from `src/lib/rules.ts` (the engine imports it from here). |
| `server/providers.ts` | `runCommand` (spawn with no shell, a PATH without relative entries, bounded output, cancellable, process-group cleanup on every exit, optionally started only in its exact `cwd` (`exactCwd`)) and `settleProviderKills`, `checkProviders`, `runProviderTask` (worktree, cleanup after a failed add (`discardFailedAdd`), registered-gitdir, recorded-registration and `.git` pointer checks, prompt, CLI run, evidence capture). Also the helpers other modules reuse: `registeredGitDir`, `canonicalWorktreePath`, `explicitWorktree`, `gitPath` and `completeOrCapped`. On Windows, importing it sets `NoDefaultCurrentDirectoryInExePath` in the process environment (`disableCwdExecutableSearch`). |
| `server/artifacts.ts` | Read-only inventory and reads of changed files in a task's retained worktree (`listTaskFiles`, `readTaskFile`), and `retainedWorktree`, the worktree identity check (a recorded path with no symlink at the worktree or its mkdtemp directory, a unique and recorded registration) that removal reuses. `ArtifactError`. |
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
| `src/lib/code-fences.ts` | `FENCE_LINE`, the code-fence rule of `renderDocument`, and `fenceToReopen(text, start)`, the fence line `boundArtifact` (and `createCheckpoint`, for checkpoint excerpts) puts after its marker when a clip leaves a code block open. Shared so the server's clipping and the document view cannot disagree. |
| `src/styles.css` | Single dark theme; office and mission-map styles. |
| `index.html` | `#app` mount point, meta CSP, `/src/main.ts` entry. |
| `scripts/dev.mjs` | `npm run dev`: spawns the API (`node --import tsx server/index.ts`: tsx as a loader, not the tsx CLI, and no watch) and Vite together, and stops both when either exits. |
| `scripts/local-pilot.ts` | `npm run pilot`: readiness checks, and with `--run` one bounded Codex Engineering → QA mission plus a read-only viewer (see [§4.8](#48-local-pilot-scriptslocal-pilotts)). |
| `tests/*.test.ts` | Node test runner suites (engine and `engine-*`, http, artifacts, adapters, worktrees, local-pilot, mission-map, rules, server-signals, dev-config). Shared fixtures live in `tests/helpers/`. |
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
   2. An **unlocked** `runProviderTask` call (worktree plus CLI). Once the run has adopted a worktree, and before the CLI starts, it awaits the engine's `onWorkspace` callback. That callback takes the lock, records the worktree and the gitdir Git registered for it on the task and the worktree in `jobWorkspaces`, persists `provider_worktree` and emits, so an unclean stop while the CLI runs cannot lose the worktree.
   3. A locked result apply that clears the `jobWorkspaces` entry and moves the task to `review`, `waiting` or `failed`. It may also create a QA task, then calls `release()`, persists `provider_*` and emits.
6. The UI re-renders on each SSE `state` event.

---

## 3. Data model

All shared wire types live in `src/lib/types.ts`. Changing one changes the wire contract and the persisted file format. Module-local types live with their module (`PersistedWorkspace` in `server/store.ts`, `EngineAdapters` in `server/engine.ts`, `WorktreeRemoval` in `server/worktrees.ts`, `OfficeSelection` in `src/office-scene.ts`).

| Type | Key fields / notes |
|---|---|
| `WorkspaceState` | `schemaVersion: 1`, `mode: 'demo'\|'live'`, `company {name, mission, missionRevision, repoPath}`, `departments[]`, `agents[]`, `tasks[]`, `decisions[]`, `messages[]` (at most 500), `activity[]` (at most 250), `providers[]`, `config: RuntimeConfig`, `runtime {status, lastCycleAt, nextCycleAt, activeTaskId, error}` |
| `Task` | `status: TaskStatus`, `departmentId`, `agentId\|null`, `dependsOn: string[]`, `handoff?: 'delivery'\|'acceptance'`, `stage?`, `requiresDirection`, `evidence[]`, `artifact` (accumulated output text; only the most recent 1 000 000 characters are kept, behind a clip marker), `workspacePath?` (retained worktree, as a canonical path: set when a provider run adopts a worktree, before its CLI starts (`onWorkspace`), and from provider results; restored to its earlier value if the run then reports no worktree; set by `open()` recovery from `jobWorkspaces`; cleared by `remove_worktree` and when a re-run finds its own worktree missing. `open()` and `remove_worktree` canonicalize other spellings with `canonicalWorktreePath`, which resolves only the directory holding the mkdtemp directory), `workspaceGitDir?` (the gitdir Git registered for `workspacePath`, `<common>/worktrees/<id>`: recorded with the path by `onWorkspace` and from provider results (`workspaceGitDir`), and restored or cleared with it: the adoption restore, a re-run that finds its own worktree missing, and `remove_worktree`, including `done` or `dismissed` sharers. A path recorded without a confirmed registration clears it. `open()` recovery keeps it only when the task's `workspacePath` already was the recovered worktree. Absent on older saves. When present, inherited runs (`upstreamGitDir`), task files and removal require `registeredGitDir` to return exactly it), `handoffWorkspacePath?` (founder's worktree-handoff choice), `pausedByFounder?` (set by the `pause` action, cleared by `resume` and `dismiss`; decision release does not restore such a task), `preview? {html, source, updatedAt}`, `source: 'sample'\|'repo'\|'founder'`, `runType: 'sample'\|'audit'\|'cli'`, `missionRevision` |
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
  jobWorkspaces?: Record<string, string>;  // live task id -> worktree its provider job adopted before the CLI started; cleared by the job's result or error, and by open()
  history?: Record<'demo'|'live', { checkpoints: HistoryCheckpoint[]; droppedCount: number }>; // newest first
}
```

`findingTaskIds`, `dismissedFindingKeys`, `pausedFrom`, `unstartedTaskIds` and `jobWorkspaces` are **global, not per mode**.

- `findingTaskIds` and `dismissedFindingKeys` are never pruned.
- A `pausedFrom` entry is deleted only when its task is restored (`resume` or `resolve_decision`), so entries for dismissed or reset tasks remain.
- `unstartedTaskIds` loses an id on `start`, and `reset_demo` prunes the old demo task ids from it.
- `WorkspaceEngine.open()` backfills `unstartedTaskIds` for workspaces saved by older versions. It adds live tasks that are registered under a finding key (not `qa:`, `founder:` or `workspace-audit`), have `source:'repo'` and `runType:'cli'`, are `proposed` or `waiting` (or `paused` from one of those), and have no evidence with `source:'agent'`. It also takes a `paused` finding that meets the other conditions and whose saved `pausedFrom` is `paused` or missing, which the original version left after a repo switch away and back, or after a later restore of that value. For these it also rewrites `pausedFrom` to `proposed`, so `resume` or a decision release returns them to `proposed` instead of `queued`. A legacy finding that the old `release()` already moved to `queued` cannot be told apart from an explicit Start, so it stays queued.
- `jobWorkspaces` holds the running job's entry from the moment its worktree is adopted until its result or error phase deletes it. An entry left in the file belongs to a job the server stopped before its result was saved; `open()` recovers and deletes it ([§4.2](#42-engine-serverenginets)). The task's `workspaceGitDir` is saved in the same `provider_worktree` save, so it survives an unclean stop too.
- `Task.workspaceGitDir` is an optional field of the saved tasks, not a new top-level `PersistedWorkspace` field. Older `workspace.json` files load unchanged (`load()` does not validate task fields), and their tasks keep the checks that do not need a recorded registration.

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
    done --> review: a later job changed (or could not prove unchanged) the worktree it records, or open() recovered an interrupted job in it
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
- `paused` restores the status saved in `pausedFrom` (`pausedStatus()`), which is usually `proposed`, `queued` or `waiting`; `queued` is the default. Workspaces saved by older versions can hold `paused` there, or no entry. Both restores treat `paused` as missing, meaning `queued`. The exception is an unstarted repository finding: `open()` has already rewritten its entry to `proposed` (see the backfill in [Persisted file](#persisted-file-serverstorets)).
- **Founder pauses.** The `pause` action sets `pausedByFounder`. `resolve_decision` still clears such a task's direction gate and updates its `missionRevision`, but leaves it `paused` until the founder resumes it. Engine pauses (mission change, repo switch, forced pauses) and older saved tasks have no marker and are restored as before.
- `resume` restores `pausedFrom` (keeping `proposed` even if a prerequisite was reopened meanwhile) and then calls `release()`, so a task whose blockers cleared while it was paused moves on to `queued` (or `proposed` if never started).
- **"Terminal" statuses** are `done`, `dismissed`, `review` and `failed` (the `terminal` set in `engine.ts`). Mission changes, repo switches and decision resolution skip tasks in these statuses. `src/mission-map.ts` has its own copy, `terminalStatuses`.
- **Recovery of a non-running task.** `open()` also pauses a `queued`, `waiting` or `proposed` task that a leftover `jobWorkspaces` entry names (one resumed, or released by a direction answer, while its aborted job tore down), with `pausedFrom` set to that status. A terminal task named there keeps its status ([§4.2](#42-engine-serverenginets)).
- **Forced pauses of `running`** happen in five places: server start recovery in `open()`, `set_mode demo` and `reset_demo` while a job runs, `set_config` with `paused` or with `allowProviderRuns:false`, `close()`, and `runJob`'s result and error phases when the job was invalidated while its task still shows `running`.

`runtime.status` is derived by `refresh()` in priority order: `paused`, `working`, `interrupted`, `scheduled` (live with `autoInspect` and a repo), then `waiting`. `refresh()` never sets `interrupted` itself; it only keeps it when the status is already `interrupted` (set by `open()` recovery or `close()`) and `runtime.error` is non-null. `resume`, `inspect` and the next job start clear `runtime.error`. A failed job sets `runtime.error` but leaves the status `scheduled` or `waiting`.

---

## 4. Server modules

### 4.1 Store and checkpoints: `server/store.ts`

- **Location.** `WorkspaceStore` takes any directory; the file is `<dir>/workspace.json`. The server's `main()` (`server/index.ts`) passes `resolve(process.env.STARTUP_STATE_DIR ?? '.startup-workspace')`, which is resolved against the **process cwd**. The pilot ignores `STARTUP_STATE_DIR` and uses its own `.startup-os/local-pilot/run-*` directory.
- **`save()`.** It creates the directory with `mkdir` mode `0o700`, writes `.workspace-<uuid>.tmp` with flag `wx` and mode `0o600` as pretty JSON, calls `fsync`, renames over `workspace.json`, then fsyncs the directory. On error it unlinks the temp file.
- **Interrupted saves.** A save killed between writing and renaming (a killed process, power loss) leaves its temp file. `removeInterruptedSaves()`, which `WorkspaceEngine.open()` calls before `load()` and its first save, unlinks the regular files in the state directory named exactly `/^\.workspace-[0-9a-f-]{36}\.tmp$/`. It reads `Dirent` types, so symlinks and directories are kept, and it ignores errors. `load()` itself does not clean up, because tests and other callers use it for read-only loads that could race a live save; only the server that owns the directory calls it.
- **`load()`.** `ENOENT` returns `freshWorkspace()`, which starts in **`demo`** mode. Malformed JSON or a non-object throws a plain error; shape, history, `unstartedTaskIds` and `jobWorkspaces` problems throw "…The original state has been left intact." (`jobWorkspaces` must be a plain object of strings, else "Invalid saved provider job state. …"). In every case the server **refuses to start**: there is no auto-repair and no backup.
  - Only top-level shape and history are validated. Individual tasks are not.
  - `schemaVersion !== 1` is rejected. No migration framework exists; upgrades are soft (optional fields read with `?.`/`??=`, and `task.stage ??= inferTaskStage(...)` in `WorkspaceEngine.open`).
- **Checkpoints.** `createCheckpoint` clips snapshots more tightly than the live state, which the engine bounds separately (artifacts and messages only; see [Bounded live record](#42-engine-serverenginets) in §4.2).
  - Tier 1: artifact to its most recent 8192 characters, last 32 evidence items, evidence detail to 2048, previews over 16384 characters dropped, 80 messages, 80 activity items, message text and activity detail to 4000.
  - Tier 2 runs if the checkpoint is still over 1 MiB: task descriptions to 512, artifacts to their most recent 1024, the last 4 evidence items at 512 each, all previews dropped, decision context and answers to 1024, 20 messages and 20 activity items.
  - Artifact excerpts keep the end, as `boundArtifact` does, because jobs append their output and final report (`recentOutput`). The excerpt starts with a `[Historical excerpt clipped: earlier output omitted; the most recent output follows.]` marker and never starts inside a surrogate pair. When the cut falls inside a code block, the marker adds " The clip fell inside a code block, which is reopened below." and is followed by `fenceToReopen`'s fence line. Tier 2's re-clip keeps a single marker. Every other clip keeps the first characters, followed by `[Historical excerpt clipped; current workspace may contain more.]`.
  - Tier 3 then drops tasks and then decisions, unchanged ones first, until the checkpoint fits, always keeping at least one of each.
  - Every clip is listed in `limitations`.
- **Retention.** `appendCheckpoint` `unshift`s, so entries are **newest first**. It pops the oldest past `HISTORY_RETAINED_LIMIT = 80` per mode or `HISTORY_BYTE_LIMIT = 8 MiB` per mode, incrementing `droppedCount`.
- **Locking.** No cross-process lock exists. Two servers that share a state dir silently overwrite each other.

### 4.2 Engine: `server/engine.ts`

**Construction and lifecycle.** `WorkspaceEngine.open(store, adapters, {now?, scheduler?})` runs these steps in order:

1. Removes the temp files of interrupted saves (`store.removeInterruptedSaves()`, [§4.1](#41-store-and-checkpoints-serverstorets)), then loads the file.
2. Backfills `stage` on tasks that lack it.
3. Records a `baseline` checkpoint for any mode that has no history, then bounds each mode's artifacts and messages (`boundState`, see [Bounded live record](#42-engine-serverenginets) below).
4. Canonicalizes the live tasks' `workspacePath` and `handoffWorkspacePath` with `canonicalWorktreePath`, so one worktree has one spelling and the UI's string comparison in `worktreeRemovalBlocker` agrees with the server's canonical one. Only the directory holding the mkdtemp directory is realpath'd (the symlinked `tmpdir()` case, `/var` on macOS), and a holder that cannot be resolved keeps the path as recorded. The `startup-team-task-XXXXXX` and `workspace` components are never followed, so a symlink an agent planted at either cannot rebind the task to another worktree.
5. Recovers interrupted work:
   - Live `running` tasks become `paused` with `pausedFrom: 'queued'`.
   - Every `jobWorkspaces` entry whose live task still exists is recovered. Its task is running, or paused by `close()`; or a pause or dismiss aborted the job and the server stopped while the job tore down, after the task was paused, dismissed, or resumed (or released by a direction answer). The worktree, canonicalized the same way, becomes the task's `workspacePath`, so resume continues there and `remove_worktree` can reach it; the task keeps its `workspaceGitDir` only when its `workspacePath` already was that worktree. The task gets observed `kind:'command'` evidence "Interrupted provider job", which names the worktree, says its changes were not reviewed and that no exit code, diff or report was captured, and warns that after an unclean stop the native CLI may still be running there.
     - A recovered task that is `queued`, `waiting` or `proposed` is paused with `pausedFrom` set to that status, so the founder confirms after checking the worktree, as for a running task. Its evidence, like a paused task's, ends "…make sure it has stopped, then review the worktree before resuming. Resuming continues in this worktree."
     - A terminal task (`dismissed`, `done`, `review`, `failed`) keeps its status, and its evidence ends "…make sure it has stopped, then review the worktree." without the resume sentence.
     - Every other live `done` task whose `workspacePath` is that worktree goes back to `review` with `diff` evidence "Acceptance needs another review" and the activity "Prior acceptance invalidated". `jobWorkspaces` is then deleted.
   - When a task was running or an entry was recovered, the runtime becomes `interrupted`. Its error is "The server stopped during a provider job, before the job’s result was recorded. Its task is paused; check the worktree it records, if any, before resuming." only when a running task was recovered or a recovered task is now paused; otherwise it is "The server stopped during a provider job, before the job’s result was recorded. Check the worktree it records before using it."
   - `open()` kills no process. After an unclean stop an orphaned CLI can keep running unsupervised until it exits; the evidence asks the founder to make sure it has stopped.
6. Backfills `unstartedTaskIds` for repository findings saved by older versions (see [Persisted file](#persisted-file-serverstorets)).
7. Runs `adapters.checkProviders()`. This spawns the CLIs before the port is bound. Live statuses are copied into demo.
8. Persists `recovery` (when step 5 recovered a running task or a `jobWorkspaces` entry) or `workspace_opened`. The save always happens, but a plain restart records no checkpoint (see `checkpointView` below); recovery records one in live, and so does any other change the steps above make (such as a clipped artifact).
9. Starts a 1 s `setInterval(tick)` unless `scheduler: false`.

`close()` invalidates and aborts the job at once, pauses live `running` tasks and persists `shutdown`. It forces a `shutdown` checkpoint only when it interrupted a job; otherwise it records one only if closing changed `checkpointView` (normally it does not), so a plain restart adds no history entry on either side. It then waits up to 5 s for the job and awaits `settleProviderKills()` ([§4.3](#43-providers-serverprovidersts)), so provider group members that ignore SIGTERM do not outlive the server. The job wait, `settleProviderKills()` and the clearing of state listeners run in a `finally`: a failed shutdown save (for example, a full disk) still waits for the aborted job and settles its process groups, and `close()` rejects with the save error only afterwards. After a clean close whose job result is saved within the 5 s wait, `jobWorkspaces` is already empty and the next `open()` recovers nothing.

`EngineAdapters` is `{inspectRepository, checkProviders, runProviderTask, removeWorktree}`. These are injected so that tests and the pilot can substitute fakes. The run input carries `upstreamGitDir?` and `onWorkspace?: (workspacePath, gitDir?) => Promise<void>` (see `runJob` below), the removal input carries `workspaceGitDir?`, and the engine's `ProviderResult` has `workspaceGitDir?` and `comparisonIncomplete?`. `engine.ts` declares its own structural copies of the adapter types (`Finding`, `Inspection`, `ProviderResult`, and inline types for the run input and the removal input and result) rather than importing them from `inspector.ts`, `providers.ts` and `worktrees.ts`. A field added to `ProviderTaskResult`, `InspectionFinding` or `WorktreeRemoval` therefore compiles but is ignored by the engine, and the engine cannot pass `timeoutMs`.

**Concurrency.**

- `locked(op)` is a promise-chain mutex. It is **not reentrant**: never await `locked()` or `dispatch()` from inside a locked operation, or it deadlocks. The same holds for `runProviderTask`, whose `onWorkspace` callback takes the lock. `pump()` is safe inside the lock only because `runJob` enqueues its own lock and nobody awaits it.
- `dispatch(input)`:
  1. Validates outside the lock.
  2. For `connect_repo` and `inspect_repo` only, awaits `scan()` before the lock (see [Repository scans](#42-engine-serverenginets) below). Every other action joins the lock queue synchronously, so it stays ordered before a job reservation that a later `pump()` enqueues; the pilot's stop ordering depends on this ([§4.8](#48-local-pilot-scriptslocal-pilotts)).
  3. Inside the lock, rejects with 503 if the engine is closed.
  4. Deep-clones `this.data` as `before`.
  5. Applies the action.
  6. Calls `refresh()` on the active state and on live.
  7. Persists, with checkpoint `kind` equal to the action `type`. Titles come from the `titles` record.
  8. Aborts any job the action stopped (`abortRecorded()`, see below), calls `emit()` and `pump()`, then returns `{state, notice?}`.

  Any throw restores `before`. Actions that stop the running job (`pause`, `dismiss`, mission changes, `set_config` with `paused` or `allowProviderRuns:false`, `set_mode demo`, `reset_demo`) do not abort it right away. `abortTask()` only records the task id in a private `aborting` set, and `abortRecorded()` invalidates and aborts that job after `persist()`/`persistJob()` succeeds, still inside the lock and before `emit()`/`pump()`. If the save fails, the catch clears `aborting` with the rollback, so the job keeps running, as the restored state says. `close()` still invalidates and aborts at once. The rollback cannot undo a worktree Git has already removed: once `remove_worktree`'s adapter call returns, the case sets `irreversible` and the action is saved through `persistJob()` instead of `persist()`, so a failed save keeps the cleared record in memory instead of rolling it back.
- `persist()` records a checkpoint only for modes whose state actually changed, or for modes it is forced to record. It compares `checkpointView()` of each mode against `this.persisted`, which ignores `providers[].checkedAt` and `runtime.nextCycleAt`: a restart re-checks providers and re-arms the schedule, and neither alone is worth a checkpoint. Switching `activeMode` alone records nothing.
- **Persistence failures.** Only `dispatch` rolls back; `persist()` itself restores only `data.history`.
  - `runJob` saves (`handoff_blocked`, `provider_started`, `provider_worktree`, the result and `provider_error`) go through `persistJob()`. On a failed save it keeps the in-memory change (a provider run cannot be undone), adds "<change> could not be saved: <error>" to a private `unsaved` set (for example "The provider worktree could not be saved: …"), logs it and returns, so `emit()` still runs and the job slot is released. A start or worktree record that could not be saved still runs; until a later save succeeds, an unclean stop cannot recover that worktree.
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
- **Upstream worktree.** It is the chosen path, else `workspaces[0]`, else `task.workspacePath`. That is how a re-run after direction continues in its own earlier worktree. If that own worktree is gone (the result has `upstreamMissing`), the engine clears `task.workspacePath` and `workspaceGitDir` so the next Start creates a fresh one; a missing prerequisite worktree is not cleared. With the upstream path the engine passes `upstreamGitDir`: the `workspaceGitDir` of the first source that records one. The sources are the `cli` prerequisites whose `workspacePath` is the upstream path, or the task itself when it continues its own worktree. With none, the run uses the checks that need no recorded registration.
- **Re-review.** If the job adopted an upstream worktree (the run reports it as `result.workspacePath`) and `result.worktreeChanged !== false` (including `undefined`), every other live `done` task whose `workspacePath` is that upstream path goes back to `review` (not only `dependsOn` parents; the same rule as `open()` recovery). This happens even for failed or invalidated jobs, including a run whose CLI started and that then threw (`runProviderTask` catches the throw and still reports the worktree). An adapter call that rejects instead takes the engine's thrown-error path, which re-reviews nothing.
  - The `diff` evidence "Acceptance needs another review" reads "A later provider job for “<task>” changed this retained worktree. Prior acceptance no longer covers its current contents." only when `worktreeChanged` is true and `comparisonIncomplete` is not. Otherwise it reads "A later provider job for “<task>” reused this retained worktree without a complete unchanged-content proof. Review its current contents before accepting again." The activity is "Prior acceptance invalidated" with "<title>: review the retained worktree after the job for “<task>”."
  - Pre-launch refusals before adoption (unsupported provider, signal already aborted, signed-out or unknown auth, no HEAD, dirty or unknown status, missing inherited worktree, the original checkout, a recorded path that now leads through a symlink, a foreign worktree, a registration other than `upstreamGitDir`, no upstream HEAD) report no `workspacePath`, so they keep every `done` task that records the worktree accepted, with no evidence. So does a run whose inherited worktree vanished mid-run, because the provider then clears `workspacePath` and returns `upstreamMissing`.
  - A refusal after adoption but before the CLI starts (the `.git` pointer check, an `onWorkspace` rejection, an abort just before launch) reports `workspacePath` with `worktreeChanged:false`, so it also keeps those tasks accepted with no evidence. A launch refused by `exactCwd` (`cwdChanged`) is the exception: the worktree's path was swapped, so it reports `worktreeChanged:true` with `comparisonIncomplete:true`, and the re-review uses the proof wording ([§4.3](#43-providers-serverprovidersts)).
  - `open()` recovery re-reviews `done` tasks the same way after an interrupted job (see the lifecycle steps above), with its own "ran in this retained worktree when the server stopped" wording.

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
- Every non-terminal task is paused **except** `runType:'audit'` tasks and the demo's sample support and operations tasks. For each paused task the engine records `pausedFrom`, aborts any running job once the action is saved, and sets `requiresDirection`.
- If any tasks were paused, it opens one product decision with the options `continue` and `revise`.

**Repository scans** (`scan()`). The repository inspection and the provider check can be slow, so `connect_repo` and `inspect_repo` run them before the lock and do not block other actions or provider results. The action then re-validates under the lock what the scan depended on.

- `scan()` refuses with 503 if the engine is closed.
  - `inspect_repo`: requires live mode and a connected repo (409), records the last applied connect number, and inspects the connected path.
  - `connect_repo`: takes a request number (`connectRequests`), realpaths the path exactly as given (400 if missing; the message adds "Check for spaces at its start or end." when the path begins or ends in whitespace), requires a directory (400), refuses with 409 while a job holds the slot, then runs `inspectRepository` and `checkProviders`.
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
  - Phase 2 passes `onWorkspace`, which `runProviderTask` awaits with the worktree it adopted and its registered gitdir, before the CLI starts ([§4.3](#43-providers-serverprovidersts)). Under the lock the callback records both as `task.workspacePath` and `task.workspaceGitDir` (deleting `workspaceGitDir` when there is no gitdir, and changing `updatedAt` when either changed), records `jobWorkspaces[taskId]`, persists `provider_worktree` ("Provider worktree recorded") and emits. That save adds a checkpoint only when the task's record changed, so each fresh run and each first QA or other handoff run in a parent's worktree adds one.
  - Phase 3 and the thrown-error path delete the `jobWorkspaces` entry. A result's `workspacePath` is recorded with its `workspaceGitDir` (deleted when the result has none). A result without `workspacePath` (the adopted worktree is gone) restores the path and gitdir that adoption replaced, and the own-worktree-missing clear above removes both.
  - When the job was invalidated and its task still shows `running`, phase 3 and the thrown-error path move the task to `paused` with `pausedFrom: 'queued'`, as `close()` does. In practice this happens when `close()` invalidates a job whose result is already waiting for the lock.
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

- References are compared canonically, as `open()` canonicalizes them: inside the lock, the case passes every task's `workspacePath` and `handoffWorkspacePath` through `canonicalWorktreePath` and treats each spelling that resolves to the task's worktree as an alias. It never follows a symlink at a worktree or its mkdtemp directory, and a path whose holder directory cannot be resolved keeps its recorded spelling.
- `worktreeRemovalBlocker` (`src/lib/worktrees.ts`) must return `null`, else 409 with its reason. It refuses outside live mode, without a `workspacePath`, for a `queued` or `running` task, and while any task is `running`. It then names every other non-dismissed task that still relies on the worktree:
  - one that records it as `workspacePath` or `handoffWorkspacePath` (`sharedWorktreeTasks`) and is not `done`;
  - an unfinished (not `done`) dependent of the task, or of a `done` sharer whose own `workspacePath` is this worktree, that would inherit it: a `delivery` handoff, which can start only while that task records a worktree, or a `cli` follow-up with no other prerequisite in a different retained worktree, whose handoff decision would otherwise offer only a hold. A follow-up whose founder chose a different worktree (`handoffWorkspacePath`) does not count;
  - the tasks of an open "Choose a coherent worktree handoff" decision whose `handoff:worktree:<id>` option is this task or another task that records the same worktree.

  `done` and `dismissed` sharers do not block: removal clears their records, and `done` tasks cannot be dismissed. Last, a task that can still start again (not `review`, `done` or `dismissed`) is refused when it depends on a `done` prerequisite whose own `workspacePath` is this worktree. Clearing that record would leave a delivery handoff unable to start and offer any other follow-up only a hold. Once the task is dismissed, the worktree can be removed through either task.
- The engine then refuses while a job holds the slot or with no repo (409), and for a task of another repository (`taskMatchesRepo`, 409 "Reconnect this task’s repository before removing its worktree."). The UI cannot mirror that last check, because `findingTaskIds` is not in `WorkspaceState`. Only then does it call `adapters.removeWorktree({repoPath, workspacePath, workspaceGitDir?})` **inside the lock** ([§4.9](#49-worktree-removal-serverworktreests)), passing `workspaceGitDir` only when the task records one.
- On success it clears the path and its `workspaceGitDir` from the task (and a matching `handoffWorkspacePath`) and from every `done` or `dismissed` sharer, adds observed `kind:'command'` evidence to each, and records activity and a notice. Their wording depends on the adapter result's `missing`, which is optional in the engine's inline type:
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

**`runCommand(command, args, {cwd, input, signal, timeoutMs, outputLimitBytes, env, settleGroup, exactCwd})`** is the only subprocess primitive. `checkProviders`, `runProviderTask` (`commandRunner`), `listTaskFiles`/`readTaskFile`, `removeTaskWorktree` and the pilot accept an injectable `CommandRunner`. `inspectRepository` calls `runCommand` directly, so it always runs real git and can only be replaced as a whole through `EngineAdapters`.

- It calls `spawn` with `shell:false` and, on POSIX, `detached`, so the child leads its own process group whose id is its pid. That group is the only one it ever signals. Input always goes through stdin and is never put in argv.
- **Environment.** The child gets `env` (the server's `process.env` by default) with PATH keeping only absolute, non-empty entries; if none is left, PATH is removed so the system default search path applies. Spawn searches PATH after changing into `cwd`, which is the repository or a worktree, so a relative entry (such as `node_modules/.bin`) or an empty one would run a git or CLI the repository supplies. Every other server variable is inherited.
  - On Windows, libuv's executable search (like cmd.exe's) looks in the child's cwd for `<name>.com` and `<name>.exe` before PATH, unless the spawning process has `NoDefaultCurrentDirectoryInExePath` set, so a `git.exe`, `codex.exe` or `claude.exe` that a repository commits or an agent writes would run. `providers.ts` calls the exported `disableCwdExecutableSearch(env, platform = process.platform)` on `process.env` at module scope, before any spawn. On `win32` only, it removes other spellings of the case-insensitive name and sets `NoDefaultCurrentDirectoryInExePath='1'`; elsewhere it changes nothing. The child environment gets the same treatment, even an `env` the caller passed, so the child's own bare-name spawns skip its cwd too.
- Limits: default timeout 120 s; one 4 MiB output cap shared by stdout and stderr. Output is decoded as UTF-8 with one `StringDecoder` per stream, so a character split across pipe reads stays intact; a cut at the cap drops a trailing partial character, so stdout plus stderr stays within the byte cap.
- **Process groups.** On abort, timeout, truncation and **every exit**, including a successful one, it SIGTERMs the child's process group and SIGKILLs it 1 s later (POSIX only; on Windows it signals the child alone, and only on abort, timeout or truncation). A normal exit never cancels a pending escalation. Pending escalations are kept in a module-level registry, and the exported `settleProviderKills()` SIGKILLs every pending group at once; `WorkspaceEngine.close()` and the pilot await it before the process exits.
- It resolves on `'close'`, or 250 ms (plus one more event-loop poll) after `'exit'`, after destroying stdout and stderr. A leftover process that holds the pipes therefore cannot keep it open until its timeout, and output written that late is dropped. Spawn errors such as `ENOENT` **reject** (except a missing command under `exactCwd`, below).
- **`settleGroup`**, which `runProviderTask` sets for the CLI run only, delays the result until the CLI's process group is empty. After the `'exit'` SIGTERM it polls `process.kill(-pgid, 0)` every 20 ms, SIGKILLs the group 1 s after the exit, then waits at most 250 ms more, because an orphaned zombie that no init reaps still answers signal 0. Only then does the pipe grace period start, and `'close'` does not resolve earlier. When the group empties early, the pending escalation is cleared, so a late SIGKILL cannot reach a group that reused the id. A provider run that leaves SIGTERM-ignoring members takes up to about 1.25 s longer. Other commands keep the plain behaviour, so git calls pay no cost.
- **`exactCwd`** (POSIX only; ignored on Windows), which `runProviderTask` also sets for the CLI run only, binds the command to the directory at its `cwd` path as it starts. Spawning resolves `cwd` again, so a path checked earlier can by then lead through a symlink that another process planted. With it, runCommand spawns `/bin/sh -c 'cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] || exit 86; shift; exec "$@"' sh <cwd> <command> <args…>` (simplified). The script is fixed, and the cwd, command and arguments are positional parameters, never interpolated.
  - The command starts only if the directory the shell reached has exactly that physical path, with no symlink in any component. Because of `exec` it keeps the same pid and process group, and it keeps that directory across later renames, since a process keeps its cwd.
  - A refusal exits 86 with a fixed stderr marker, and the command never runs. The result then has `cwdChanged: true`, which requires that exit code, empty stdout and exactly the marker on stderr; a command that exited the same way itself would be reported as not started.
  - The shell finds the command on the child's PATH itself, so a command that cannot be found exits 127 instead of rejecting with `ENOENT`. The provider CLI's `--version` check runs first without the option.
- Other exports: `canonicalWorktreePath(path)` returns a recorded task worktree path, `<holder>/startup-team-task-XXXXXX/workspace`, with only `<holder>` realpath'd (its two last components are kept as given), or the path unchanged when the holder cannot be resolved. `tmpdir()` can be a symlink (`/var` on macOS), so older saves can spell a worktree another way, while the mkdtemp directory and the worktree are never followed, because an agent that can write `tmpdir()` can replace either with a symlink to another worktree. `open()`, `remove_worktree`, `retainedWorktree` and inherited runs use it. `disableCwdExecutableSearch` is described under Environment above. `gitPath(stdout)` strips only the newline git appends (`/\r?\n$/`), so a path ending in whitespace survives. It replaces `.trim()` wherever rev-parse output is used as a path (`inspector.ts`, `artifacts.ts`, `worktrees.ts`, `providers.ts` and the pilot). `completeOrCapped(result)` is true when the command exited 0, or was stopped by runCommand's own cap (`truncated` with exit code `null`), and neither timed out nor was interrupted.

**`checkProviders()`** probes `claude` and `codex`, where the provider id is the executable name on PATH:

1. `<id> --version` (5 s).
2. An auth probe (8 s):
   - Codex: `codex login status`, read with a text regex.
   - Claude: `claude auth status --json`, read from the JSON fields `loggedIn` or `authenticated`.

Only fixed `detail` strings are returned. Raw status output, which can include account identifiers, is never returned. The result `authenticated: boolean | null` uses `null` for unknown.

**`runProviderTask(input)`** steps:

1. Re-checks the provider and requires `installed && authenticated === true`. **Unknown auth blocks the run.**
2. The connected repo must have a commit (`git rev-parse --verify HEAD`) and must be **completely clean** (`git status --porcelain=v1 -z --untracked-files=normal`); untracked files count as dirty. It then reads the repo's `git rev-parse --path-format=absolute --git-common-dir` and realpaths it (the common dir).
3. Chooses the workspace, and for either kind finds the gitdir Git registered for it with `registeredGitDir(commonDir, workspace)`. That export scans `<common>/worktrees/*/gitdir` (each a small regular file holding a path that is absolute or relative to the gitdir) for exactly one registration naming `<canonical ws>/.git`, and returns null for none or more than one. It works from the connected repository's side only and never reads the worktree's own `.git` file.
   - **Inherited** (`upstreamWorkspacePath`): the path is realpath'd and must not be the original checkout. The realpath must then equal `canonicalWorktreePath(upstream)`, else "The inherited task worktree’s recorded path now leads through a symlink to another directory, so it was not used. No provider was started; check the retained worktree." A symlinked `tmpdir()` spelling is still inherited. No git runs inside it to establish its identity, because an earlier agent could have rewritten its `.git` file: `registeredGitDir` must find it, else "The inherited workspace is not a worktree of the connected repository." When `upstreamGitDir` is given, the found gitdir must equal it, else "The inherited worktree is no longer the Git registration its task recorded in the connected repository. No provider was started; check the retained worktree." Neither refusal reports a `workspacePath`. The base revision is `rev-parse --verify HEAD` through that registered gitdir. The upstream may be dirty by design. A missing inherited worktree returns `upstreamMissing` with "The inherited task worktree does not exist…" before any provider starts.
   - **Fresh**: `realpath(mkdtemp(tmpdir()/startup-team-task-))/workspace`, created with `git -c core.hooksPath=<nonexistent> worktree add --detach <ws> HEAD`. `workspacePath` is reported only after the add succeeds. After a failed, interrupted or thrown add, the run removes the worktree Git partly created and its empty mkdtemp directory, and keeps anything else (see the end of this section). After the add, `registeredGitDir` must find the new worktree, else "Git did not register the isolated worktree it created…". Fresh and inherited worktrees both report a canonical path, so one worktree has one spelling even when `tmpdir()` is a symlink (`/var` on macOS). For either kind, results from then on carry the registered gitdir as `workspaceGitDir` with `workspacePath`, including failures after adoption; a fresh worktree Git did not register reports no `workspaceGitDir`.
   - **Missing paths.** Node reports a missing spawn `cwd` as `spawn <cmd> ENOENT`, so the runner is wrapped (`withCwdCheck`) to tell a missing directory from a missing executable. A missing connected repo, inherited worktree, fresh worktree or `TMPDIR` each get their own message; only a missing executable reports "A required native CLI is unavailable".
4. Reports the adopted worktree: it awaits `input.onWorkspace?.(workspacePath, gitDir)` before the `.git` check, the snapshot and the CLI, so the engine can save both ([§4.2](#42-engine-serverenginets)). A rejection ends the run before launch as a caught runner failure (for an ordinary error, "Task runner failed. Any created worktree was retained for inspection."), with `workspacePath` reported and `worktreeChanged:false`. The engine's callback rarely rejects, because `persistJob` reports a failed save instead of throwing.

   From here until the CLI launch, a failure (a refusal, or a throw the run catches) reports `workspacePath` with `worktreeChanged:false`, since nothing ran in the worktree, and the engine keeps a `done` task that records it accepted. A worktree found missing reports no `workspacePath` (see Missing paths above). Once the CLI has started, a failure reports `worktreeChanged:true` and `comparisonIncomplete:true`, because no comparison was made. The run tracks this with a `launched` flag, set just before the CLI runner call.
5. Checks the worktree's `.git` file, which the CLI's own git commands will follow. It must be a regular file of at most 4 KiB, opened with `O_NOFOLLOW` (so not a symlink), that names the registered gitdir as Git writes it. It is parsed as Git reads it (it starts with `gitdir: `, trailing CR/LF are dropped and nothing is trimmed), and the path, absolute or relative to the worktree with `..` only as leading segments, is resolved lexically without following symlinks and must equal the registered gitdir. Otherwise the run fails with "The task worktree’s .git file does not point to the Git directory registered for it…" and no CLI starts; it reports `workspacePath` with `worktreeChanged:false`. This refuses a pointer through a symlink an agent made, which it could retarget later without changing the file. The file's content is kept for the comparison after the run, and "Isolated task revision" evidence is recorded.
6. Before the run, lists populated submodules and takes `snapshotWorkspace`:
   - `populatedSubmodules` reads gitlinks (mode 160000) from the registered index with `ls-files --stage -z` (32 MiB cap) and `lstat`/`readdir`s each gitlink path in Node, never running Git inside a submodule. A path counts as populated unless it is an empty or missing directory. A listing that fails or is truncated counts as unknown.
   - The snapshot is a SHA-256 of the tracked diff plus `lstat` metadata of untracked files. It never reads their contents.
   - If the signal was aborted during these checks (by an action that stops the job, such as a pause, dismissal, mission or team change, a demo switch or disabling runs, or by a server shutdown), the run ends here as "Task interrupted before launch." with `interrupted:true` and `worktreeChanged:false`, so a `done` task that records the worktree keeps its acceptance even when its comparison could never be complete (for example, a checked-out submodule). runCommand would not spawn either, but the run would then count as launched. Nothing is awaited between this check and the launch.
7. Runs the CLI with `cwd` set to the worktree, `exactCwd`, the prompt from `promptFor()` on stdin, and `settleGroup`, so evidence is taken only once nothing left in the CLI's process group can change the worktree:
   - Codex: `codex exec --json --sandbox workspace-write --color never -`
   - Claude: `claude -p --output-format stream-json --verbose --permission-mode acceptEdits --setting-sources user --strict-mcp-config`. The worktree is a checkout of the repository, so only the founder's user settings load: hooks, permission rules and env from `.claude/settings.json` or `settings.local.json`, and the repository's `.mcp.json` servers, would otherwise run outside any sandbox. MCP servers come only from `--mcp-config`, which is never passed.
   - Timeout defaults to 300 s, clamped to 1 s–1 h. The engine passes no timeout; only the pilot's adapter sets 600 s. The output cap defaults to 4 MiB, clamped to 1 KiB–8 MiB.
   - `exactCwd`, for fresh and inherited worktrees alike: the CLI starts only in the directory at the worktree's exact canonical path, and stays there. Every earlier check went by path, and a leftover process that can write `tmpdir()` could otherwise swap the worktree, or its mkdtemp directory, for a symlink to another worktree before spawn changes into it. On a refusal (`cwdChanged`) the run fails with "The task worktree’s path changed just before its provider was to start, for example to a symlink to another directory, so no provider was started. Review the retained worktree." It keeps `workspacePath`, and `launched` stays set on purpose: something swapped the path, so it reports `worktreeChanged:true` with `comparisonIncomplete:true`, and the engine re-reviews prior acceptance with the proof wording.
8. Captures evidence. Every git command in this step and in step 6 (and the inherited HEAD in step 3) runs as `git -c core.fsmonitor=false --git-dir=<registered gitdir> --work-tree=<ws> …` (`explicitWorktree`), so Git never reads the worktree's `.git` file or a nested submodule `.git`, and config, fsmonitor hooks and filters come only from the connected repository and the founder's own Git config.
   - process and worktree bookkeeping as `kind:'command'` records (inherited workspace, isolated revision, process exit, diff failure, workspace comparison), on every run;
   - Codex `command_execution` events, as per-command `command` evidence: at most 50, keeping the latest 20 non-zero exits first and then the latest commands, in their original order. When any are dropped, an observed `command` entry "Command events omitted" says how many ("K of N command events omitted …");
   - the agent's final report, with `source:'agent'`;
   - `diff --no-ext-diff --no-textconv --ignore-submodules=all HEAD --`, run without the abort signal so partial work is captured. A diff cut at its 1 MiB cap is recorded as a truncated "Tracked file diff"; "Diff inspection failed" means a real git failure or timeout. Submodule gitlink moves and dirty submodules never show in the diff;
   - up to 100 untracked names (`ls-files --others --exclude-standard -z`, 64 KiB cap). A listing cut at its cap is still recorded, without its last partial name and with "[File listing truncated.]";
   - the `.git` file, re-read: if its bytes changed or it is gone, observed "Worktree Git identity changed" evidence (kind `command`) quotes the earlier pointer, the comparison is incomplete, and `error` says the agent changed the worktree's `.git` file, so the engine marks the task failed. The diff and new-file evidence still come from the registered gitdir;
   - populated submodules, listed again: any path is recorded as "Submodule contents not inspected", because changes under it are not in the diff or the new-file listing;
   - a before/after comparison, which sets `worktreeChanged`. It is incomplete (and `worktreeChanged` true) when either snapshot is missing (a failed, truncated or over-200-entry listing), the `.git` file changed, or a populated submodule or an unknown listing was found before or after the run. `comparisonIncomplete` is true when `worktreeChanged` is true only because the comparison was incomplete, with no change observed. A changed `.git` file, or two snapshots that both exist and differ, counts as observed.
9. Returns: `finalReport` parses the last JSONL envelope (Codex `item.completed`/`agent_message`, Claude `result`) as a JSON object `{status: completed|needs_direction|blocked, summary, question, options, recommendationId}`. A malformed `needs_direction` sets **both** `blockedReason` and `error`, so the engine marks the task `failed`, not `waiting`. A missing or unparseable final report (including a Claude `result` with `is_error:true`) is not an error: an exit-0 run still goes to `review`, and no "Agent final report" evidence is recorded.

Providers never remove or prune a retained worktree. Only the founder's `remove_worktree` action does, through `removeTaskWorktree` in `server/worktrees.ts` ([§4.9](#49-worktree-removal-serverworktreests)); the pilot's bounded adapters refuse it (403).

The one exception is a fresh `git worktree add` that fails, is interrupted or throws. That run records no `workspacePath`, so `remove_worktree` could never reach what it left, and `discardFailedAdd` cleans up only what the run created:

- If `lstat` shows a real directory (never a symlink) at the exact path `<mkdtemp>/workspace`, it runs `git -c core.fsmonitor=false worktree remove --force <path>` from the repo through the same runner, without the abort signal (30 s, 64 KiB). With a single `--force` and no `prune`, Git itself refuses a locked worktree and any path it did not register.
- It then `rmdir`s the mkdtemp directory, which removes it only if it is empty.
- Anything else (a locked or unregistered partial worktree, a symlink or other non-directory, other files) is kept, with `command` evidence "Failed worktree add left files". A removal through Git records "Partly created worktree removed"; an add that left nothing records no cleanup evidence.
- Cleanup never throws, so the add failure stays the error the run reports.

`promptFor` bounds the context: the last 20 messages, each clipped to 2000 characters; decisions within a 20 000-character budget ranked by relevance, with omissions stated; and the mission, title, description and each decision answer clipped to 6000, 1000, 8000 and 4000 characters. It also states the behavioural contract: no publishing, deploying, credential reads, commits or merges.

### 4.4 Artifacts: `server/artifacts.ts`

These are read-only views of a task's retained worktree, served through `/api/tasks/:id/files|file|preview`. Limits: `MAX_FILES = 200`, `MAX_FILE_BYTES = 256 KiB`, `MAX_LIST_BYTES = 256 KiB`, `MAX_WORKTREE_LIST_BYTES = 16 MiB`.

- **`taskWorkspace`** checks that the task exists (else 404) and has a `workspacePath`, and that a repo is connected (else 409). It then delegates to the exported **`retainedWorktree(repoPath, workspacePath, runner, recordedGitDir?)`**, passing `task.workspaceGitDir`. Worktree removal reuses it. It returns the canonical `{repo, workspace, common, gitDir}` (`common` is the checkout's realpath'd Git common dir, `gitDir` the worktree's registered gitdir):
  - both paths realpath (else 409), and the workspace differs from the repo and is a directory (else 403);
  - the realpath'd workspace equals `canonicalWorktreePath(workspacePath)` ([§4.3](#43-providers-serverprovidersts)), else 403 "The task worktree’s recorded path now leads through a symlink to another directory, so it is not used." Providers record canonical paths, and a symlink an agent planted at the worktree or its mkdtemp directory could lead to another worktree that passes every check below; only a symlinked `tmpdir()` is resolved;
  - `--show-toplevel` matches and `--git-common-dir` is the same for both (else 403). These `rev-parse` calls run in the checkout and in the worktree itself, and their paths are compared after `gitPath`, so only git's trailing newline is stripped;
  - the workspace is **registered** in `git worktree list --porcelain -z` (else 403). Every retained or stale worktree adds a listing entry, so this listing has its own bound (`MAX_WORKTREE_LIST_BYTES`, 30 s). A truncated listing authorizes nothing. An exact match with the canonical path is tried before a `realpath` of each listed entry;
  - `registeredGitDir(common, workspace)` ([§4.3](#43-providers-serverprovidersts)) finds exactly one registration, equal to `recordedGitDir` when one is given (else 403): another registration is another worktree.

  `taskWorkspace` returns the worktree with that gitdir.

  Every git call in this module goes through the `git()` helper, which always passes `-c core.fsmonitor=false` and takes an optional output cap (default `MAX_LIST_BYTES`) and timeout (default 6 s); only the registration listing raises them. A non-zero exit or timeout gives 409; a git that cannot be spawned gives 503. Its `partial` flag, passed only by the inventory's two listings, also accepts output that runCommand's own cap cut short (`completeOrCapped`). The identity `rev-parse` calls and the registration listing never accept truncated output.
- **Path safety.**
  - `safeRelativePath`: no NUL, CR, LF or backslash; not absolute (POSIX or win32); no empty, `.` or `..` segments.
  - `protectedPath`: matches segments case-insensitively. It hides `.git`, `.ssh`, `.env*`, key files, `credential(s)`, `secret(s)`, `token(s)`, `api_key` and similar names. It over-matches on purpose, and hidden files are not counted as truncation.
  - `canonicalFile`: realpath plus a containment check, then `protectedPath` again on the resolved path to block symlink aliases.
- **`inventory`.** Tracked changes come from `git diff --no-ext-diff --no-textconv --no-renames --ignore-submodules=all --name-status -z HEAD --` (only the codes A, D, M and T) and new files from `git ls-files --others --exclude-standard -z`, both run with `--git-dir=<registered gitdir> --work-tree=<ws>` (`explicitWorktree`). Opening task files therefore never runs config, fsmonitor hooks or filters that an agent wrote to the worktree's `.git` or to a submodule's `.git`, and changed submodule paths never appear. Git-ignored files never appear either. A listing cut at its cap gives a partial inventory with `truncated:true`, without its last partial entry, instead of a 409. `previewable` requires a file that is not deleted, has a known language, passes `canonicalFile`, and is an `lstat` regular file with `nlink === 1` and size ≤ 256 KiB.
- **`readTaskFile`.** It re-validates the workspace **and rebuilds the whole inventory** on every call; the path must be an exact inventory entry.
  - It opens the file with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` and runs `fstat`: the file must be regular with `nlink === 1` (else 403) and at most 256 KiB (else 413).
  - On Linux it re-checks `/proc/self/fd/<fd>`.
  - A NUL byte or invalid UTF-8 gives 415.
  - It returns JSON only and never serves HTML as an active document.

### 4.5 Inspector: `server/inspector.ts`

`inspectRepository(repoPath)` is evidence-only. It spawns nothing but `git`, and because `runCommand` drops relative and empty PATH entries, never a `git` the repository supplies (such as `node_modules/.bin/git`).

1. Calls `realpath` and requires a directory. `git rev-parse --show-toplevel` must equal the path, so subdirectories are rejected. Its output is read with `gitPath`, so a directory name ending in whitespace works.
2. Runs `git -c core.fsmonitor=false status --short` (64 KiB cap). Failure or truncation is fatal.
3. Uses `boundedRead` (≤ 65 536 B, `O_NOFOLLOW`, contained) to read the first README found and the manifests. Only `package.json` is parsed.
4. Probes the test directories `tests`, `test`, `__tests__`, `src/__tests__` and `spec`. The probe is not recursive.

Finding keys are `engineering:invalid-package-json`, `product:define-first-outcome` (direction), `support:document-quickstart`, `engineering:confirm-project-stack` (direction), `engineering:locate-verification`, `engineering:document-entry-command` and `marketing:draft-project-preview` (direction when the README is missing or under 80 characters). All evidence has `kind:'file'`. An oversized or escaping README or manifest aborts the inspection; it is not reported as a finding.

### 4.6 HTTP API: `server/index.ts`

`createWorkspaceServer(engine, {distDirectory?, maxBodyBytes?})` returns `{server, closeStreams}` and does not listen. `main()` validates `STARTUP_PORT`, opens the engine, then listens on `127.0.0.1:${STARTUP_PORT ?? 4174}`. If listening fails (for example, the port is in use), it still calls `engine.close()`, so the attempt has already loaded state, recovered interrupted work, checked providers and saved (the close adds no checkpoint without a job). On SIGINT, SIGTERM or SIGHUP (a closed terminal or a dropped SSH session) it closes the SSE streams, then the server, then the engine. The listeners use `process.on` and stay installed: a repeated signal, such as a second Ctrl+C, only prints "Shutdown is already in progress; waiting for the workspace to be saved and open requests to end.", so neither the default action nor tsx's own handler cuts `close()` short. A `close()` rejection (a failed shutdown save) is caught: it prints "The workspace could not be saved on shutdown:" with the error and sets exit code 1, after `close()` has already stopped the job and settled its process groups, and the process never exits on an unhandled rejection. The process exits when its event loop drains, so a request still in progress can delay the exit by up to `requestTimeout` (30 s). `main()` runs only when the file is the entry point; the pilot and the tests import `createWorkspaceServer`, so keep `server/index.ts` free of import-time side effects.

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

**Actions** (`validateAction` rejects unknown keys; strings are trimmed and NUL-free, except the `connect_repo` path, which `rawString()` validates the same way but returns untrimmed):

| `type` | Fields | Notable guards / effects |
|---|---|---|
| `set_mission` | `mission` (≤ 4000, nonempty) | `mission()`: pause + decision |
| `rename_company` | `name` (≤ 80) | |
| `connect_repo` | `path` (≤ 4096, used exactly as given), `mission?` | Before the lock (`scan()`): realpath (a missing path that begins or ends in whitespace gets a hint to check for spaces), must be a directory, 409 while a job holds the slot, then the repo inspection and the provider check. Under the lock: 409 if a job started meanwhile or a later-requested `connect_repo` was already applied. Switches to live, pauses the old repo's tasks (`source:'repo'` and registered founder tasks), applies the inspection and provider statuses. |
| `set_mode` | `mode` | Entering demo pauses the running live job |
| `reset_demo` | — | Rebuilds the demo; live kept; forces a demo checkpoint |
| `set_config` | `config: Partial<RuntimeConfig>` | `allowProviderRuns:true` gets 409 in demo. `paused` or disallowing runs pauses the running job. Always resets `nextCycleAt`. |
| `resolve_decision` | `decisionId`, `optionId?`, `answer?` (at least one) | Option `revise` needs `answer`; releases gated tasks. On a worktree-handoff decision, `handoff:worktree:<parentId>` records the task's `handoffWorkspacePath` (409 if that parent has none), and anything else parks the task in `proposed` ([§4.2](#42-engine-serverenginets)). |
| `task_action` | `taskId`, `action: start\|pause\|resume\|dismiss\|accept` | See the [lifecycle](#task-status-lifecycle). In live, `start` of a `cli` task needs `allowProviderRuns` and a repo, and `start` and `resume` refuse (409) a task registered to another repo. |
| `create_task` | `title` (≤ 160), `description` (≤ 8000), `departmentId`, `agentId?`, `priority?`, `dependsOn?` (≤ 100, unique), `requiresDirection?` | The agent must be enabled and in the same department. Dependencies must exist, not be dismissed and match the repo (409). The task becomes `proposed` or `waiting`, never started. In live mode with a repo connected it is registered under `${repoPath}\0founder:${id}` and belongs to that repo. |
| `set_task_preview` | `taskId`, `html` (≤ 64 KiB) or `null` | `null` removes the preview |
| `remove_worktree` | `taskId` | 404 for an unknown task. 409 from `worktreeRemovalBlocker`: not live, no worktree, task `queued` or `running`, any task `running`, other non-dismissed tasks that are not `done` and reference the worktree, wait to inherit it or are asked about it by an open handoff decision (named), or a task that can still start again from a `done` prerequisite's worktree. Also 409 while a job holds the slot, with no repo, or for a task of another repository. Git runs **inside the lock**; its refusals are 403, 409 or 503 ([§4.9](#49-worktree-removal-serverworktreests)). A worktree directory that is already missing is cleared rather than refused. Clears the recorded paths (and recorded registrations) of the task and its `done` or `dismissed` sharers, adds observed `command` evidence ("Retained worktree removed" or "Retained worktree already missing"), activity and a notice; saved through `persistJob()` ([§4.2](#42-engine-serverenginets)). |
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
- **Stopping.** `finish()` enqueues the stop `set_config` (`allowProviderRuns:false`, `paused:true`) synchronously, including from the state subscriber. Because `locked()` is FIFO, the stop runs before the next reserved `runJob` phase 1, which re-checks permissions. Keep that call synchronous. The pilot's close then awaits `engine.close()` and `settleProviderKills()`, because `engine.close()` returns at once if the pilot already closed the engine.
- **Signals.** `main()` installs persistent `process.on` listeners for SIGINT, SIGTERM and SIGHUP, as `server/index.ts` does. The first signal aborts the pilot's controller.
  - Before setup, a repeated signal removes the listeners and re-raises that signal, so the pilot ends by that signal at once (exit 130 in a shell after Ctrl+C). If re-raising throws (Windows cannot raise SIGHUP this way), it calls `process.exit(128 + signal number)`. Until then nothing billable has started and no state exists, and the readiness checks do not stop on the signal, so waiting would only wait out a slow status check.
  - Setup starts when `launchLocalPilot` calls its optional `onSetup()`, right after the "Pilot cancelled before setup" check, where a `--run` starts creating state and can start a provider job. From then on a repeated signal only prints "The pilot is already stopping; it exits once any provider job has stopped and the result is saved.", so a second Ctrl+C cannot end the pilot before `engine.close()`, `settleProviderKills()` and `pilot-result.json`.
  - The listeners are removed in a `finally` once the pilot has closed; the readiness-only path returns through it too.
- **Outcome.** `observePilotOutcome` maps the engineering and QA statuses to `ready_for_review`, `needs_direction`, `failed`, `interrupted` or `blocked`; a 25-minute deadline gives `timed_out`. The result goes to `pilot-result.json` in the state directory.

### 4.9 Worktree removal: `server/worktrees.ts`

`removeTaskWorktree({repoPath, workspacePath, workspaceGitDir?}, runner?)` is the production `removeWorktree` adapter, wired in `main()`; the pilot's bounded adapters refuse removal ([§4.8](#48-local-pilot-scriptslocal-pilotts)). The engine calls it only for `remove_worktree`, after its own eligibility checks ([§4.2](#42-engine-serverenginets)).

1. **Already-missing directory.** If `lstat` of the recorded path fails with `ENOENT` and `realpath(repoPath)` is a directory, it checks that directory with `git -c core.fsmonitor=false rev-parse --show-toplevel` (6 s, output read with `gitPath`). A git that cannot be spawned gives 503. A failure, truncation, or a top level other than that directory (a non-Git directory, or a directory inside a checkout) gives 409. Otherwise it deletes nothing, runs only the prune of step 6 from the checkout and returns `{workspacePath: <recorded path>, removedDirectory: null, pruned, missing: true}`.
   - A missing repo path, or one that is not a directory, falls through to step 2, where `retainedWorktree` refuses it (409).
   - A path that exists, including a dangling symlink, and any other `lstat` error, such as `ENOTDIR`, also go through the checks of step 2.
2. Validates the path with `retainedWorktree` ([§4.4](#44-artifacts-serverartifactsts)), passing `workspaceGitDir`, the same checks as file inspection: a separate, registered worktree of the connected repo, never the checkout, whose recorded path leads through no symlink (only the directory holding the mkdtemp directory is resolved) and which has exactly one registration, the task's recorded one when it has one. Its refusals (403, 409, 503) pass through as `ArtifactError`s.
3. Checks once more, just before Git runs, that `realpath` of the recorded path still equals the validated path, else 403 "The task worktree’s recorded path changed during the removal checks, so the worktree was not removed." Git resolves the path it is given, so a symlink planted there during the checks would make it remove the worktree the symlink leads to. A swap in the moment between this check and Git's own resolution is not caught.
4. Runs `git -c core.fsmonitor=false worktree remove --force <canonical path>` from the repo (120 s, 64 KiB output). A non-zero exit, timeout or interruption gives 409; a git that cannot be spawned gives 503.
5. `rmdir`s the parent directory only if it sits directly under `realpath(tmpdir())`, is named `startup-team-task-` plus six alphanumerics, and is empty. Anything else is kept.
6. Runs `git -c core.fsmonitor=false worktree prune` (30 s) from the checkout. A failure is reported as `pruned:false`, not as an error, because the worktree is already gone.
7. Returns `WorktreeRemoval {workspacePath, removedDirectory, pruned, missing}` (`missing:false` on this path), which the engine writes into the evidence detail.

---

## 5. Client

### 5.1 `src/main.ts`

- **No framework.**
  - State lives in module-level `let`s: `state`, `liveState`, `checkpoint`, `history`, `view`, `modal`, `busy`, `drafts`, the office variables, and so on.
  - `render()` rebuilds `app.innerHTML` from template-literal view functions. Every interpolated server or user string **must** go through `esc()`.
  - `render()` preserves the focused element id and its selection, `[data-scroll]` offsets (including the open dialog's, see Modals), `<details data-remember>` open state, and form drafts (`data-draft` → `drafts`).
  - After each render, buttons without an id get positional ids `workspace-control-<n>` (`POSITIONAL_ID`).
  - **Drafts** are client-only and belong to the active workspace. Any mode change discards all of them (`discardDrafts()`: teammate, create-task, decision, preview, chat and settings drafts), because Sample and Live share seed teammate ids (see State sync). Replay sample discards them too, because the sample records are recreated. Clicking the mode that is already active keeps them.
- **Events.** Handlers are delegated on `#app` (`input`, `change`, `click`, `submit`, `keydown`). Clicks are routed by `data-*` attributes in a fixed order (`data-focus-office-task`, `data-mission-task`, `data-history-id`, `data-workbench-tab`, …, `data-preview-remove`, `data-remove-worktree`, `data-remove-worktree-cancel`, `data-remove-worktree-confirm`, …, `data-view`, `data-department`, `data-mode`, `data-open-task`, `data-edit-agent`, `data-decision`/`data-option`, `data-task-action`, `data-copy-artifact`), then by a `data-action` switch. Forms are routed by `data-form`.
- **Views.** `type View = 'overview' | 'mission' | 'timeline' | 'office' | 'department' | 'team' | 'settings'`. Routing is in memory only: there is no URL or hash, so a reload returns to `overview`. `overview()` serves both overview and department.
- **Modals.** A native `<dialog>` with `showModal()`. `type Modal` kinds are `task` (the workbench), `agent`, `mission`, `conversation`, `add-agent` and `create-task`.
  - While a modal is open, the toast is rendered inside the `<dialog>` as its last child (`modalMarkup(inner)`), because content outside a `showModal()` dialog is inert and hidden by the backdrop; `.workspace-dialog .toast` centres it. Otherwise it renders in `#app`.
  - The `<dialog>` carries `data-scroll="dialog-<kind>[-<id>]"`, so the `[data-scroll]` restore keeps that modal's scroll offset across re-renders, and another modal opened straight after starts at the top.
- **Decisions.** An option that needs an answer (`optionNeedsAnswer()`, currently only `revise`, matching the engine rule in `resolve_decision`) sends nothing on click. It stores the choice in the module-level `pendingOptions` map, keyed by decision id, opens that card's "Give different direction" form and focuses its textarea. The form then says the answer is recorded with that choice and sends `{decisionId, optionId, answer}`; without a pending option it sends `{decisionId, answer}`.
- **Workbench tabs.** `document`, `evidence`, `files` (labelled "Code & diff"), `checks` (every `command` evidence entry, bookkeeping included) and `preview`. The `document` tab renders `task.artifact` with `renderDocument`, a minimal Markdown renderer; its code-fence rule is `FENCE_LINE` from `src/lib/code-fences.ts`, which `boundArtifact` also uses to keep a clipped artifact's code blocks balanced. File inventories and contents are lazy-loaded and cached by `taskKey = id:updatedAt:workspacePath`; the caches are never evicted.
- **Worktree removal.** The `files` tab shows a **Remove worktree** control (`worktreeRemoval()`) only outside replay and only when `worktreeRemovalBlocker(state, task)` returns `null`; the server re-checks every condition and also refuses a task of another repository, which the UI cannot see.
  - The first click opens an inline confirmation that warns that unmerged changes, including untracked and ignored files, are lost. It also lists the other `done` tasks that record the worktree (`sharedWorktreeTasks`), whose records the removal clears too. Only its confirm button sends `remove_worktree`.
  - The open confirmation is the module-level `worktreeRemovalConfirm`, keyed by `taskKey`, so any update to the task closes it. Opening another task's workbench resets it.
  - The buttons have explicit ids (`remove-worktree-<taskId>`, `remove-worktree-confirm-<taskId>`, `remove-worktree-cancel-<taskId>`) so focus can move between them across renders.
- **State sync.**
  - At startup the module calls `connect()`, which opens `EventSource('/api/events')`, and then `load()` (`GET /api/state`). Both deliver full state, and the "Try again" button calls `load()` again. The browser retries a dropped connection by itself, but a non-200 reply (the dev proxy's 502 while the API starts or restarts) closes the stream for good. The `error` handler then closes it and calls `connect()` again after a backoff that starts at 1 s, doubles up to 30 s and resets on `open`; the topbar shows "Reconnecting" meanwhile. There is no polling: the server sends full state on every new connection.
  - `assertState()` checks `schemaVersion`, `company`, `config`, `runtime` and the `tasks`/`agents`/`departments` arrays.
  - Live state is adopted through `adoptLiveState()` on every path (action response, `load()`, SSE `state`). When the new state's mode differs from the previous `liveState`'s, it discards every draft, which covers `set_mode`, `connect_repo` (which switches to Live) and a mode change made from another tab.
  - `requestAction()` is the only mutation path:
    - It **drops** a second action while one is `busy`; there is no queue.
    - It refuses to run during replay.
    - On success it adopts `payload.state` and shows `payload.notice` in the toast area. It clears any pending toast timer first, so, unlike `toast()`, a notice is never auto-dismissed.
    - It closes the modal only for a hard-coded list of action types (`set_mission` from the mission modal, `update_agent`, `add_agent`, `create_task`).
    - **Focus.** The busy render disables the pressed button, which drops focus to `<body>` or, in a dialog it re-opens, to the dialog's close button. Before it, `requestAction` saves the focused control's key (`controlKey()`): an explicit id is its own key, and a positional id is matched by the `data-*` attributes of the control and its ancestors (decision and option, task and action, form, dialog), plus its label only for a button without data attributes of its own. After the response render, on success or error, `restoreFocus()` acts only when focus is on `<body>` or on the open dialog's first `[data-action=close-modal]` button; focus anywhere else was moved by the founder. It focuses the same control if `findControl()` still finds it (inside the open dialog, when one is open). A control the action removed is never replaced by another button: focus stays on `<body>`, or on the dialog's close button. If the action closed the dialog the control was in, focus returns to the control that opened it (`returnFocusId`), as `closeModal()` does.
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
| Opt-in execution | `allowProviderRuns` defaults to false and is refused in demo. `create_task` never starts work. Start requires direction resolved and prerequisites accepted. `autoInspect` defaults to false. The inspector never runs project scripts, and since children never search relative or empty PATH entries (nor, on Windows, their cwd), it cannot run a `git` the repository supplies either. | `server/engine.ts`, `server/inspector.ts`, `server/providers.ts` |
| Provider isolation | A clean committed repo is required. Work happens in a detached worktree under `tmpdir()` with hooks disabled on add. Codex runs with `--sandbox workspace-write`; Claude with `--permission-mode acceptEdits --setting-sources user --strict-mcp-config`, so it ignores the project and local settings in the worktree (`.claude/settings.json`, `settings.local.json`, and the hooks, permission rules and env they bring) and starts no MCP server except those given by `--mcp-config`, which is never passed: neither the repository's `.mcp.json` servers nor the founder's own user-level ones. The founder's user settings (user hooks included) and managed policy still apply. Whether Codex loads repository config is unverified ([§10](#10-gotchas-and-invariants)). No shell; the prompt goes on stdin. Process-group kill on every exit, timeouts and output caps. Server-side git that reads a worktree (the inherited HEAD, snapshots, diffs, listings, the Files tab inventory) names the registered gitdir and work tree explicitly with `core.fsmonitor=false`, so it never follows the worktree's `.git` file or a nested submodule `.git`. A `.git` pointer that does not name the registered gitdir stops a run before launch, a change to it during the run fails the run, and populated submodules force re-review. An inherited worktree must be reached through no planted symlink and keep the registration its task recorded, and the CLI's cwd is bound at launch to the worktree's exact canonical path (`exactCwd`, POSIX only). Children inherit the server environment, with relative and empty PATH entries removed, and on Windows with `NoDefaultCurrentDirectoryInExePath` set, so spawn never runs an executable from the child's cwd. | `server/providers.ts`, `server/artifacts.ts` |
| Credential hygiene | Provider status output is never returned. Snapshots record only `lstat` metadata of untracked files. `protectedPath` hides credential-like paths from the workbench. | `server/providers.ts`, `server/artifacts.ts` |
| File inspection | Relative-path validation, a protected-path filter, realpath containment, a recorded worktree path that leads through no symlink (only the directory holding its mkdtemp directory is resolved), a worktree registration check that requires exactly one registration and the task's recorded one when it has one, listings through the registered gitdir with `--ignore-submodules=all`, `O_NOFOLLOW`, `nlink === 1`, size limits, binary/UTF-8 rejection, and an fd re-check on Linux. | `server/artifacts.ts` |
| Worktree removal | Only the founder's explicit `remove_worktree` deletes a retained worktree; nothing removes retained worktrees automatically. The UI asks for confirmation with an unmerged-changes warning that names the `done` tasks whose records are also cleared. Refused in demo, while a job runs, for a task of another repository, while another task that is neither `done` nor `dismissed` references the worktree or one waits to inherit it, and for a task that could then never be retried from its `done` prerequisite's worktree. The path must pass the same `retainedWorktree` checks as file inspection (a recorded path with no symlink at the worktree or its mkdtemp directory, a unique registration, the task's recorded registration), so the checkout, foreign or forged directories and a worktree a planted symlink leads to are never removed; the path is checked again just before Git runs. A recorded directory that is already missing (`ENOENT`) deletes nothing; it only prunes the connected checkout's registrations. Git does the removal (`worktree remove --force`, then `prune`); the action's only other deletion is an `rmdir` of the empty `startup-team-task-*` parent directly under the canonical `tmpdir()`. The only automatic deletion is `runProviderTask` cleaning up after its own failed `git worktree add`: one `worktree remove --force` of that run's exact fresh path (a real directory, never a symlink), then an `rmdir` of its empty mkdtemp directory. That run never recorded the worktree, and the cleanup never prunes. The pilot refuses removal (403). | `server/worktrees.ts`, `server/engine.ts`, `src/lib/worktrees.ts`, `server/providers.ts` |
| Static files | Lexical and realpath containment against `dist/`. | `server/index.ts` |
| Evidence vs claims | `Evidence.source` separates `sample`, `observed` and `agent`. An agent's final report is `agent`. Codex `command_execution` events are the only per-command evidence, bounded at 50 entries that favour the latest failures and the latest commands, with an observed note when any are omitted. Every run also records process and worktree bookkeeping as `kind:'command'`, and the engine adds a `<provider> job result` entry with `source:'agent'`. The workbench Checks tab shows all `command` entries, so a command entry is not on its own a check that ran. Success requires a clean exit with no truncation, timeout or error. Nothing is accepted automatically (`review → done` only through `accept`). Every checkpoint states that it is "not a Git snapshot, a rollback, or proof that tests passed." | `server/providers.ts`, `server/engine.ts` |
| State at rest | Directory mode `0o700`, file mode `0o600`, atomic rename with fsync. Temp files of interrupted saves are removed when the engine opens. | `server/store.ts` |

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
| `dev` | `node scripts/dev.mjs` | API (`node --import tsx server/index.ts`, **no watch**) plus Vite. If one exits, both stop; a child still running 3 s after the stop began is SIGKILLed. |
| `dev:api` | `tsx watch server/index.ts` | API with reload on change. tsx watch SIGKILLs the server 5 s after a signal or a file-change restart begins, and at once on a repeated signal. |
| `start` / `preview` | `node --import tsx server/index.ts` | Serves `dist/` and the API. `preview` is **not** `vite preview`. |
| `build` | `tsc --noEmit && vite build` | Type-checks `src`, `server`, `scripts`, `tests` and the config files |
| `pilot` | `node --import tsx scripts/local-pilot.ts` | Readiness checks only; `-- --run` runs the billable mission ([LOCAL_PILOT.md](LOCAL_PILOT.md)) |
| `test` | `tsx --test tests/*.test.ts` | Node test runner |
| `test:e2e` | `playwright test` | Runs `tests/workspace.spec.ts` only |

`start`, `preview` and `dev` run the server, and `pilot` the pilot, as one Node process with tsx as a loader, not under the tsx CLI. The CLI runs the script in a child and relays signals: if the child does not report a signal within about 30 ms, it sends it again and SIGKILLs the child 30 ms later. A second Ctrl+C during a long synchronous save (a large workspace) therefore killed the server before `close()` finished, and could kill the pilot before it stopped its provider job and wrote `pilot-result.json`. `tests/server-signals.test.ts` pins these commands, `pilot` included. `dev:api` and `scripts/dev.mjs` can still force-kill a stopping server, as the table says; `open()` then removes the interrupted temp file and recovers the job from `jobWorkspaces`. `scripts/dev.mjs` itself listens only for SIGINT and SIGTERM; on a terminal hangup the server gets SIGHUP from the kernel directly.

TypeScript settings: `moduleResolution: "Bundler"`, `allowImportingTsExtensions` and `verbatimModuleSyntax` are on. Code run by tsx (server, scripts, tests, and the `src` modules they import) imports with explicit `.ts`. `src/main.ts` is bundled only by Vite and uses extensionless imports, so the extension is a convention there, not a requirement. Type-only imports must use `import type`. Node ≥ 22.18 runs the `.ts` files through `tsx`. The only runtime dependency is `three@0.186.1`, and every version in `package.json` is pinned exactly.

---

## 8. Testing

| Suite | Covers | Fixture approach |
|---|---|---|
| `tests/engine.test.ts`, `tests/engine-pause.test.ts`, `tests/engine-jobs.test.ts` | Demo rules, decisions/release, mission pauses, demo/live separation, finding dedup, template validation, opt-in and serialized provider jobs, queue races, aborts, direction re-runs, the QA handoff, restart recovery, history retention/clipping/shutdown, `create_task`, `set_task_preview`, scheduler save failures, worktree-handoff choices, shared input limits, `connect_repo` of a path ending in whitespace (never its sibling without it). `engine-pause`: founder pauses, resume re-evaluation, repo-switch `pausedFrom`, legacy restores. `engine-jobs`: `runJob` save failures, the inspection/`close()` race, skipping tasks without an agent, restart checkpoints (none on a clean close without a job), removal of interrupted-save temp files, unclean-stop recovery from `jobWorkspaces` (fresh and inherited worktrees, re-review of done sharers, resume continuing in the recorded worktree, removal reaching it), the worktree saved before the CLI and forgotten when reported gone, aborting actions whose save fails keeping the job running, results and errors applied after `close()` invalidated the job, `close()` killing a SIGTERM-ignoring provider group member, also when its shutdown save fails, the registration saved with the worktree surviving an unclean stop and required on resume, the result phase and recovery re-reviewing the same done tasks (a delivery and its QA task sharing the worktree, a chain in one worktree), and recovery of a task dismissed (no resume wording) or resumed (held again) while its aborted job tore down | `fixture(t, {tasks, jobWorkspaces, run, remove, findings, now})` in `tests/helpers/engine-fixture.ts`: temp dir with a non-git `repo/` and a `state/` store; `workspace.json` pre-written with `activeMode:'live'` (and `jobWorkspaces` when given); fake `EngineAdapters` that record calls (`calls` for runs, `removals` for worktree removals; the default fake run returns a `<tmp>/retained` path that does not exist, and the default fake removal reports success with `pruned:true`); `{scheduler:false}`, calling `engine.tick()` manually. Helpers `task()` and `waitFor()` |
| `tests/engine-scoping.test.ts` | S1: scans outside the lock (slow `inspect_repo` and `connect_repo` scans do not block other actions), re-validation under the lock (an inspection overtaken by a switch, a switch back or a reconnect; the job re-check; connects applied in request order), scheduled-scan overlap and discard. S2: direction findings, also after a mission pause and from older saves (including prototype-era `pausedFrom` of `paused` or none), return to `proposed` and need Start. S3: founder-task repo scoping and the no-repo and legacy cases | The engine fixture; tests replace methods on the returned `adapters` object (the engine holds the same object) and hold scans open with a promise `gate()` |
| `tests/engine-worktrees.test.ts` | `remove_worktree` validation; cleared paths, observed evidence and checkpoint; a worktree shared by an engineering task and its QA handoff, removed once both are `done`, clearing both records; a directory deleted outside the app, cleared with its done sharers by pruning its registration; refusals in demo, for queued or running tasks, during a job, for a task of another repository (before any Git work), for shared worktrees (including an alias spelled through a symlinked `tmpdir()` holder), an unfinished delivery handoff, an open handoff decision, and a failed task that continues from a done prerequisite's worktree (which is then retried there); a failed save after removal keeps the change; a refused or failed removal leaves records and history unchanged; `open()` and recovery never following a symlink planted at a recorded worktree or its mkdtemp directory; a real-runner restart with such a symlink present and later removed, which never makes a handoff run in another worktree; the registration recorded with the worktree and passed as `upstreamGitDir` and to removal (and records without one still working); re-review of a done prerequisite after a follow-up adopted its worktree (unproven, changed, incomplete, crashed or unchanged, with only an observed change worded as one) and none after pre-launch refusals, also end to end with the real provider runner, including the `.git` pointer refusal on retries; none when a pause after adoption stops the run before its CLI launches in a worktree with checked-out submodule content | The engine fixture with `remove` (and `jobWorkspaces` for the planted-symlink recovery); the missing-directory test passes the real `removeTaskWorktree` and makes the fixture's `repo/` a real Git repo; the real-runner tests do the same with a real worktree and wrap the real `runProviderTask` with a stub CLI runner; the pause test commits a submodule with `commitSubmodule` |
| `tests/engine-growth.test.ts` | Artifact clipping and marker counts across job results and job errors, surrogate-safe clipping, clips inside a fenced code block (the reopened fence, counts that exclude it, repeated clips, and a reopen that leaves a clipped artifact unchanged), a per-cut property test of `fenceToReopen` against the `FENCE_LINE` rendering rule, the 500-message cap for founder, mission and shared-direction messages, bounding of an oversized saved workspace when it opens, and checkpoint artifact excerpts that keep the most recent output in both tiers, with a reopened fence | The engine fixture, plus a close, edit and reopen of the saved workspace |
| `tests/http.test.ts` | Origin rejection; 400/413/415/405; the SSE stream; static symlink and `%2e%2e` escapes; the template omits `repoPath` | Real engine with no-op adapters; fake `dist/`; `maxBodyBytes: 2048`; port 0 |
| `tests/artifacts.test.ts` | Inventory, protected paths, traversal, foreign repo or worktree, symlinks and hard links, size/binary/UTF-8 limits, runner failures (409/503), a registration listing over 256 KiB, an untracked listing over 256 KiB (a truncated inventory whose files stay readable), repo and worktree paths ending in whitespace, a rewritten `.git` pointer and a gitfile planted in a submodule path never running the agent's Git config, a recorded path that now leads through a symlink (its registration pruned) and a registration other than the one the task recorded (403), preview CSP and checkpoint previews | Real git repo plus `git worktree add --detach`; `fixture()` takes optional repo and worktree directory names; the escape tests use `tests/helpers/git-escape.ts` (below); preview routes use a duck-typed fake engine |
| `tests/worktrees.test.ts` | `removeTaskWorktree` removes the worktree, its empty `startup-team-task-*` directory and its registration and nothing else, keeps any other parent, and refuses the checkout, foreign or forged directories, a dangling symlink and an `ENOTDIR` path; refuses a recorded path that leads through a symlink (with the task's registration live or pruned) or through a symlinked mkdtemp directory, a symlink planted during the checks (the re-check before Git), and a registration other than the recorded one, deleting nothing; still removes a path spelled through a symlinked `tmpdir()`; a missing worktree directory only prunes its registration, and is told apart from a missing, non-Git, file or nested repo path (409, nothing pruned) and an unspawnable git (503); a repo path ending in whitespace, with the worktree present or already missing; `worktreeRemovalBlocker` eligibility as the UI sees it, including done sharers, a done sharer's unfinished delivery handoff and the done-prerequisite rule | Real git repo with worktrees created the way `runProviderTask` creates them; `fixture()` takes an optional repo name; a recording runner that forwards to the real `runCommand` |
| `tests/adapters.test.ts` | Sanitized provider status, the inspector, dirty/unborn repo refusal, exact CLI argv, command evidence (including the 50-entry selection and its omission note), direction parsing, prompt decisions, timeout/truncation errors, upstream validation, worktree comparison and `comparisonIncomplete`, one canonical worktree path under a symlinked `tmpdir()`, inherited runs refusing a symlink planted at the worktree or its mkdtemp directory and a different `upstreamGitDir` while still inheriting a holder-alias spelling, `onWorkspace` called before the CLI for fresh and inherited worktrees (with its registered gitdir for a fresh one) and not for a rejected upstream, an `onWorkspace` rejection reporting the worktree unchanged, results reporting `workspaceGitDir`, a worktree swapped for a symlink during the before-snapshot never getting a CLI started (fresh and inherited, with the real `runCommand` for the CLI), `exactCwd` (a symlinked path or ancestor refused with `cwdChanged`, a started command keeping its directory, its own failure reported as it is), `runCommand` abort and cap (split multi-byte decoding, a cap at a character boundary), the group kill on a normal exit, a stdout holder that ignores SIGTERM, `settleGroup` evidence taken after a SIGTERM-ignoring member, `settleProviderKills`, relative and empty PATH entries, truncated new-file and diff evidence, a repo path and separate Git directory ending in whitespace, a rewritten `.git` pointer (failing the run), a pointer through an agent-made symlink (successors refused, reporting the worktree unchanged), populated and planted submodules (and an abort after adoption reporting the worktree unchanged even with submodule content), failed worktree add, cleanup after a failed, interrupted or thrown add (only the run's own empty directory and a worktree Git registered at its exact path; a locked worktree, a symlink and other files are kept and reported), deleted repo/worktrees, missing `TMPDIR` and missing-CLI classification, and `NoDefaultCurrentDirectoryInExePath` on Windows (`disableCwdExecutableSearch` per platform, and a child that reports `win32` before importing `providers.ts`, checking its own and a spawned child's environment) | Real git repos from `repository(commit)`; `providerRunner()` stubs `claude`/`codex` (including `--version`, `login` and `auth`, because `runProviderTask` re-runs the provider check) and forwards `git` to the real `runCommand`; `input()` builds the task input; `cleanup()` removes the worktrees; `withTemporaryDirectory()` points `TMPDIR` at a fresh directory so a test sees everything a run leaves there. `tests/helpers/git-escape.ts` provides `rewriteGitPointer` (standalone or linked agent gitdir), `commitSubmodule` and `plantSubmoduleGitfile`, whose payload Git config (an fsmonitor hook and a clean filter) only appends to a marker file outside the worktree. No model CLI ever runs |
| `tests/local-pilot.test.ts` | Argument parsing, readiness-only default, the two-job mission, refusals, outcomes, the read-only viewer, a repo and Git directory whose paths end in whitespace (beside a sibling without it) | Temp repo whose `.gitignore` contains `.startup-os/`, with an optional repo and Git directory layout; a strict runner that forwards `git` to the real `runCommand`, answers `codex --version` and `codex login status`, and throws on any other native command |
| `tests/server-signals.test.ts` | `start`, `preview`, the `dev.mjs` spawn and `pilot` run with tsx as a loader, not under the tsx CLI; SIGHUP closes the workspace and exits 0; a repeated SIGINT while an `Expect: 100-continue` request is open is reported and does not end the server early; a failed shutdown save exits 1 with its message only after a stub provider CLI and its SIGTERM-ignoring group member are stopped; a repeated SIGINT to `npm run pilot -- --run` after setup is reported, stops the stub group and writes `pilot-result.json` (outcome `interrupted`, exit code 1); a repeated SIGINT during the readiness checks, with and without `--run`, ends the pilot at once by the signal, creating no state | Spawns the exact `scripts.start` command line in its own process group (POSIX), with a temp `STARTUP_STATE_DIR` and a free port; the saved `nextCycleAt` shows whether `close()` saved. The pilot tests spawn `scripts.pilot` the same way, with tsx and the script resolved from this project, in a committed fixture repository whose `.gitignore` holds `.startup-os/`. The signal tests without a provider set PATH to an empty directory (no provider CLI can run). The failed-save and pilot tests instead put a stub `claude` and `codex` first on PATH, which shadow any real CLI (a run that ignores SIGTERM and leaves a SIGTERM-ignoring member; for the readiness test, account status checks that hang), and point `TMPDIR` (and the pilot's `CODEX_HOME`) into the test directory. The failed save replaces the state directory with a file before SIGINT |
| `tests/dev-config.test.ts` | The development server listens on loopback unless `STARTUP_DEV_HOST` opts in | Pure, over `vite.config.ts` |
| `tests/mission-map.test.ts` | `inferTaskStage`, `describeHandoff`, `decisionImpact`, `renderMissionMap` escaping and edges, and the office's `dependencyArc` agreeing with `describeHandoff` (missing worktree, open decision, resolved decision) | Pure, over `createState('live')` and one `createState('demo')` render. It imports `src/office-scene.ts`, which loads three in Node |
| `tests/rules.test.ts` | The server (`server/seed.ts`) and mission-view `inferTaskStage` give the same stage over a table of roles and titles; the automatic QA handoff goes to exactly the engineering roles whose work infers `verify` | Pure over `createState('live')` for the stage table; the engine fixture (with `update_agent` setting the QA agent's role) for the handoff |
| `tests/workspace.spec.ts` | UI flows: decisions, mission, repo connect/dismiss, mobile overflow, 3D office and its WebGL fallback, mission inspector, preview sandbox, the preview kept live (and focus kept in the workbench) across unrelated updates, timeline replay, form limits, provider labels, worktree removal (confirmation, including the done sharer it lists, refusal, success, hidden in replay), SSE recovery after a refused `/api/events` (a route-intercepted 502), refusal notices shown inside the dialog, focus returning to the pressed control after an action (in a dialog that stays open, after a dialog closes, and never onto the next card's button once the control is gone), Sample settings and teammate drafts not carried into Live, the `revise` option sent with an answer, a dialog's scroll kept across updates, a server notice outliving an earlier toast's timer (`page.clock`), and long-text wrapping in the mission inspector and team cards. The template round-trip goes through the API only; the UI export/import path and `office-ui-fallback` are untested | `npm run dev` with an isolated `STARTUP_STATE_DIR`; the API is called directly at a hard-coded `http://127.0.0.1:4174`; `beforeEach` runs `reset_demo` and pauses. Only a provider run records a worktree, so the worktree-removal test serves a live state with one by intercepting the API with `page.route` (state, events, files, history and actions). The draft tests switch the shared state to Live and restore it (and Live's runtime config) in a `finally` block |

Running a subset:

```sh
npx tsx --test tests/engine.test.ts                                  # one file
npx tsx --test --test-name-pattern="output-limit" tests/engine.test.ts  # one test by name
npx playwright test -g "<test title>"                                # one e2e test
```

Requirements:

- `git` on PATH with worktree support, in an absolute PATH entry (`runCommand` drops relative ones). Fixtures pass `-c user.name/-c user.email`, so no global identity is needed.
- `tests/server-signals.test.ts` signals a process group, so it needs POSIX.
- For e2e, Chromium at `CHROMIUM_PATH`. SwiftShader flags let WebGL render headless. With full Chromium's new headless mode, trusted clicks are not routed into the process-isolated `sandbox="allow-scripts"` preview frame, so the preview interaction test fails; `chrome-headless-shell` or a headed run under `xvfb-run` passes. Headed Chromium is unaffected.
- Nothing may be listening on `:5173` (`reuseExistingServer:false` plus `strictPort`) or `:4174`. The spec hard-codes the API at `127.0.0.1:4174` and Playwright does not override `STARTUP_PORT`, so with `:4174` taken, setup actions such as `reset_demo` can reach whatever server already listens there.

Test conventions:

- Name unit tests `*.test.ts`. A new e2e file also needs a `testMatch` change in `playwright.config.ts`.
- Always open the engine with `{scheduler:false}`.
- `dispatch` returns before a provider job runs (`runJob` is not awaited), so wait for job effects with `waitFor()`.
- A fake `runProviderTask` that receives `upstreamWorkspacePath` and returns it as `workspacePath` must also return `worktreeChanged:false`, or the engine sends every `done` task that records that worktree back to `review`. With `worktreeChanged:true` the re-review is worded as "changed" unless the fake also returns `comparisonIncomplete:true`; without `worktreeChanged` it uses the proof wording. A fake that returns no `workspacePath` (a pre-launch refusal) never triggers re-review. `tests/engine-worktrees.test.ts` covers these cases.
- A fake result without `workspaceGitDir` clears the task's recorded registration along with recording the path; return `input.upstreamGitDir` to keep it.
- The fixture's fake run does not call `onWorkspace`. A test that needs the worktree recorded before the CLI (for `jobWorkspaces` recovery) calls `input.onWorkspace` itself, with a gitdir if it needs the registration recorded. To test `open()` recovery directly, pass `jobWorkspaces` to `fixture()`, which pre-writes it into `workspace.json`.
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
   - `AUTH_STATUS_ARGS` and `RUN_ARGS` in `server/providers.ts`. The `runProviderTask` guard accepts any provider with `RUN_ARGS`. The CLI runs in a checkout of the repository, so choose arguments that keep repository-supplied settings, hooks and MCP servers from loading, as Claude's `--setting-sources user --strict-mcp-config` do.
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

- `locked()` is not reentrant. Never await `dispatch()` or `locked()` inside a locked operation, nor `runProviderTask`, whose `onWorkspace` callback takes the lock.
- Aborting a provider job is deferred until the action that stops it is saved (`aborting`, `abortRecorded()`). Only `close()` aborts at once.
- `connect_repo` and `inspect_repo` scan outside the lock, so anything a scan depends on must be re-validated under the lock (the repo path, the applied connect number, the job slot). `connect_repo` is refused (409) whenever a job holds the slot, before or after its scan, and that includes a finished job that is still saving its result.
- `remove_worktree` does all its filesystem and Git work inside the global lock: the engine's per-task canonicalization loop (`canonicalWorktreePath`), the `retainedWorktree` checks (or the missing-directory `rev-parse`) and the Git commands (up to 120 s for the removal and 30 s for the prune). A slow removal blocks every action and the application of provider results.
- After Git removes a worktree, a failed save does not roll back: the cleared record stays in memory and is reported in the live `runtime.error` until a later save succeeds. If none does, `workspace.json` still records the removed path.
- Turning off `allowProviderRuns`, or pausing, does not dequeue `queued` tasks. Turning runs back on starts them immediately.
- Founder tasks created with no repo connected, and founder tasks saved by older versions, are not registered in `findingTaskIds`. They still match any repo and are not paused by a repo switch.
- `task.artifact` is capped at 1 000 000 characters and `messages` at 500 entries, oldest dropped first; `activity` is capped at 250. Evidence lists, decisions and the task list are not capped. Every dispatch deep-clones all data, history included, and every persist rewrites the whole pretty-printed file with fsync.
- After `close()`, a provider job's result phase can still persist. `close()` waits at most 5 s for it, also when its own shutdown save failed. If the process ends first, the job's `jobWorkspaces` entry stays saved and the next `open()` recovers the task.
- An unclean stop between `mkdtemp` and a successful `git worktree add`, or before the `onWorkspace` save completes, still leaves an unrecorded worktree in `tmpdir()`.
- `open()` kills no process. After an unclean stop, an orphaned provider CLI (and anything it started) can keep running in its worktree until it exits; only the "Interrupted provider job" evidence warns about it.
- `dependenciesDone` (engine) and `describeHandoff` (mission view, and through `dependencyArc` the office) implement the same prerequisite rule separately. Change them together.

**Providers, worktrees, files**

- When provider auth is `null` (unknown), every run is blocked.
- A failed or interrupted `git worktree add` records no `workspacePath`. `runProviderTask` removes the worktree Git registered at its exact path and its empty mkdtemp directory, but a locked or unregistered partial worktree (as a git killed mid-add can leave), a symlink or other content is kept in `tmpdir()` with "Failed worktree add left files" evidence. `remove_worktree` cannot reach it, so it must be removed by hand after checking `git worktree list`.
- Retained worktrees still accumulate in `tmpdir()` and in `git worktree list` until the founder removes each one from the workbench; nothing removes them automatically. The registration check reads up to 16 MiB of listing (tens of thousands of entries) within 30 s.
- A `cli` follow-up with a second prerequisite in a different retained worktree does not block removal of the first one; its handoff decision then offers only the remaining worktree (and `handoff:hold`), so that prerequisite's changes are not carried forward.
- A diff over 1 MiB is recorded as a truncated "Tracked file diff"; the comparison is incomplete and `worktreeChanged` is true.
- Claude runs never produce per-command evidence; only Codex `command_execution` events do. Both still get the bookkeeping `command` entries shown in the Checks tab.
- Never run git in a task worktree without `--git-dir=<registered gitdir> --work-tree=<ws>` (`explicitWorktree`) and `-c core.fsmonitor=false`, and pass `--ignore-submodules=all` to diffs. Otherwise config, an fsmonitor hook or a filter that an agent wrote to the worktree's `.git` or a submodule's `.git` runs in the server. `retainedWorktree`'s identity `rev-parse` calls still run in the worktree through its own `.git` file, and `git worktree remove` reads that file to validate it.
- The process-group kill, on every exit and at shutdown, reaches only the provider CLI's own process group. Commands a CLI runs in their own session or process group (Claude Code's detached tool shells, Codex command sandboxes) and any descendant that calls `setsid` are not covered and can outlive the job.
- The 1 s SIGKILL escalation addresses the group by number, so it relies on that id not being reused within the second. `settleGroup` clears the escalation as soon as the CLI's group is empty; other commands keep it pending.
- Submodule contents are not inspected. Diffs pass `--ignore-submodules=all`, the untracked listing never enters a gitlink, and the server never runs Git inside a submodule, so changes there appear in neither the evidence nor the Files tab. A populated submodule only makes the comparison incomplete (re-review) and adds "Submodule contents not inspected" evidence. The re-review then uses the "without a complete unchanged-content proof" wording unless a change outside the submodule was observed.
- The `.git` pointer check covers only the worktree's own `.git` file. The CLIs run their own git in the worktree through it (for example Claude Code's startup `git status`), so a nested submodule gitfile that an earlier agent planted in an inherited worktree is not refused, and the next CLI's own git could follow it.
- A worktree whose `.git` file was rewritten fails its run, and every successor refuses to start in it. A successor refused this way never launched its CLI, so it keeps a `done` predecessor that records the worktree accepted. `remove_worktree` cannot remove it either: with a standalone agent gitdir, `retainedWorktree` refuses (403) because the common dir differs; with a linked one, `git worktree remove --force` fails Git's validation ("does not point back"). Remove it by hand after checking `git worktree list`.
- Claude provider runs load no MCP servers at all, including the founder's own user-level ones (`--strict-mcp-config` without `--mcp-config`).
- A task whose recorded path now leads through a symlink, or whose recorded registration no longer matches (for example, another worktree moved to that path with `git worktree move`), is refused by inherited runs, the Files tab and Remove worktree (the last two with 403). A worktree removed and re-added by hand at the same path usually gets the same registration back (Git takes the first free name of `worktrees/workspace`, `workspace1`, …), so that is not caught. Fix a refused task by hand: removing a planted symlink leaves a missing path, which Remove then only prunes and clears.
- Worktree removal re-checks the recorded path just before `git worktree remove`, but a process still running in `tmpdir()` can swap the path in the moment between that check and Git's own path resolution. The window is narrowed, not closed. `exactCwd` closes the equivalent window for a provider CLI's launch, but only on POSIX.
- Windows was not tested. The protection from executables in a child's cwd relies on libuv honouring `NoDefaultCurrentDirectoryInExePath`; the tests only check, by simulating `win32` on POSIX, that the variable is set in the server's and a child's environment. `exactCwd` is ignored on Windows, so there a worktree path swapped for a symlink before the CLI starts is followed.
- Codex was not verified. No `codex` binary was available when the Claude flags were added, so whether `codex exec --sandbox workspace-write` loads config, hooks or MCP servers that the repository supplies (for example a committed `.codex/` directory) is unchecked, and `RUN_ARGS.codex` is unchanged. Check it on a machine that has Codex before relying on parity with Claude.

**HTTP, dev and tooling**

- `dist/` and the default state dir are resolved against the cwd. Start the server from the repo root.
- `npm run dev` does not reload the API on change. Use `npm run dev:api` for watch mode, but tsx watch SIGKILLs a server that is still stopping (after 5 s, or at once on a repeated signal), as `scripts/dev.mjs` does after 3 s. Keep `start`, `preview`, `pilot` and the `dev.mjs` spawn on `node --import tsx`: the tsx CLI's signal relay SIGKILLs a server that is busy saving, or a pilot that is still stopping its provider job ([§7](#7-configuration-and-scripts)).
- Playwright overrides only `STARTUP_STATE_DIR`, not `STARTUP_PORT`. The spec hard-codes `:4174`, and Playwright waits only for `:5173`.
- Form limits come from `LIMITS` in `src/lib/limits.ts`, the same constants `validateAction` uses. Two checks run in JavaScript before sending, because an attribute cannot express them: the preview's UTF-8 byte size (`maxlength` counts UTF-16 units, while the server also caps bytes), and a template import's serialized request size against the 256 KiB body limit.

**Client**

- `render()` is an `innerHTML` swap. Escape everything, and keep the office host detach/reattach pattern intact.
- Never re-insert the preview iframe or one of its ancestors (with `appendChild`, `replaceWith` or `innerHTML` on an ancestor): it reloads and loses its in-page state. Changing the preview's markup nesting makes `swapAroundPreview()` fall back to a full swap, which also reloads it.
- Positional `workspace-control-<n>` ids can send `render()`'s own focus restoration to the wrong button when lists reorder during an unrelated update. Restoration after an action matches the control by `controlKey()` instead, so it does not have this problem.
- `main.ts` depends on exact markup strings: `<div class="mission-map-scroll">` and the first `<h3>` of the office inspector.
- Long unbroken text, such as a path in a task title or an 80-character teammate name, wraps only where `src/styles.css` sets `overflow-wrap: anywhere`: the mission inspector header (`h3`, `p`), `.agent-card h3`, `.agent-role`, `.agent-card .button`, `.workbench-summary p` and `.dependency-task strong`. A new element that shows such text needs the same rule, or it widens the page (the e2e suite checks this at 390 px and 1366 px).
- Server notices from `requestAction` are not auto-dismissed; they stay until dismissed or replaced. `requestAction` clears the toast timer, so an earlier toast's timer cannot remove one.
- `optionNeedsAnswer()` in `main.ts` hard-codes the engine's rule that `revise` needs an answer (`resolve_decision` in `server/engine.ts`). Change them together.
- Drafts are discarded on any mode change. A new kind of draft needs nothing more, but a draft that should survive a mode change cannot live in `drafts`.
- The workbench's removal control runs `worktreeRemovalBlocker`, and its confirmation `sharedWorktreeTasks`, with plain string comparison, while the server compares canonically. They agree only because providers record canonical paths, and `open()` and `remove_worktree` both canonicalize saved ones with `canonicalWorktreePath`.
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
| Why did a provider run fail before launching? | Early returns in `runProviderTask` (auth, commit, clean repo, an inherited path that leads through a symlink (`canonicalWorktreePath`), upstream identity through `registeredGitDir` and `upstreamGitDir`, the `.git` pointer check `namesGitDir`, an `onWorkspace` rejection, an abort just before launch), then `cwdChanged` from `runCommand`'s `exactCwd` (the worktree path was swapped before the CLI started) |
| Why does a task have "Interrupted provider job" evidence after a restart? | `open()` recovery and `jobWorkspaces` in `server/engine.ts`: the server stopped during that task's job before its result was saved. The task is paused, unless it was already dismissed or otherwise terminal |
| Why did a run fail with "Worktree Git identity changed"? | The post-run `.git` comparison in `runProviderTask` (`server/providers.ts`); see the rewritten-pointer entry in [§10](#10-gotchas-and-invariants) |
| Why is a file missing from the workbench? | `protectedPath`, `--exclude-standard`, `--ignore-submodules=all` (submodule contents never appear), the `MAX_FILES` cap and listing caps, the worktree registration checks (`retainedWorktree`, `registeredGitDir`) in `server/artifacts.ts` |
| Why can't a worktree be removed? | `worktreeRemovalBlocker` and `sharedWorktreeTasks` in `src/lib/worktrees.ts` (the message names the blocking tasks or the done prerequisite), then the `remove_worktree` case in `server/engine.ts` (job slot, repo, `taskMatchesRepo`), `retainedWorktree` (a recorded path through a symlink, another registration than the recorded `workspaceGitDir`) and `removeTaskWorktree` (including its missing-directory branch and the re-check before Git) |
| Why is a `startup-team-task-*` directory left in `tmpdir()`? | A retained worktree (removed only from the workbench), or what a failed add kept: `discardFailedAdd` in `server/providers.ts` and the run's "Failed worktree add left files" evidence |
| Why does a clipped document show code as prose? | `boundArtifact` in `server/engine.ts` (an older marker has no reopened fence), `fenceToReopen` and `FENCE_LINE` in `src/lib/code-fences.ts`, `renderDocument` in `src/main.ts` |
| Why was an inspection refused or discarded? | `scan()` and the `connect_repo`/`inspect_repo` re-checks in `dispatch`, then the `inspecting` flag and error handler in `tick()` |
| Why didn't the UI update? | The SSE handlers in `connect()` at the bottom of `src/main.ts` (and its reconnect backoff), replay mode, `swapAroundPreview()`, the office `update()` signature |

---

## 12. Related docs

- [README.md](../README.md): what the product does, how to run it, and the development checks.
- [WORKSPACE_VIEWS.md](WORKSPACE_VIEWS.md): user-facing meaning of the mission map, handoffs, workbench, preview, office and timeline.
- [LOCAL_PILOT.md](LOCAL_PILOT.md): operator guide for `npm run pilot`.
- [FOUNDER_WORKFLOW.md](FOUNDER_WORKFLOW.md) and [AI_STARTUP_VISION.md](AI_STARTUP_VISION.md): hypothetical scenarios and vision. They are **not** specifications of current behaviour.
- [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md): Three.js and OrbitControls license.
