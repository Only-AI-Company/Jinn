-- Jinn v2 Canonical Transactional Schema (generic transactional tables only;
-- the authoritative table list is CANONICAL_TABLE_NAMES in database.ts)
--
-- Storage discipline:
--   - Small configs & memory/skills live in ~/.jinn/ human-readable files
--   - Secrets live in macOS Keychain via Electron safeStorage
--   - Full message trees live in Pi 1.8.0 native JSONL (~/.jinn/sessions/)
--   - Binary/spill outputs (>16KB) live in ~/.jinn/blobs/
--   - SQLite holds ONLY continuously accumulating transactional state.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  goal_id TEXT,
  rhythm_id TEXT,
  workspace_path TEXT,
  workspace_paths_json TEXT,
  pi_session_path TEXT NOT NULL,
  session_status TEXT NOT NULL DEFAULT 'ready' CHECK (session_status IN ('ready', 'rotating')),
  session_generation INTEGER NOT NULL DEFAULT 0 CHECK (session_generation >= 0),
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('waiting', 'active', 'idle', 'archived')),
  pinned INTEGER NOT NULL DEFAULT 0,
  system_kind TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_state_updated ON threads(state, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_rhythm_id ON threads(rhythm_id) WHERE rhythm_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS thread_session_segments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  session_path TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  archived_at TEXT NOT NULL,
  UNIQUE(thread_id, generation)
);
CREATE INDEX IF NOT EXISTS idx_thread_session_segments_thread_generation ON thread_session_segments(thread_id, generation);

CREATE TABLE IF NOT EXISTS goals (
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
  definition_sources_json TEXT NOT NULL DEFAULT '{}',
  progress_json TEXT,
  working_state_json TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goals_status_updated ON goals(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS rhythms (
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
  action_json TEXT,
  session_mode TEXT,
  target_ref TEXT,
  run_once INTEGER NOT NULL DEFAULT 0 CHECK (run_once IN (0, 1)),
  run_at TEXT,
  last_completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rhythms_enabled_next ON rhythms(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_rhythms_target_ref ON rhythms(target_ref) WHERE target_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  source_extension_id TEXT NOT NULL,
  external_id TEXT,
  title TEXT NOT NULL,
  parts_json TEXT NOT NULL,
  snapshot_text TEXT,
  snapshot_status TEXT NOT NULL DEFAULT 'none' CHECK (snapshot_status IN ('none', 'ok', 'partial', 'failed')),
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'processed', 'archived')),
  thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_status_created ON inbox_items(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_status_created_id ON inbox_items(status, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_source_external ON inbox_items(source_extension_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS extension_cursors (
  extension_id TEXT NOT NULL,
  cursor_key TEXT NOT NULL,
  cursor_value TEXT NOT NULL,
  watched_refs_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (extension_id, cursor_key)
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  destructive INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approvals(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_approvals_thread_status ON approvals(thread_id, status);

CREATE TABLE IF NOT EXISTS action_audit (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  approval_id TEXT,
  thread_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target_summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'failed', 'unknown')),
  external_receipt_json TEXT,
  created_at TEXT NOT NULL,
  verification_json TEXT,
  verified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_action_audit_status_created ON action_audit(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_audit_created_id ON action_audit(created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS partner_jobs (
  id TEXT PRIMARY KEY,
  parent_thread_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL,
  expected_output TEXT,
  context_refs_json TEXT NOT NULL DEFAULT '[]',
  dispatch_manifest_json TEXT,
  external_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'needs_user')),
  result_summary TEXT,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  token_usage_json TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_partner_jobs_status_cwd ON partner_jobs(status, cwd);
CREATE INDEX IF NOT EXISTS idx_partner_jobs_parent ON partner_jobs(parent_thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS partner_job_events (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_job_events_job ON partner_job_events(job_id, created_at, id);

CREATE TABLE IF NOT EXISTS run_telemetry (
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
  task_id TEXT,
  started_at TEXT,
  finished_at TEXT,
  last_step_summary TEXT,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_run_telemetry_created ON run_telemetry(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_telemetry_status ON run_telemetry(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_telemetry_task_created ON run_telemetry(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS artifacts (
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
);
CREATE INDEX IF NOT EXISTS idx_artifacts_thread_created ON artifacts(thread_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_goal_created ON artifacts(goal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_task_created ON artifacts(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_created_id ON artifacts(created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS tasks (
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
  completed_at TEXT,
  completed_by TEXT,
  completion_note TEXT,
  step_id TEXT,
  flow_version INTEGER NOT NULL DEFAULT 1 CHECK (flow_version >= 1),
  stages_json TEXT,
  input_refs_json TEXT,
  sort_order REAL NOT NULL DEFAULT 0,
  start_mode TEXT NOT NULL DEFAULT 'manual' CHECK (start_mode IN ('manual', 'immediate', 'on_dependencies')),
  trigger_state TEXT NOT NULL DEFAULT 'idle' CHECK (trigger_state IN ('idle', 'waiting_deps', 'pending_wake', 'triggered')),
  trigger_key TEXT,
  last_triggered_at TEXT,
  execution_cwd TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_goal_status ON tasks(goal_id, status, priority ASC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_updated_id ON tasks(updated_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_tasks_parent_step ON tasks(parent_task_id, step_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_sort_order ON tasks(priority ASC, sort_order ASC, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_trigger_state ON tasks(trigger_state);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);
CREATE INDEX IF NOT EXISTS idx_task_dependencies_dep ON task_dependencies(depends_on_task_id, task_id);

CREATE TABLE IF NOT EXISTS task_collaboration (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_active_job ON task_collaboration(active_job_id) WHERE active_job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_collaboration_hold ON task_collaboration(hold, task_id);

CREATE TABLE IF NOT EXISTS task_collaboration_events (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_task_seq ON task_collaboration_events(task_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_task_operation ON task_collaboration_events(task_id, operation_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_dispatch_job ON task_collaboration_events(partner_job_id) WHERE kind = 'dispatch';
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_collaboration_events_receipt_job ON task_collaboration_events(partner_job_id) WHERE kind = 'receipt';
CREATE INDEX IF NOT EXISTS idx_task_collaboration_events_job_kind ON task_collaboration_events(partner_job_id, kind);

CREATE TABLE IF NOT EXISTS resource_leases (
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
);
CREATE INDEX IF NOT EXISTS idx_resource_leases_resource_state ON resource_leases(resource_id, state);
CREATE INDEX IF NOT EXISTS idx_resource_leases_owner ON resource_leases(owner_kind, owner_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_leases_active_owner_resource ON resource_leases(owner_kind, owner_id, resource_id) WHERE state IN ('held', 'releasing', 'reconcile_required');

CREATE TABLE IF NOT EXISTS action_proposals (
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
);
CREATE INDEX IF NOT EXISTS idx_action_proposals_thread_status ON action_proposals(thread_id, status, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_proposals_live_digest ON action_proposals(thread_id, tool_name, input_digest) WHERE status IN ('pending', 'approved', 'executing');
CREATE INDEX IF NOT EXISTS idx_action_proposals_approval ON action_proposals(approval_id) WHERE approval_id IS NOT NULL;
