import type { Client } from "@libsql/client";

/**
 * The shape before versions were counted: what the ad-hoc steps below brought every database to.
 *
 * FROZEN. A database stamped at `BASELINE_VERSION` never runs this again, so anything added here
 * reaches only databases that have no version yet — and silently misses every database already
 * stamped. That is how `run_telemetry.browser_json` was lost for months of installs: the step was
 * added after those databases had been stamped, and a later migration then read a column that was
 * never there. Every change after the baseline belongs in a new `MIGRATIONS` step instead.
 */

export const BASELINE_VERSION = 1;

/**
 * The steps taken before versions were kept. Each looks before it changes, so a database that
 * already has the result is left alone; together they bring any unversioned database to the
 * baseline. They run only for a database at version 0.
 */
export async function toBaseline(client: Client): Promise<void> {
  // rhythms.last_error carries the circuit-breaker failure reason.
  const rhythmColumns = await client.execute("PRAGMA table_info(rhythms)");
  if (!rhythmColumns.rows.some((row) => row.name === "last_error")) {
    await client.execute("ALTER TABLE rhythms ADD COLUMN last_error TEXT");
  }
  // approvals.destructive marks tools whose `destructiveHint` was true, so "always allow" can refuse them.
  const approvalColumns = await client.execute("PRAGMA table_info(approvals)");
  if (!approvalColumns.rows.some((row) => row.name === "destructive")) {
    await client.execute("ALTER TABLE approvals ADD COLUMN destructive INTEGER NOT NULL DEFAULT 0");
  }

  // run_telemetry.trigger_source also names a worker's own run ('partner_job'). A CHECK cannot be
  // altered in place, so the table is rebuilt once with its rows.
  const telemetryTableSql = await tableSql(client, "run_telemetry");
  if (telemetryTableSql && !telemetryTableSql.includes("'partner_job'")) {
    await client.executeMultiple(`
      BEGIN IMMEDIATE;
      CREATE TABLE run_telemetry_v2 (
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
      );
      INSERT INTO run_telemetry_v2 SELECT * FROM run_telemetry;
      DROP TABLE run_telemetry;
      ALTER TABLE run_telemetry_v2 RENAME TO run_telemetry;
      CREATE INDEX IF NOT EXISTS idx_run_telemetry_created ON run_telemetry(created_at DESC);
      COMMIT;
    `);
  }
  // run_telemetry keeps calls the host stopped apart from tools that failed.
  const telemetryColumnNames = new Set((await client.execute("PRAGMA table_info(run_telemetry)")).rows.map((row) => String(row.name)));
  if (!telemetryColumnNames.has("blocked_tool_calls")) {
    await client.execute("ALTER TABLE run_telemetry ADD COLUMN blocked_tool_calls INTEGER NOT NULL DEFAULT 0");
  }
  if (!telemetryColumnNames.has("rejected_tool_calls")) {
    await client.execute("ALTER TABLE run_telemetry ADD COLUMN rejected_tool_calls INTEGER NOT NULL DEFAULT 0");
  }
  // What the built-in browser did in the run: counts, waits, handoffs, crashes.
  if (!telemetryColumnNames.has("browser_json")) {
    await client.execute("ALTER TABLE run_telemetry ADD COLUMN browser_json TEXT NOT NULL DEFAULT '{}'");
  }

  // partner_jobs.runtime came to allow 'acp'.
  const partnerTableSql = await tableSql(client, "partner_jobs");
  if (partnerTableSql && partnerTableSql.includes("CHECK (runtime IN") && !partnerTableSql.includes("'acp'")) {
    await client.executeMultiple(`
      BEGIN IMMEDIATE;
      CREATE TABLE partner_jobs_v2 (
        id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        runtime TEXT NOT NULL CHECK (runtime IN ('pi-session', 'claude-cli', 'zcode-cli', 'acp')),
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
      INSERT INTO partner_jobs_v2 SELECT * FROM partner_jobs;
      DROP TABLE partner_jobs;
      ALTER TABLE partner_jobs_v2 RENAME TO partner_jobs;
      CREATE INDEX IF NOT EXISTS idx_partner_jobs_status_cwd ON partner_jobs(status, cwd);
      CREATE INDEX IF NOT EXISTS idx_partner_jobs_parent ON partner_jobs(parent_thread_id, created_at DESC);
      COMMIT;
    `);
  }
}

async function tableSql(client: Client, table: string): Promise<string> {
  const meta = await client.execute({ sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", args: [table] });
  return String(meta.rows[0]?.sql ?? "");
}
