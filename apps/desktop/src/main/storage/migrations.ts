import type { Client } from "@libsql/client";
import { BASELINE_VERSION, toBaseline } from "./baseline";
import { writePreMigrationBackup } from "./migrationBackup";

export { BASELINE_VERSION } from "./baseline";

/**
 * How the database's shape moves forward: in order, each step once, each remembered by the version
 * it brought (`PRAGMA user_version`). A database is opened by bringing it to the baseline and then
 * running every step newer than its version, each in one transaction together with its stamp — so a
 * step that fails halfway leaves the database as it was, to be tried again next launch.
 *
 * Rules that keep this trustworthy across releases:
 * - `toBaseline` is frozen; every later change is a new step (see `baseline.ts` for why).
 * - A released step is never edited or renumbered; a step may be corrected before it has ever
 *   shipped, which is noted in its name.
 * - `schema.sql` is the fresh-install shape and is kept equal to the result of the last step; a
 *   fresh database is stamped `LATEST_VERSION` directly instead of replaying history. Exception,
 *   by Owner order: `threads.rhythm_id` exists only in schema.sql and in databases that received
 *   the manual cleanup (the one real database on this machine); no migration step adds it.
 * - Data migrations are ordinary SQL (`UPDATE`/`INSERT`) inside the step, in the same transaction.
 * - A database newer than this build is refused, never downgraded; a pre-step copy is kept so any
 *   surprise can be undone by hand.
 */

export interface Migration {
  readonly version: number;
  /** What it did, for whoever finds a database stopped at the version before it. */
  readonly name: string;
  /** The statements, run between one BEGIN IMMEDIATE and one COMMIT that also stamps the version. */
  readonly statements: readonly string[];
}

/** The steps after the baseline, oldest first. Append; never reorder or edit a released one. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 2,
    name: "partner_jobs.runtime names any runtime; which ones exist is the presets' to say, not the table's",
    statements: [
      `CREATE TABLE partner_jobs_v3 (
        id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cwd TEXT NOT NULL,
        external_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'needs_user')),
        result_summary TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        token_usage_json TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      )`,
      "INSERT INTO partner_jobs_v3 SELECT * FROM partner_jobs",
      "DROP TABLE partner_jobs",
      "ALTER TABLE partner_jobs_v3 RENAME TO partner_jobs",
      "CREATE INDEX IF NOT EXISTS idx_partner_jobs_status_cwd ON partner_jobs(status, cwd)",
      "CREATE INDEX IF NOT EXISTS idx_partner_jobs_parent ON partner_jobs(parent_thread_id, created_at DESC)",
    ],
  },
  {
    version: 3,
    name: "action_audit.status records pre-dispatch pending and ambiguous unknown outward outcomes so timeouts/crashes never replay blindly",
    statements: [
      `CREATE TABLE action_audit_v2 (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        approval_id TEXT,
        thread_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        target_summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'failed', 'unknown')),
        external_receipt_json TEXT,
        created_at TEXT NOT NULL
      )`,
      "INSERT INTO action_audit_v2 SELECT id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, external_receipt_json, created_at FROM action_audit",
      "DROP TABLE action_audit",
      "ALTER TABLE action_audit_v2 RENAME TO action_audit",
      "CREATE INDEX IF NOT EXISTS idx_action_audit_status_created ON action_audit(status, created_at DESC)",
    ],
  },
  {
    version: 4,
    name: "rhythms carry IANA timezone, timeout, optional model override, running_since, last_status, last_thread_id; run_telemetry carries rhythm_id and goal_id",
    statements: [
      "ALTER TABLE rhythms ADD COLUMN timezone TEXT",
      "ALTER TABLE rhythms ADD COLUMN timeout_minutes INTEGER",
      "ALTER TABLE rhythms ADD COLUMN model_json TEXT",
      "ALTER TABLE rhythms ADD COLUMN running_since TEXT",
      "ALTER TABLE rhythms ADD COLUMN last_status TEXT",
      "ALTER TABLE rhythms ADD COLUMN last_thread_id TEXT",
      "ALTER TABLE run_telemetry ADD COLUMN rhythm_id TEXT",
      "ALTER TABLE run_telemetry ADD COLUMN goal_id TEXT",
    ],
  },
  {
    version: 5,
    name: "threads carry every authorized directory; workspace_path stays the primary one, and old rows read as a one-directory list",
    statements: ["ALTER TABLE threads ADD COLUMN workspace_paths_json TEXT"],
  },
  {
    version: 6,
    name: "rhythms may run as the host: partner_id is nullable and action_json says what an action rhythm does",
    statements: [
      `CREATE TABLE rhythms_v2 (
        id TEXT PRIMARY KEY,
        goal_id TEXT,
        partner_id TEXT,
        title TEXT NOT NULL,
        cron_expr TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        next_run_at TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        dedupe_key TEXT NOT NULL,
        timezone TEXT,
        timeout_minutes INTEGER,
        model_json TEXT,
        running_since TEXT,
        last_status TEXT,
        last_thread_id TEXT,
        action_json TEXT
      )`,
      `INSERT INTO rhythms_v2 (
        id, goal_id, partner_id, title, cron_expr, prompt, enabled, last_run_at, next_run_at,
        consecutive_failures, last_error, dedupe_key, timezone, timeout_minutes, model_json,
        running_since, last_status, last_thread_id, action_json
      )
      SELECT
        id, goal_id, partner_id, title, cron_expr, prompt, enabled, last_run_at, next_run_at,
        consecutive_failures, last_error, dedupe_key, timezone, timeout_minutes, model_json,
        running_since, last_status, last_thread_id, NULL
      FROM rhythms`,
      "DROP TABLE rhythms",
      "ALTER TABLE rhythms_v2 RENAME TO rhythms",
      "CREATE INDEX IF NOT EXISTS idx_rhythms_enabled_next ON rhythms(enabled, next_run_at)",
    ],
  },
  {
    version: 7,
    name: "run_telemetry carries live running/interrupted lifecycle state and cost_usd; artifacts table indexes produced deliverables (corrected before shipping: repairs baseline columns a stamped v6 database may lack)",
    statements: [
      // Steps 7-9 were written while databases were already stamped v6, and the baseline added
      // `browser_json` after those stamps — so a v6 database can lack it (and, earlier still,
      // blocked/rejected). Each ALTER is skipped when the column is already there.
      "ALTER TABLE run_telemetry ADD COLUMN blocked_tool_calls INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE run_telemetry ADD COLUMN rejected_tool_calls INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE run_telemetry ADD COLUMN browser_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE run_telemetry ADD COLUMN rhythm_id TEXT",
      "ALTER TABLE run_telemetry ADD COLUMN goal_id TEXT",
      `CREATE TABLE run_telemetry_v3 (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        trigger_source TEXT NOT NULL CHECK (trigger_source IN ('user', 'rhythm', 'worker_callback', 'inbox', 'partner_job')),
        rhythm_id TEXT,
        goal_id TEXT,
        model_id TEXT NOT NULL,
        start_context_tokens INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_errors INTEGER NOT NULL DEFAULT 0,
        blocked_tool_calls INTEGER NOT NULL DEFAULT 0,
        rejected_tool_calls INTEGER NOT NULL DEFAULT 0,
        error_breakdown_json TEXT NOT NULL DEFAULT '{}',
        browser_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        turn_id TEXT,
        started_at TEXT,
        finished_at TEXT,
        last_step_summary TEXT,
        cost_usd REAL NOT NULL DEFAULT 0
      )`,
      `INSERT INTO run_telemetry_v3 (
        id, thread_id, partner_id, trigger_source, rhythm_id, goal_id, model_id,
        start_context_tokens, total_input_tokens, total_output_tokens,
        tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls,
        error_breakdown_json, browser_json, status, duration_ms, created_at,
        turn_id, started_at, finished_at, last_step_summary, cost_usd
      )
      SELECT
        id, thread_id, partner_id, trigger_source, rhythm_id, goal_id, model_id,
        start_context_tokens, total_input_tokens, total_output_tokens,
        tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls,
        error_breakdown_json, browser_json, status, duration_ms, created_at,
        NULL, NULL, NULL, NULL, 0
      FROM run_telemetry`,
      "DROP TABLE run_telemetry",
      "ALTER TABLE run_telemetry_v3 RENAME TO run_telemetry",
      "CREATE INDEX IF NOT EXISTS idx_run_telemetry_created ON run_telemetry(created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_run_telemetry_status ON run_telemetry(status, created_at DESC)",
      `CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        thread_id TEXT NOT NULL,
        goal_id TEXT,
        partner_job_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('file', 'url', 'report', 'code_diff', 'attachment')),
        title TEXT NOT NULL,
        location TEXT NOT NULL,
        mime_type TEXT,
        size_bytes INTEGER,
        producer TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'produced' CHECK (status IN ('produced', 'verified', 'superseded', 'missing')),
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_artifacts_thread_created ON artifacts(thread_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_goal_created ON artifacts(goal_id, created_at DESC)",
    ],
  },
  {
    version: 8,
    name: "lightweight tasks coordination table for multi-day goal progress, blockers, and next actions",
    statements: [
      `CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        goal_id TEXT,
        parent_task_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'waiting', 'blocked', 'done', 'cancelled')),
        priority INTEGER NOT NULL DEFAULT 2,
        blocked_reason TEXT,
        next_action TEXT,
        thread_id TEXT,
        partner_job_id TEXT,
        due_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      )`,
      "CREATE INDEX IF NOT EXISTS idx_tasks_goal_status ON tasks(goal_id, status, priority ASC, updated_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks(status, updated_at DESC)",
    ],
  },
  {
    version: 9,
    name: "task work contract and run association",
    statements: [
      "ALTER TABLE tasks ADD COLUMN description TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE tasks ADD COLUMN boundaries TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE tasks ADD COLUMN acceptance_criteria TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE tasks ADD COLUMN progress_summary TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE run_telemetry ADD COLUMN task_id TEXT",
      "CREATE INDEX IF NOT EXISTS idx_run_telemetry_task_created ON run_telemetry(task_id, created_at DESC)",
    ],
  },
  {
    version: 10,
    name: "task completion provenance and action audit verification records",
    statements: [
      "ALTER TABLE tasks ADD COLUMN completed_by TEXT",
      "ALTER TABLE tasks ADD COLUMN completion_note TEXT",
      "ALTER TABLE action_audit ADD COLUMN verification_json TEXT",
      "ALTER TABLE action_audit ADD COLUMN verified_at TEXT",
      "CREATE INDEX IF NOT EXISTS idx_inbox_status_created_id ON inbox_items(status, created_at DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_action_audit_created_id ON action_audit(created_at DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_tasks_updated_id ON tasks(updated_at DESC, id)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_created_id ON artifacts(created_at DESC, id DESC)",
    ],
  },
  {
    version: 11,
    name: "owner-authorized bounded task execution",
    statements: ["ALTER TABLE tasks ADD COLUMN autonomy_json TEXT"],
  },
  {
    version: 12,
    name: "goal definition writer provenance",
    statements: ["ALTER TABLE goals ADD COLUMN definition_sources_json TEXT NOT NULL DEFAULT '{}'"],
  },
  {
    version: 13,
    name: "rhythm session isolation mode",
    statements: ["ALTER TABLE rhythms ADD COLUMN session_mode TEXT"],
  },
  {
    version: 14,
    name: "open artifacts.kind for extensible deliverable classifications while preserving system status CHECK",
    statements: [
      `CREATE TABLE artifacts_v2 (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        thread_id TEXT NOT NULL,
        goal_id TEXT,
        partner_job_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        location TEXT NOT NULL,
        mime_type TEXT,
        size_bytes INTEGER,
        producer TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'produced' CHECK (status IN ('produced', 'verified', 'superseded', 'missing')),
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
      `INSERT INTO artifacts_v2 (
        id, run_id, thread_id, goal_id, partner_job_id,
        kind, title, location, mime_type, size_bytes,
        producer, status, summary, created_at
      )
      SELECT
        id, run_id, thread_id, goal_id, partner_job_id,
        kind, title, location, mime_type, size_bytes,
        producer, status, summary, created_at
      FROM artifacts`,
      "DROP TABLE artifacts",
      "ALTER TABLE artifacts_v2 RENAME TO artifacts",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_thread_created ON artifacts(thread_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_goal_created ON artifacts(goal_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_created_id ON artifacts(created_at DESC, id DESC)",
    ],
  },
  {
    version: 15,
    name: "artifacts carry task_id association and archived lifecycle status",
    statements: [
      `CREATE TABLE artifacts_v3 (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        thread_id TEXT NOT NULL,
        goal_id TEXT,
        task_id TEXT,
        partner_job_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        location TEXT NOT NULL,
        mime_type TEXT,
        size_bytes INTEGER,
        producer TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'produced' CHECK (status IN ('produced', 'verified', 'superseded', 'missing', 'archived')),
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
      `INSERT INTO artifacts_v3 (
        id, run_id, thread_id, goal_id, task_id, partner_job_id,
        kind, title, location, mime_type, size_bytes,
        producer, status, summary, created_at
      )
      SELECT
        id, run_id, thread_id, goal_id, NULL, partner_job_id,
        kind, title, location, mime_type, size_bytes,
        producer, status, summary, created_at
      FROM artifacts`,
      "DROP TABLE artifacts",
      "ALTER TABLE artifacts_v3 RENAME TO artifacts",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_thread_created ON artifacts(thread_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_goal_created ON artifacts(goal_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_task_created ON artifacts(task_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_artifacts_created_id ON artifacts(created_at DESC, id DESC)",
    ],
  },
  {
    version: 16,
    name: "partner jobs persist explicit expected output, selected context refs and a versioned path-free dispatch manifest",
    statements: [
      "ALTER TABLE partner_jobs ADD COLUMN expected_output TEXT",
      "ALTER TABLE partner_jobs ADD COLUMN context_refs_json TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE partner_jobs ADD COLUMN dispatch_manifest_json TEXT",
    ],
  },
  {
    version: 17,
    name: "append-only partner job lifecycle events for external runtimes and recovery",
    statements: [
      `CREATE TABLE IF NOT EXISTS partner_job_events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        metadata_json TEXT,
        created_at TEXT NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_partner_job_events_job ON partner_job_events(job_id, created_at, id)",
    ],
  },
  {
    version: 18,
    name: "task collaboration snapshot and append-only event history for delegated acceptance",
    statements: [
      `CREATE TABLE IF NOT EXISTS task_collaboration (
        task_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        definition_version INTEGER NOT NULL CHECK (definition_version >= 1),
        phase TEXT NOT NULL CHECK (phase IN ('plan', 'execute', 'review', 'settle')),
        started_event_id TEXT,
        hold TEXT NOT NULL DEFAULT 'none' CHECK (hold IN ('none', 'paused', 'input', 'reconcile')),
        hold_reason TEXT,
        roles_json TEXT NOT NULL,
        criteria_json TEXT NOT NULL,
        active_job_id TEXT,
        delivery_event_id TEXT,
        verdict_event_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // One card, one in-flight delegation. A partial index keeps idle cards out of the constraint.
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_active_job ON task_collaboration(active_job_id) WHERE active_job_id IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_task_collaboration_hold ON task_collaboration(hold, task_id)",
      `CREATE TABLE IF NOT EXISTS task_collaboration_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 1),
        definition_version INTEGER NOT NULL CHECK (definition_version >= 1),
        kind TEXT NOT NULL CHECK (kind IN ('arrange', 'start', 'change', 'dispatch', 'receipt', 'delivery', 'verdict', 'pause', 'resume', 'reconcile', 'close', 'reopen')),
        actor_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        partner_job_id TEXT,
        related_event_id TEXT,
        payload_json TEXT NOT NULL,
        CHECK (kind NOT IN ('dispatch', 'receipt') OR partner_job_id IS NOT NULL)
      )`,
      // The card's history is strictly ordered, and every event bumps the snapshot revision once,
      // so the last seq always equals the snapshot revision.
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_task_seq ON task_collaboration_events(task_id, seq)",
      // Idempotency inside a card: same operation key replays to the stored result, a different
      // request behind the same key is refused before it writes.
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_task_operation ON task_collaboration_events(task_id, operation_id)",
      // A partner job is dispatched and received at most once, across every card.
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_dispatch_job ON task_collaboration_events(partner_job_id) WHERE kind = 'dispatch'",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_receipt_job ON task_collaboration_events(partner_job_id) WHERE kind = 'receipt'",
      "CREATE INDEX IF NOT EXISTS idx_task_collaboration_events_job_kind ON task_collaboration_events(partner_job_id, kind)",
    ],
  },
  {
    version: 19,
    name: "thread Pi session rotation lifecycle and archived session segments",
    statements: [
      "ALTER TABLE threads ADD COLUMN session_status TEXT NOT NULL DEFAULT 'ready' CHECK (session_status IN ('ready', 'rotating'))",
      "ALTER TABLE threads ADD COLUMN session_generation INTEGER NOT NULL DEFAULT 0 CHECK (session_generation >= 0)",
      `CREATE TABLE IF NOT EXISTS thread_session_segments (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        session_path TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        archived_at TEXT NOT NULL,
        UNIQUE(thread_id, generation)
      )`,
      "CREATE INDEX IF NOT EXISTS idx_thread_session_segments_thread_generation ON thread_session_segments(thread_id, generation)",
    ],
  },
  {
    version: 20,
    name: "dynamic task stages: stable step id, parent flow version, ordered stage snapshot and structured input references",
    statements: [
      "ALTER TABLE tasks ADD COLUMN step_id TEXT",
      "ALTER TABLE tasks ADD COLUMN flow_version INTEGER NOT NULL DEFAULT 1 CHECK (flow_version >= 1)",
      "ALTER TABLE tasks ADD COLUMN stages_json TEXT",
      "ALTER TABLE tasks ADD COLUMN input_refs_json TEXT",
      "CREATE INDEX IF NOT EXISTS idx_tasks_parent_step ON tasks(parent_task_id, step_id, created_at ASC)",
    ],
  },
  {
    version: 21,
    name: "decoupled tick triggers (rhythms target_ref/run_once/run_at) and task manual order, dependency relay, and task_dependencies",
    statements: [
      // Pure Tick extensions on rhythms: a trigger points to a resource (`task:` / `goal:` / `inbox_source:`)
      // and supports both recurring cron and one-shot (`run_once = 1`, `run_at`).
      "ALTER TABLE rhythms ADD COLUMN target_ref TEXT",
      "ALTER TABLE rhythms ADD COLUMN run_once INTEGER NOT NULL DEFAULT 0 CHECK (run_once IN (0, 1))",
      "ALTER TABLE rhythms ADD COLUMN run_at TEXT",
      "CREATE INDEX IF NOT EXISTS idx_rhythms_target_ref ON rhythms(target_ref) WHERE target_ref IS NOT NULL",
      // Pure Task extensions: manual execution order, dependency-relay state, and peer dependencies.
      "ALTER TABLE tasks ADD COLUMN sort_order REAL NOT NULL DEFAULT 0",
      "ALTER TABLE tasks ADD COLUMN start_mode TEXT NOT NULL DEFAULT 'manual' CHECK (start_mode IN ('manual', 'immediate', 'on_dependencies'))",
      "ALTER TABLE tasks ADD COLUMN trigger_state TEXT NOT NULL DEFAULT 'idle' CHECK (trigger_state IN ('idle', 'waiting_deps', 'pending_wake', 'triggered'))",
      "ALTER TABLE tasks ADD COLUMN trigger_key TEXT",
      "ALTER TABLE tasks ADD COLUMN last_triggered_at TEXT",
      `CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL,
        depends_on_task_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, depends_on_task_id),
        CHECK (task_id <> depends_on_task_id)
      )`,
      "CREATE INDEX IF NOT EXISTS idx_task_dependencies_dep ON task_dependencies(depends_on_task_id, task_id)",
      "CREATE INDEX IF NOT EXISTS idx_tasks_sort_order ON tasks(priority ASC, sort_order ASC, updated_at DESC, id ASC)",
      "CREATE INDEX IF NOT EXISTS idx_tasks_trigger_state ON tasks(trigger_state)",
    ],
  },
  {
    version: 22,
    name: "retire legacy single-task autonomy loop (drop tasks.autonomy_json)",
    statements: [
      "ALTER TABLE tasks DROP COLUMN autonomy_json",
    ],
  },
  {
    version: 23,
    name: "structured measurable goal progress (goals.progress_json)",
    statements: [
      "ALTER TABLE goals ADD COLUMN progress_json TEXT",
    ],
  },
  {
    version: 24,
    name: "persistent resource leases for workspace/worktree concurrency control (resource_leases)",
    statements: [
      `CREATE TABLE IF NOT EXISTS resource_leases (
        lease_token TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL,
        resource_kind TEXT NOT NULL CHECK (resource_kind IN ('workspace', 'worktree', 'pool', 'acp_session')),
        mode TEXT NOT NULL CHECK (mode IN ('shared_read', 'exclusive_write')),
        owner_kind TEXT NOT NULL CHECK (owner_kind IN ('partner_job', 'collaboration_job', 'rhythm', 'task_trigger')),
        owner_id TEXT NOT NULL,
        parent_thread_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('held', 'releasing', 'released', 'reconcile_required')),
        reconciliation_status TEXT NOT NULL DEFAULT 'none' CHECK (reconciliation_status IN ('none', 'pending', 'resolved')),
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_resource_leases_resource_state ON resource_leases(resource_id, state)",
      "CREATE INDEX IF NOT EXISTS idx_resource_leases_owner ON resource_leases(owner_kind, owner_id, state)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_leases_active_owner_resource ON resource_leases(owner_kind, owner_id, resource_id) WHERE state IN ('held', 'releasing', 'reconcile_required')",
    ],
  },
  {
    version: 25,
    name: "outward-action proposals for unattended runs (action_proposals) and rhythms.last_completed_at",
    statements: [
      `CREATE TABLE IF NOT EXISTS action_proposals (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        goal_id TEXT,
        rhythm_id TEXT,
        tool_name TEXT NOT NULL,
        action_summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        raw_input_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'executing', 'executed', 'denied', 'stale', 'failed')),
        revise_requested INTEGER NOT NULL DEFAULT 0 CHECK (revise_requested IN (0, 1)),
        note TEXT,
        approval_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        executed_at TEXT
      )`,
      "CREATE INDEX IF NOT EXISTS idx_action_proposals_thread_status ON action_proposals(thread_id, status, created_at ASC)",
      // One live proposal per conversation, tool and arguments: a run that offers the same call
      // twice joins the proposal already waiting instead of putting a second card in front of the person.
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_action_proposals_live_digest ON action_proposals(thread_id, tool_name, input_digest) WHERE status IN ('pending', 'approved', 'executing')",
      "CREATE INDEX IF NOT EXISTS idx_action_proposals_approval ON action_proposals(approval_id) WHERE approval_id IS NOT NULL",
      "ALTER TABLE rhythms ADD COLUMN last_completed_at TEXT",
    ],
  },
  {
    version: 26,
    name: "host-direct dispatch directory ownership (tasks.execution_cwd) and background system threads (threads.system_kind)",
    statements: [
      "ALTER TABLE tasks ADD COLUMN execution_cwd TEXT",
      "ALTER TABLE threads ADD COLUMN system_kind TEXT",
    ],
  },
  {
    version: 27,
    name: "allow room turns to hold workspace leases",
    statements: [
      "ALTER TABLE resource_leases RENAME TO resource_leases_v26",
      `CREATE TABLE IF NOT EXISTS resource_leases (
  lease_token TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('workspace', 'worktree', 'pool', 'acp_session')),
  mode TEXT NOT NULL CHECK (mode IN ('shared_read', 'exclusive_write')),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('partner_job', 'collaboration_job', 'rhythm', 'task_trigger', 'room_turn')),
  owner_id TEXT NOT NULL,
  parent_thread_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('held', 'releasing', 'released', 'reconcile_required')),
  reconciliation_status TEXT NOT NULL DEFAULT 'none' CHECK (reconciliation_status IN ('none', 'pending', 'resolved')),
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
      "INSERT INTO resource_leases SELECT * FROM resource_leases_v26",
      "DROP TABLE resource_leases_v26",
      "CREATE INDEX IF NOT EXISTS idx_resource_leases_resource_state ON resource_leases(resource_id, state)",
      "CREATE INDEX IF NOT EXISTS idx_resource_leases_owner ON resource_leases(owner_kind, owner_id, state)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_leases_active_owner_resource ON resource_leases(owner_kind, owner_id, resource_id) WHERE state IN ('held', 'releasing', 'reconcile_required')",
    ],
  },
  {
    version: 28,
    name: "durable goal working state",
    statements: ["ALTER TABLE goals ADD COLUMN working_state_json TEXT"],
  },
];

/** The newest shape this build knows; a fresh database is stamped with it directly. */
export const LATEST_VERSION: number = MIGRATIONS.at(-1)?.version ?? BASELINE_VERSION;

export interface MigrationOptions {
  /** When given, a consistent copy of the file is written beside it before any step runs. */
  readonly databasePath?: string;
  /**
   * Creates missing tables before the baseline. It receives the columns that the still-pending
   * migrations will ADD COLUMN, so a table it creates can be shaped for THIS database's version —
   * a released `INSERT … SELECT *` rebuild assumes the table's shape matches its own step, which
   * a newest-shape creation would break.
   */
  readonly ensureTables?: (pendingAddedColumns: ReadonlyMap<string, readonly string[]>) => Promise<unknown>;
  /** How many pre-migration copies to keep beside the database. Defaults to five. */
  readonly keepBackups?: number;
}

export interface MigrationResult {
  readonly from: number;
  readonly to: number;
  /** The copy taken before the first step ran, if a database path was given and steps were pending. */
  readonly backupPath: string | null;
}

export function newerDatabaseMessage(from: number, latest: number = LATEST_VERSION): string {
  return `这份数据库已经被更新版本的 Jinn 升级过（数据库版本 ${from}，当前应用最高支持 ${latest}）。请更新应用后再打开。当前数据库没有被修改。`;
}

async function userVersion(client: Client): Promise<number> {
  return Number((await client.execute("PRAGMA user_version")).rows[0]?.user_version ?? 0);
}

async function columnNames(client: Client, table: string): Promise<Set<string>> {
  const info = await client.execute(`PRAGMA table_info(${table})`);
  return new Set(info.rows.map((row) => String(row.name)));
}

const ADD_COLUMN_SQL = /^ALTER\s+TABLE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+ADD\s+COLUMN\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/iu;
const DROP_COLUMN_SQL = /^ALTER\s+TABLE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+DROP\s+COLUMN\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/iu;

/**
 * Columns that migrations NEWER than `fromVersion` will ADD COLUMN, per table. A table created
 * for this database's current version must not carry them yet — its own step adds them in turn.
 */
export function pendingAddedColumns(fromVersion: number): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (const migration of MIGRATIONS) {
    if (migration.version <= fromVersion) continue;
    for (const statement of migration.statements) {
      const match = statement.trim().match(ADD_COLUMN_SQL);
      if (!match) continue;
      const list = map.get(match[1]!) ?? [];
      if (!list.includes(match[2]!)) list.push(match[2]!);
      map.set(match[1]!, list);
    }
  }
  return map;
}

async function runnableStatements(client: Client, statements: readonly string[]): Promise<readonly string[]> {
  const columnsCache = new Map<string, Set<string>>();
  const runnable: string[] = [];
  for (const statement of statements) {
    const trimmed = statement.trim();
    const addMatch = trimmed.match(ADD_COLUMN_SQL);
    if (addMatch) {
      const table = addMatch[1]!;
      const column = addMatch[2]!;
      let existing = columnsCache.get(table);
      if (!existing) {
        existing = await columnNames(client, table);
        columnsCache.set(table, existing);
      }
      if (existing.has(column)) continue;
      existing.add(column);
    }
    const dropMatch = trimmed.match(DROP_COLUMN_SQL);
    if (dropMatch) {
      const table = dropMatch[1]!;
      const column = dropMatch[2]!;
      let existing = columnsCache.get(table);
      if (!existing) {
        existing = await columnNames(client, table);
        columnsCache.set(table, existing);
      }
      if (!existing.has(column)) continue;
      existing.delete(column);
    }
    runnable.push(statement);
  }
  return runnable;
}

/** Brings the database to the newest version; safe to call on every open. */
export async function migrateDatabase(client: Client, options: MigrationOptions = {}): Promise<MigrationResult> {
  const from = await userVersion(client);
  if (from > LATEST_VERSION) throw new Error(newerDatabaseMessage(from));
  if (from === LATEST_VERSION) return { from, to: from, backupPath: null };

  const backupPath = options.databasePath
    ? await writePreMigrationBackup(client, options.databasePath, from, LATEST_VERSION, options.keepBackups)
    : null;
  // An unversioned database may predate a whole table; the baseline changes tables, so they must exist —
  // shaped for this database's version, not the newest one.
  await options.ensureTables?.(pendingAddedColumns(from));

  let version = from;
  if (version < BASELINE_VERSION) {
    try {
      await toBaseline(client);
    } catch (error) {
      throw new Error(`数据库基线整理没有完成：${String(error)}${backupHint(backupPath)}`);
    }
    version = BASELINE_VERSION;
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= version) continue;
    try {
      const statements = await runnableStatements(client, migration.statements);
      // One script, in one call: in libsql a `PRAGMA user_version` written on its own ends the
      // transaction around it, so the stamp travels with the statements, inside their BEGIN/COMMIT.
      await client.executeMultiple(
        ["BEGIN IMMEDIATE;", ...statements.map((statement) => `${statement.replace(/;\s*$/, "")};`), `PRAGMA user_version = ${migration.version};`, "COMMIT;"].join("\n"),
      );
    } catch (error) {
      await client.execute("ROLLBACK").catch(() => undefined);
      throw new Error(`数据库迁移第 ${migration.version} 步（${migration.name}）没有完成，已原样退回，下次启动再试：${String(error)}${backupHint(backupPath)}`);
    }
    version = migration.version;
  }
  if (version === from) return { from, to: version, backupPath };
  if (from < BASELINE_VERSION) await client.execute(`PRAGMA user_version = ${version}`);
  return { from, to: version, backupPath };
}

function backupHint(backupPath: string | null): string {
  return backupPath ? `。升级前的数据库副本：${backupPath}` : "";
}
