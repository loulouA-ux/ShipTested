import { z } from 'zod';
import { database } from '@/lib/server/db';
import { requireApiActor } from '@/lib/server/api-tokens';
import { assertOrigin,body,json,failure,ApiError } from '@/lib/server/http';
import { refusePublicDemo } from '@/lib/server/public-demo';
import { resolveRepository } from '@/lib/server/repository-manifests';
import { ScanSchedules,presentSchedule,maxSchedules,continuousIntervalMinutes } from '@/lib/server/scan-schedules';
import { Store } from '@/lib/server/store';
export const runtime='nodejs';
export async function GET(request:Request) {
  const denied=refusePublicDemo();if(denied)return denied;
  try {
    const query=database(),actor=await requireApiActor(request,query);
    const rows=await new ScanSchedules(query).list(actor);
    return json({schedules:rows.map(presentSchedule),limit:maxSchedules,continuousIntervalMinutes});
  } catch(error) {return failure(error);}
}
export async function POST(request:Request) {
  const denied=refusePublicDemo();if(denied)return denied;
  try {
    assertOrigin(request);
    const query=database(),actor=await requireApiActor(request,query,true);
    const parsed=z.object({repository:z.string().min(1).max(250),privateAccess:z.boolean().default(false),mode:z.enum(['scheduled','continuous']),cadence:z.enum(['daily','weekly']).optional()}).strict().safeParse(await body(request,2000));
    if(!parsed.success||(parsed.data.mode==='scheduled')!==(parsed.data.cadence!==undefined))throw new ApiError(400,'Choose a repository, a mode and, for scheduled scans, daily or weekly.');
    await new Store(query).quota('repository-discovery:'+actor.id,20,60000);
    // Confirms the repository exists and this member may read it before anything is saved.
    const source=await resolveRepository(actor,parsed.data.repository,parsed.data.privateAccess);
    const row=await new ScanSchedules(query).create(actor,{repository:source.repository,privateAccess:parsed.data.privateAccess,mode:parsed.data.mode,cadence:parsed.data.cadence});
    return json(presentSchedule(row),201);
  } catch(error) {return failure(error);}
}
