-- The shape a v6 database was actually found with in the field: user_version 6, yet run_telemetry
-- lacks the baseline browser_json column because baseline steps were added after the stamp.
-- Opening this fixture must migrate it to LATEST without losing rows.
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  goal_id TEXT,
  workspace_path TEXT,
  pi_session_path TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('waiting', 'active', 'idle', 'archived')),
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
, workspace_paths_json TEXT);
CREATE INDEX idx_threads_state_updated ON threads(state, pinned DESC, updated_at DESC);
CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  success_criteria TEXT NOT NULL,
  boundaries TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'achieved', 'archived')),
  workspace_path TEXT,
  thread_id TEXT NOT NULL,
  assets_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_goals_status_updated ON goals(status, updated_at DESC);
CREATE TABLE inbox_items (
  id TEXT PRIMARY KEY,
  source_extension_id TEXT NOT NULL,
  external_id TEXT UNIQUE,
  title TEXT NOT NULL,
  parts_json TEXT NOT NULL,
  snapshot_text TEXT,
  snapshot_status TEXT NOT NULL DEFAULT 'none' CHECK (snapshot_status IN ('none', 'ok', 'partial', 'failed')),
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'processed', 'archived')),
  thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_inbox_status_created ON inbox_items(status, created_at DESC);
CREATE TABLE extension_cursors (
  extension_id TEXT NOT NULL,
  cursor_key TEXT NOT NULL,
  cursor_value TEXT NOT NULL,
  watched_refs_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (extension_id, cursor_key)
);
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
, destructive INTEGER NOT NULL DEFAULT 0);
CREATE INDEX idx_approvals_status_created ON approvals(status, created_at ASC);
CREATE INDEX idx_approvals_thread_status ON approvals(thread_id, status);
CREATE UNIQUE INDEX idx_inbox_source_external ON inbox_items(source_extension_id, external_id) WHERE external_id IS NOT NULL;
CREATE TABLE "run_telemetry" (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        trigger_source TEXT NOT NULL CHECK (trigger_source IN ('user', 'rhythm', 'worker_callback', 'inbox', 'partner_job')),
        model_id TEXT NOT NULL,
        start_context_tokens INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_errors INTEGER NOT NULL DEFAULT 0,
        error_breakdown_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'cancelled')),
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      , blocked_tool_calls INTEGER NOT NULL DEFAULT 0, rejected_tool_calls INTEGER NOT NULL DEFAULT 0, rhythm_id TEXT, goal_id TEXT);
CREATE INDEX idx_run_telemetry_created ON run_telemetry(created_at DESC);
CREATE TABLE "partner_jobs" (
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
      );
CREATE INDEX idx_partner_jobs_status_cwd ON partner_jobs(status, cwd);
CREATE INDEX idx_partner_jobs_parent ON partner_jobs(parent_thread_id, created_at DESC);
CREATE TABLE "action_audit" (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        approval_id TEXT,
        thread_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        target_summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'failed', 'unknown')),
        external_receipt_json TEXT,
        created_at TEXT NOT NULL
      );
CREATE INDEX idx_action_audit_status_created ON action_audit(status, created_at DESC);
CREATE TABLE "rhythms" (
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
      );
CREATE INDEX idx_rhythms_enabled_next ON rhythms(enabled, next_run_at);
CREATE INDEX idx_run_telemetry_status ON run_telemetry(status, created_at DESC);
CREATE TABLE artifacts (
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
);
CREATE INDEX idx_artifacts_thread_created ON artifacts(thread_id, created_at DESC);
CREATE INDEX idx_artifacts_goal_created ON artifacts(goal_id, created_at DESC);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  goal_id TEXT,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  boundaries TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  progress_summary TEXT NOT NULL DEFAULT '',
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
);
CREATE INDEX idx_tasks_goal_status ON tasks(goal_id, status, priority ASC, updated_at DESC);
CREATE INDEX idx_tasks_status_updated ON tasks(status, updated_at DESC);
PRAGMA user_version = 6;

-- The rhythm-lane cleanup was applied by hand to the only real database (no migration exists in
-- the repository); databases modeled by this fixture carry the same manual fix.
ALTER TABLE threads ADD COLUMN rhythm_id TEXT;
CREATE INDEX IF NOT EXISTS idx_threads_rhythm_id ON threads(rhythm_id) WHERE rhythm_id IS NOT NULL;
