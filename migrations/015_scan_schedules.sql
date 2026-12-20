-- Recurring repository scans. A schedule only queues ordinary scan jobs:
-- every queued scan still reserves one attempt from the workspace allowance.
CREATE TABLE IF NOT EXISTS sc_scan_schedules (
 id uuid PRIMARY KEY, workspace_id text NOT NULL, owner_id text NOT NULL,
 repository text NOT NULL, private_access boolean NOT NULL DEFAULT false,
 mode text NOT NULL CHECK(mode IN ('scheduled','continuous')),
 cadence text CHECK(cadence IN ('daily','weekly')),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused')),
 pause_reason text,
 last_outcome text, last_commit_sha text, last_job_id uuid, last_checked_at timestamptz,
 next_run_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((mode='scheduled')=(cadence IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS sc_scan_schedule_repository ON sc_scan_schedules(workspace_id,owner_id,lower(repository));
CREATE INDEX IF NOT EXISTS sc_scan_schedule_due ON sc_scan_schedules(state,next_run_at);
