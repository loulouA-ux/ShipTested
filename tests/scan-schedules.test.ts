import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { ScanSchedules, runDueSchedule, maxSchedules } from '../src/lib/server/scan-schedules';
import type { Query } from '../src/lib/server/db';
import type { Actor } from '../src/lib/server/store';
import { ApiError } from '../src/lib/server/http';

const db = new PGlite();
const query: Query = async (sql, params = []) => (await db.query(sql, params)).rows as Record<string, unknown>[];
const schedules = new ScanSchedules(query);
const actor: Actor = {id:'peter',workspaceId:'team',role:'member'};
const other: Actor = {id:'louise',workspaceId:'team',role:'member'};
let head = 'a'.repeat(40);
const dependencies = () => ({
  requireJobOwner: async () => {},
  resolveRepository: async (_actor: Actor, repository: string) => ({repository,commit:head,tree:'b'.repeat(40),private:false}),
});
const due = (id: unknown) => query("UPDATE sc_scan_schedules SET next_run_at=now()-interval '1 second' WHERE id=$1",[id]);
const count = async (table: string) => Number((await query(`SELECT count(*)::int AS count FROM ${table}`))[0].count);

beforeAll(async () => {
  for(const file of ['001_core','002_hosted_jobs','003_workspaces','004_team_sharing','009_batch_retry'])await db.exec(readFileSync(`migrations/${file}.sql`,'utf8'));
  await query("INSERT INTO sc_workspaces(id,owner_id,name) VALUES('team','peter','Test workspace')");
  await db.exec(readFileSync('migrations/002_hosted_jobs.sql','utf8'));
  // Applying the migration twice must be harmless.
  await db.exec(readFileSync('migrations/015_scan_schedules.sql','utf8'));
  await db.exec(readFileSync('migrations/015_scan_schedules.sql','utf8'));
});
beforeEach(async () => {
  head = 'a'.repeat(40);
  await db.exec('DELETE FROM sc_scan_schedules; DELETE FROM sc_scan_jobs; DELETE FROM sc_scan_allowances; DELETE FROM sc_scans;');
  await query("INSERT INTO sc_scan_allowances(workspace_id,period_start,scan_limit) VALUES('team',date_trunc('month',now() AT TIME ZONE 'UTC')::date,3)");
});
afterAll(() => db.close());

it('requires a cadence for scheduled scans and none for continuous', async () => {
  await expect(schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'scheduled'})).rejects.toThrow('daily or weekly');
  await expect(schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'continuous',cadence:'daily'})).rejects.toThrow('daily or weekly');
  expect(await count('sc_scan_schedules')).toBe(0);
});

it('monitors a repository once per member, case-insensitively, up to the limit', async () => {
  await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'continuous'});
  await expect(schedules.create(actor,{repository:'Team/App',privateAccess:false,mode:'scheduled',cadence:'daily'})).rejects.toThrow('already monitored');
  for(let i=1;i<maxSchedules;i++)await schedules.create(actor,{repository:`team/app-${i}`,privateAccess:false,mode:'continuous'});
  await expect(schedules.create(actor,{repository:'team/one-more',privateAccess:false,mode:'continuous'})).rejects.toThrow(`up to ${maxSchedules}`);
  expect(await schedules.list(other)).toHaveLength(0);
});

it('a scheduled scan queues one job when due, then waits a day', async () => {
  const created = await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'scheduled',cadence:'daily'});
  expect(await runDueSchedule(query,dependencies())).toMatchObject({processed:true,outcome:'queued'});
  expect(await runDueSchedule(query,dependencies())).toEqual({processed:false});
  expect(await count('sc_scan_jobs')).toBe(1);
  expect((await query('SELECT reserved FROM sc_scan_allowances'))[0].reserved).toBe(1);
  const [row] = await query("SELECT last_outcome,last_commit_sha,next_run_at>now()+interval '23 hours' AS waits FROM sc_scan_schedules WHERE id=$1",[created.id]);
  expect(row).toMatchObject({last_outcome:'queued',last_commit_sha:head,waits:true});
  // Unlike continuous mode, the next due run rescans the same commit.
  await due(created.id);
  expect(await runDueSchedule(query,dependencies())).toMatchObject({outcome:'queued'});
  expect(await count('sc_scan_jobs')).toBe(2);
});

it('continuous monitoring scans only when the default branch moved', async () => {
  const created = await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'continuous'});
  expect(await runDueSchedule(query,dependencies())).toMatchObject({outcome:'queued'});
  await due(created.id);
  expect(await runDueSchedule(query,dependencies())).toMatchObject({outcome:'unchanged'});
  expect(await count('sc_scan_jobs')).toBe(1);
  head = 'c'.repeat(40);
  await due(created.id);
  expect(await runDueSchedule(query,dependencies())).toMatchObject({outcome:'queued'});
  expect(await count('sc_scan_jobs')).toBe(2);
});

it('never exceeds the allowance and retries the missed commit later', async () => {
  await query('UPDATE sc_scan_allowances SET reserved=scan_limit');
  const created = await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'continuous'});
  expect(await runDueSchedule(query,dependencies())).toMatchObject({outcome:'allowance_exhausted'});
  expect(await count('sc_scan_jobs')).toBe(0);
  const [row] = await query('SELECT state,last_commit_sha FROM sc_scan_schedules WHERE id=$1',[created.id]);
  expect(row).toMatchObject({state:'active',last_commit_sha:null});
});

it('records an unreachable repository without queuing or pausing', async () => {
  const created = await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'continuous'});
  const result = await runDueSchedule(query,{...dependencies(),resolveRepository:async()=>{throw new ApiError(404,'Private provider detail must not be stored');}});
  expect(result).toMatchObject({outcome:'repository_unavailable'});
  const [row] = await query('SELECT state,last_outcome FROM sc_scan_schedules WHERE id=$1',[created.id]);
  expect(row).toEqual({state:'active',last_outcome:'repository_unavailable'});
});

it('pauses when the owner lost access, and skips paused schedules until resumed', async () => {
  const created = await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'continuous'});
  expect(await runDueSchedule(query,{...dependencies(),requireJobOwner:async()=>{throw Error('Job owner access revoked.');}})).toMatchObject({outcome:'paused'});
  await due(created.id);
  expect(await runDueSchedule(query,dependencies())).toEqual({processed:false});
  await expect(schedules.setState(other,String(created.id),'active')).rejects.toThrow('not found');
  await schedules.setState(actor,String(created.id),'active');
  expect(await runDueSchedule(query,dependencies())).toMatchObject({outcome:'queued'});
});

it('only the owner can remove a schedule, and removal is audited', async () => {
  const created = await schedules.create(actor,{repository:'team/app',privateAccess:false,mode:'scheduled',cadence:'weekly'});
  await expect(schedules.remove(other,String(created.id))).rejects.toThrow('not found');
  await schedules.remove(actor,String(created.id));
  expect(await count('sc_scan_schedules')).toBe(0);
  expect(await query("SELECT event_type FROM sc_workspace_events WHERE subject_id=$1 ORDER BY event_type",[created.id])).toEqual([{event_type:'scan_schedule_created'},{event_type:'scan_schedule_removed'}]);
});
