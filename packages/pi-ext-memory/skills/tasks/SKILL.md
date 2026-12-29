---
name: jinn-tasks
description: Orchestrate multi-step task workflows in ONE atomic call (`action=plan` with local keys, stages, parallel subtasks, dependencies, partner roles, acceptance criteria, and tick schedules) and drive collaborated Task relays end to end.
---

# Task Workbench & Collaboration (`@jinn/pi-ext-memory`)

Tasks are persistent, self-contained work units; Ticks (`rhythm_manage`) are pure time triggers; Goals (`goal_manage`) hold long-term objectives and boundaries.

## 1. Compiling a multi-step checklist or workflow in ONE turn (`task_plan action=plan`)
When the user asks for a multi-step workflow, parallel orchestration, or structured plan (or confirms "开始执行"):
1. If any step needs external partners, check enabled partner IDs already shown in session context (call `partner_list` only if unlisted or needing full config/health check).
2. Activate `task_plan` via `tool_search` and call `task_plan(action="plan", ...)` **once** with caller-chosen local keys (`key`):
   - **Stages + parallel siblings**: pass `planParent` (with `stages: ["设计", "并行开发", "验收"]`) or `parentTaskId` + `planStages`, and set `stage: "<label>"` on each subtask. Tasks in the same stage run in parallel; finishing all required members unlocks the next stage automatically.
   - **Peer dependencies (zero ID round-trips)**: set `dependsOn: ["step-1", "step-2"]` using local `key`s from the same plan (or existing `tsk-...` IDs). The host validates the full DAG for cycles before writing a single row and maps every key to its real `tsk-...` ID.
   - **Execution order & start mode**: plan order becomes manual `sortOrder` (`1000, 2000, ...`); adjust later via `task_plan(action="reorder")`.
     - `startMode="immediate"`: creation persists `pending_wake`, and the locked 10-second resident system Tick picks it up automatically (no extra start call needed).
     - `startMode="on_dependencies"` (default whenever `dependsOn` is set): waits in `waiting_deps` until every upstream task is `done`, then auto-relays with upstream deliverables and conclusions.
     - `startMode="manual"`: stays in backlog until started (`task_update(action="start_now")` or user click).
   - **Partner roles & acceptance**: add inline `collaboration: { executorPartnerId, reviewerPartnerId | reviewerIsUser | reviewFree, criteria, startNow }` on any item that needs external partner delegation.
   - **Time triggers**: add inline `schedule: { cronExpr | (runOnce:true, runAt), timezone }` (or bind later via `rhythm_manage(targetRef="task:<id>")`).

## 2. Inspecting full task state (`task_read`)
- `task_read(action="list")` returns compact summaries (supports `sortBy: "default" | "priority" | "updated" | "created" | "due"` and `nextCursor`).
- `task_read(action="get", id)` returns the full task **plus** `dependencies`, `dependents`, bound `schedule` (Tick), and `collaboration` card. Read on demand instead of assuming.
- `task_read(action="card", id)` and `task_read(action="history", id)` inspect live collaboration revision/phase and audit history.

## 3. Ordinary vs Collaborated Task Completion & Relay (in order)
- **Ordinary task (no collaboration card)**: finish with `task_update(action="complete", id, completionNote)` — do NOT mix `completionNote` into a non-done `upsert`, and do NOT pass `completedNote`.
- **Collaborated task**: activate `task_collaborate` via `tool_search` and follow the single-card relay below (**never** set `status="running"` via `task_update` before `arrange`; `pause`/`start`/`delivery`/`request_review`/`settle` only work after `arrange`):
1. **Arrange** (`task_collaborate(action="arrange", id, operationId, executorPartnerId, ...)` or inline in `task_plan`): bind an idle pending Task + executor partner + acceptance mode (`reviewerPartnerId`, `reviewerIsUser:true`, or `reviewFree:true`) and checkable `criteria`.
2. **Start** (`task_collaborate(action="start")`): moves the card to `execute` and opens the single dispatch slot.
3. **Execute**: `partner_delegate` with `collaboration:{taskId, expectedRevision, operationId}` (asynchronous — host notifies this conversation on completion; use `partner_status(jobId)` for live progress).
4. **Deliver** (`task_collaborate(action="delivery")`): register every real file (`purpose`, `ref`, `absPath`) or text item; the host hashes and stores the manifest.
5. **Review** (only when card has a reviewer): `task_collaborate(action="request_review")` → dispatch review round (`partner_delegate` with reviewer partner id; host injects the read-only acceptance contract) or hand off to the user when `reviewerIsUser`.
6. **Apply Verdict** (`task_collaborate(action="apply_verdict", id, jobId)`): host reads the reviewer's stored FULL answer from the archive and judges it — never paste a verdict.
7. **Settle** (`task_collaborate(action="settle", id, expectedRevision, operationId, completionNote)`, plus parent's `expectedFlowVersion` when on a parent stage): re-verifies delivered files and completes the task.

## 4. Goal, Resource Linking & Deletion
- **Goal binding**: pass `goalId` on `task_plan` / `task_update`; do not invent a second goal-ownership table.
- **Hierarchy & stages**: use `parentTaskId` and `task_plan(action="update_stages" | "move_stage")` under `expectedFlowVersion` CAS.
- **Input materials**: pass `inputRefs` (`kind:target` refs + provenance metadata) via `task_plan(action="update_input_refs")`; never stuff file bodies into task fields.
- **Observation**: use `task_read(action="card" | "history")` for card state and `partner_status(jobId)` for live job progress (never sleep or shell-poll).
- **Permanent deletion**: load `task_delete` via `tool_search` and pass exact `id` after verifying with `task_read(action="get")`.

## Discipline
- **Every collaboration write except `apply_verdict` names a fresh non-empty `operationId` (and `expectedRevision` after `arrange`).** Re-read (`task_read(action="card")`) on conflict.
- **Stage/ref writes (`update_stages`/`move_stage`/`update_input_refs`) carry `expectedFlowVersion` CAS.**
- **One in-flight delegation per card; unknown outcome (`reconcile` hold) never re-dispatches blindly.**
- **Receipt is not acceptance.** Only a verdict (or review-free settle gates) completes a collaborated task.
