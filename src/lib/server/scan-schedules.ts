import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Query, Row } from './db';
import type { Actor } from './store';
import { ApiError } from './http';
import { ScanJobs } from './scan-jobs';
import { resolveRepository } from './repository-manifests';
import { requireJobOwner } from './repository-worker';

/** Scan modes beyond a one-time scan.
 * scheduled: queue a scan of the default branch head every day or week, even if the commit is unchanged
 *            (new advisories can affect an old commit).
 * continuous: check the default branch head about every 15 minutes and queue a scan only when it moved.
 * Neither mode bypasses the allowance: each queued scan reserves one attempt like a manual scan.
 */
export const maxSchedules = 10;
export const continuousIntervalMinutes = 15;
const schedule = z.object({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  privateAccess: z.boolean(),
  mode: z.enum(['scheduled','continuous']),
  cadence: z.enum(['daily','weekly']).optional(),
}).strict().refine(v => (v.mode === 'scheduled') === (v.cadence !== undefined));
export type ScheduleInput = z.infer<typeof schedule>;
export type ScheduleOutcome = 'queued'|'unchanged'|'allowance_exhausted'|'repository_unavailable'|'queue_failed';

const uuid = (id: string) => { if (!z.string().uuid().safeParse(id).success) throw new ApiError(400, 'Invalid schedule ID.'); };

export function presentSchedule(row: Row) {
  return {
    id: String(row.id), repository: String(row.repository), privateAccess: Boolean(row.private_access),
    mode: String(row.mode), cadence: row.cadence ? String(row.cadence) : null,
    state: String(row.state), pauseReason: row.pause_reason ? String(row.pause_reason) : null,
    lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
    lastCommit: row.last_commit_sha ? String(row.last_commit_sha) : null,
    lastCheckedAt: row.last_checked_at ?? null, nextRunAt: row.next_run_at, createdAt: row.created_at,
  };
}

export class ScanSchedules {
  constructor(private readonly query: Query) {}

  async list(actor: Actor) {
    return this.query('SELECT * FROM sc_scan_schedules WHERE workspace_id=$1 AND owner_id=$2 ORDER BY created_at', [actor.workspaceId, actor.id]);
  }

  /** Callers must authorise repository access first. The first check is due immediately. */
  async create(actor: Actor, value: ScheduleInput) {
    const parsed = schedule.safeParse(value);
    if (!parsed.success) throw new ApiError(400, 'Choose a repository, a mode and, for scheduled scans, daily or weekly.');
    const input = parsed.data;
    const [row] = await this.query(`WITH changed AS (
      INSERT INTO sc_scan_schedules(id,workspace_id,owner_id,repository,private_access,mode,cadence)
      SELECT $1,$2,$3,$4,$5,$6,$7
      WHERE (SELECT count(*) FROM sc_scan_schedules WHERE workspace_id=$2 AND owner_id=$3) < $8
      ON CONFLICT (workspace_id,owner_id,lower(repository)) DO NOTHING RETURNING *
    ), audit AS (
      INSERT INTO sc_workspace_events(workspace_id,actor_id,event_type,subject_id)
      SELECT workspace_id,owner_id,'scan_schedule_created',id::text FROM changed
    ) SELECT * FROM changed`,
      [randomUUID(), actor.workspaceId, actor.id, input.repository, input.privateAccess, input.mode, input.cadence ?? null, maxSchedules]);
    if (row) return row;
    const [existing] = await this.query('SELECT id FROM sc_scan_schedules WHERE workspace_id=$1 AND owner_id=$2 AND lower(repository)=lower($3)', [actor.workspaceId, actor.id, input.repository]);
    throw new ApiError(409, existing ? 'This repository is already monitored. Remove it first to change its mode.' : `You can monitor up to ${maxSchedules} repositories.`);
  }

  async setState(actor: Actor, id: string, state: 'active'|'paused') {
    uuid(id);
    const [row] = await this.query(`WITH changed AS (
      UPDATE sc_scan_schedules SET state=$4,pause_reason=CASE WHEN $4='paused' THEN 'paused_by_member' ELSE NULL END,
        next_run_at=CASE WHEN $4='active' AND state='paused' THEN now() ELSE next_run_at END,updated_at=now()
      WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 RETURNING *
    ), audit AS (
      INSERT INTO sc_workspace_events(workspace_id,actor_id,event_type,subject_id)
      SELECT workspace_id,owner_id,'scan_schedule_'||state,id::text FROM changed
    ) SELECT * FROM changed`, [id, actor.workspaceId, actor.id, state]);
    if (!row) throw new ApiError(404, 'Schedule not found.');
    return row;
  }

  async remove(actor: Actor, id: string) {
    uuid(id);
    const [row] = await this.query(`WITH changed AS (
      DELETE FROM sc_scan_schedules WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 RETURNING *
    ), audit AS (
      INSERT INTO sc_workspace_events(workspace_id,actor_id,event_type,subject_id)
      SELECT workspace_id,owner_id,'scan_schedule_removed',id::text FROM changed
    ) SELECT * FROM changed`, [id, actor.workspaceId, actor.id]);
    if (!row) throw new ApiError(404, 'Schedule not found.');
    return row;
  }

  /** Trusted worker only. Moving next_run_at forward in the claim keeps concurrent workers
   * from picking the same schedule, and means a crashed check is simply retried next interval. */
  async claimDue() {
    const [row] = await this.query(`WITH candidate AS (
      SELECT id FROM sc_scan_schedules WHERE state='active' AND next_run_at <= now()
      ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE sc_scan_schedules s SET last_checked_at=now(),updated_at=now(),
      next_run_at=now()+CASE WHEN s.mode='continuous' THEN interval '${continuousIntervalMinutes} minutes'
        WHEN s.cadence='weekly' THEN interval '7 days' ELSE interval '1 day' END
      FROM candidate WHERE s.id=candidate.id RETURNING s.*`);
    return row ?? null;
  }

  async record(id: string, outcome: ScheduleOutcome, commit?: string, jobId?: string) {
    await this.query('UPDATE sc_scan_schedules SET last_outcome=$2,last_commit_sha=COALESCE($3,last_commit_sha),last_job_id=COALESCE($4,last_job_id),updated_at=now() WHERE id=$1',
      [id, outcome, commit ?? null, jobId ?? null]);
  }

  async pause(id: string, reason: string) {
    await this.query("UPDATE sc_scan_schedules SET state='paused',pause_reason=$2,updated_at=now() WHERE id=$1", [id, reason]);
  }
}

/** One schedule per call, like the scan worker. Never logs provider bodies or tokens. */
export async function runDueSchedule(query: Query, dependencies = { resolveRepository, requireJobOwner }) {
  const schedules = new ScanSchedules(query);
  const row = await schedules.claimDue();
  if (!row) return { processed: false };
  const id = String(row.id);
  const actor: Actor = { id: String(row.owner_id), workspaceId: String(row.workspace_id), role: 'member' };
  try { await dependencies.requireJobOwner(query, actor.workspaceId, actor.id); }
  catch { await schedules.pause(id, 'access_revoked'); return { processed: true, id, outcome: 'paused' }; }
  let source;
  try { source = await dependencies.resolveRepository(actor, String(row.repository), Boolean(row.private_access)); }
  catch { await schedules.record(id, 'repository_unavailable'); return { processed: true, id, outcome: 'repository_unavailable' }; }
  if (row.mode === 'continuous' && row.last_commit_sha === source.commit) {
    await schedules.record(id, 'unchanged');
    return { processed: true, id, outcome: 'unchanged' };
  }
  try {
    const job = await new ScanJobs(query).enqueue(actor, { requestKey: randomUUID(), repository: source.repository, commit: source.commit, tree: source.tree, private: source.private, privateAccess: Boolean(row.private_access) });
    await schedules.record(id, 'queued', source.commit, String(job.id));
    return { processed: true, id, outcome: 'queued', jobId: String(job.id) };
  } catch (error) {
    const outcome: ScheduleOutcome = error instanceof ApiError && error.status === 429 ? 'allowance_exhausted' : 'queue_failed';
    await schedules.record(id, outcome);
    return { processed: true, id, outcome };
  }
}
