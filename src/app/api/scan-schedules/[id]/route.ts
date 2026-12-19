import { z } from 'zod';
import { database } from '@/lib/server/db';
import { requireApiActor } from '@/lib/server/api-tokens';
import { assertOrigin,body,json,failure,ApiError } from '@/lib/server/http';
import { refusePublicDemo } from '@/lib/server/public-demo';
import { ScanSchedules,presentSchedule } from '@/lib/server/scan-schedules';
export const runtime='nodejs';
type Context={params:Promise<{id:string}>};
export async function PATCH(request:Request,{params}:Context) {
  const denied=refusePublicDemo();if(denied)return denied;
  try {
    assertOrigin(request);const query=database(),actor=await requireApiActor(request,query,true);
    const parsed=z.object({state:z.enum(['active','paused'])}).strict().safeParse(await body(request,200));
    if(!parsed.success)throw new ApiError(400,'Set state to active or paused.');
    return json(presentSchedule(await new ScanSchedules(query).setState(actor,(await params).id,parsed.data.state)));
  }catch(error){return failure(error);}
}
export async function DELETE(request:Request,{params}:Context) {
  const denied=refusePublicDemo();if(denied)return denied;
  try {
    assertOrigin(request);const query=database(),actor=await requireApiActor(request,query,true);
    const row=await new ScanSchedules(query).remove(actor,(await params).id);
    return json({id:row.id,removed:true});
  }catch(error){return failure(error);}
}
