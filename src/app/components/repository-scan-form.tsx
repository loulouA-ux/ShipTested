'use client';
import {RefreshCw as UiRefreshCw} from 'lucide-react';

import { useEffect,useState,useRef } from 'react';
import Link from 'next/link';
import { Github,ArrowRight,Square,Pause,Play,Trash2,Radar } from 'lucide-react';
import {formatDateTime} from './presentation';
import styles from './repository-scan-form.module.css';
import {notifySessionExpired} from '../session-expired';
type Job={id:string;state:string;repository?:string;commit?:string;reportUrl?:string|null;failureCode?:string};
type Usage={configured:boolean;remaining:number;limit:number;reserved:number};
type Mode='once'|'scheduled'|'continuous';
type Schedule={id:string;repository:string;mode:'scheduled'|'continuous';cadence:'daily'|'weekly'|null;state:'active'|'paused';pauseReason:string|null;lastOutcome:string|null;lastCheckedAt:string|null;nextRunAt:string};
const modes:{value:Mode;title:string;detail:string}[]=[
  {value:'once',title:'Once',detail:'Scan the latest commit now.'},
  {value:'scheduled',title:'On a schedule',detail:'Rescan the default branch daily or weekly, so new advisories are caught.'},
  {value:'continuous',title:'Continuously',detail:'Check for new commits about every 15 minutes and scan each one.'},
];
const outcomes:Record<string,string>={queued:'Scan queued',unchanged:'No new commits',allowance_exhausted:'No scans left this month',repository_unavailable:'Repository could not be reached',queue_failed:'A scan could not be queued'};
const cadenceLabel=(s:Schedule)=>s.mode==='continuous'?'Every new commit':s.cadence==='weekly'?'Weekly':'Daily';
const scheduleStatus=(s:Schedule)=>s.state==='paused'?(s.pauseReason==='access_revoked'?'Paused: your access to this workspace or repository changed':'Paused'):`${s.lastOutcome?outcomes[s.lastOutcome]||'Checked':'Waiting for the first check'}${s.lastCheckedAt?` on ${formatDateTime(s.lastCheckedAt)}`:''}. Next check ${formatDateTime(s.nextRunAt)}.`;
export default function RepositoryScanForm() {
  const [repository,setRepository]=useState(''),[privateAccess,setPrivateAccess]=useState(false);
  const [job,setJob]=useState<Job|null>(null),[usage,setUsage]=useState<Usage|null>(null);
  const [error,setError]=useState(''),[signedOut,setSignedOut]=useState(false),[busy,setBusy]=useState(false),[retry,setRetry]=useState(0);
  const pending=useRef<{input:string;key:string}|null>(null);
  const [mode,setMode]=useState<Mode>('once'),[cadence,setCadence]=useState<'daily'|'weekly'>('daily');
  const [schedules,setSchedules]=useState<Schedule[]>([]),[notice,setNotice]=useState(''),[scheduleBusy,setScheduleBusy]=useState('');
  async function loadSchedules(signal?:AbortSignal){try{const r=await fetch('/api/scan-schedules',{cache:'no-store',signal});if(!r.ok)return;const data=await r.json();if(Array.isArray(data.schedules))setSchedules(data.schedules);}catch{ /* The list is optional; one-time scans keep working without it. */ }}
  useEffect(()=>{const controller=new AbortController();void loadSchedules(controller.signal);return()=>controller.abort();},[]);
  async function monitor(){
    setBusy(true);setError('');setNotice('');
    try{
      const r=await fetch('/api/scan-schedules',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repository,privateAccess,mode,...(mode==='scheduled'?{cadence}:{})})});
      const data=await r.json();if(!r.ok){if(r.status===401){setSignedOut(true);notifySessionExpired();}throw Error(data.error||'Could not start monitoring this repository.');}
      setRepository('');setNotice(`Monitoring ${data.repository}. The first scan is queued within a few minutes.`);await loadSchedules();
    }catch(e){setError(e instanceof Error?e.message:'Could not start monitoring.');}finally{setBusy(false);}
  }
  async function changeSchedule(id:string,action:'pause'|'resume'|'remove'){
    setScheduleBusy(id);setError('');setNotice('');
    try{
      const r=await fetch(`/api/scan-schedules/${id}`,action==='remove'?{method:'DELETE'}:{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({state:action==='pause'?'paused':'active'})});
      const data=await r.json();if(!r.ok){if(r.status===401){setSignedOut(true);notifySessionExpired();}throw Error(data.error||'Could not update monitoring.');}
      await loadSchedules();
    }catch(e){setError(e instanceof Error?e.message:'Could not update monitoring.');}finally{setScheduleBusy('');}
  }
  useEffect(()=>{const id=new URLSearchParams(location.search).get('job');if(id&&/^[a-f0-9-]{36}$/.test(id))setJob({id,state:'loading'});},[]);
  useEffect(()=>{
    const controller=new AbortController();
    fetch('/api/usage',{cache:'no-store',signal:controller.signal}).then(async r=>{if(r.status===401){setSignedOut(true);notifySessionExpired();return;}if(!r.ok)throw Error('Usage is unavailable. Retry before starting a scan.');setSignedOut(false);setUsage(await r.json());}).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return()=>controller.abort();
  },[job?.id,retry]);
  useEffect(()=>{
    if(!job||['completed','failed','cancelled'].includes(job.state))return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      try {const r=await fetch(`/api/repository-scans/${job!.id}`,{cache:'no-store',signal:controller.signal});const data=await r.json();if(!r.ok){if(r.status===401){setSignedOut(true);notifySessionExpired();}throw Error(data.error||'Scan status is unavailable.');}setJob(data);setError('');if(!['completed','failed','cancelled'].includes(data.state))timer=setTimeout(poll,2500);}
      catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:'Unable to check scan.');}
    }
    void poll();return()=>{controller.abort();clearTimeout(timer);};
    // State changes are handled inside the polling loop without restarting requests.
  },[job?.id,retry]);
  async function submit(event:React.FormEvent){
    event.preventDefault();
    if(mode!=='once'){await monitor();return;}
    setBusy(true);setError('');setNotice('');
    try {
      const input=JSON.stringify({repository,privateAccess});
      if(pending.current?.input!==input)pending.current={input,key:crypto.randomUUID()};
      const r=await fetch('/api/repository-scans',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repository,privateAccess,requestKey:pending.current!.key})});
      const data=await r.json();if(!r.ok){if(r.status===401){setSignedOut(true);notifySessionExpired();}throw Error(data.error||'Could not queue this scan.');}
      pending.current=null;setJob(data);const url=new URL(location.href);url.searchParams.set('job',data.id);history.replaceState(history.state,'',url);
    }catch(e){setError(e instanceof Error?e.message:'Could not start scan.');}finally{setBusy(false);}
  }
  async function cancel(){if(!job)return;setBusy(true);try{const r=await fetch(`/api/repository-scans/${job.id}`,{method:'DELETE'});const data=await r.json();if(!r.ok)throw Error(data.error||'Unable to cancel.');setJob(data);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  const active=!!job&&!['completed','failed','cancelled'].includes(job.state);
  return <form className={styles.form} onSubmit={submit} aria-labelledby="repository-scan-heading">
    <h2 id="repository-scan-heading">Scan a GitHub repository</h2>
    <p className={styles.muted}>Scans supported dependency files at one commit. Reports are private; code is not executed.</p>
    {signedOut?<p><Link href="/sign-in">Sign in with GitHub</Link> to save a repository scan.</p>:<>
    <label htmlFor="repository-url">GitHub repository URL<input id="repository-url" type="text" autoComplete="off" placeholder="https://github.com/your-team/your-repo" value={repository} onChange={e=>setRepository(e.target.value)} required maxLength={250} disabled={busy||active}/></label>
    <label className={styles.check}><input type="checkbox" checked={privateAccess} onChange={e=>setPrivateAccess(e.target.checked)} disabled={busy||active}/>Use my connected GitHub App for a private repository</label>
    <fieldset className={styles.modes}><legend>How often</legend>{modes.map(m=><label key={m.value} className={styles.mode} data-selected={mode===m.value}><input type="radio" name="scan-mode" value={m.value} checked={mode===m.value} onChange={()=>setMode(m.value)} disabled={busy||active}/><span><strong>{m.title}</strong><small>{m.detail}</small></span></label>)}</fieldset>
    {mode==='scheduled'&&<label htmlFor="scan-cadence">Rescan<select id="scan-cadence" value={cadence} onChange={e=>setCadence(e.target.value as 'daily'|'weekly')} disabled={busy}><option value="daily">Every day</option><option value="weekly">Every week</option></select></label>}
    {mode!=='once'&&<p className={styles.muted}>Each scan it queues uses one scan from your monthly allowance. When none remain, monitoring waits and picks up again next month.</p>}
    <p className={styles.muted}>{usage?usage.configured?`${usage.remaining} of ${usage.limit} repository scans remaining this month.`:'Repository scanning has not been provisioned for this workspace yet.':'Checking your scan allowance…'} Accepted attempts count toward the allowance, including cancelled scans.</p>
    <div className={styles.actions}><button className="button primary" disabled={mode==='once'?busy||active||!usage?.remaining:busy||!usage?.configured}>{mode==='once'?<Github size={18} aria-hidden="true"/>:<Radar size={18} aria-hidden="true"/>}{busy?'Please wait…':mode==='once'?'Scan repository':'Start monitoring'}</button></div>
    </>}
    {notice&&<p role="status" className={styles.notice}>{notice}</p>}
    {error&&<div role="alert"><p>{error}</p><button type="button" className="button" onClick={()=>setRetry(n=>n+1)}><UiRefreshCw size={16} aria-hidden="true" className="action-icon"/>Retry status check</button></div>}
    {job&&<section className={styles.status} aria-label="Repository scan status"><p role="status">{job.state==='queued'?'Queued — waiting for a scan worker.':job.state==='running'?'Scanning dependency files…':job.state==='completed'?'Scan finished. Open the report to review findings and coverage.':job.state==='failed'?'Scan failed. No clean result is implied.':job.state==='cancelled'?'Scan cancelled.':'Loading scan status…'}</p>{job.repository&&<p>{job.repository}</p>}{job.commit&&<p className={styles.muted}>Commit <code>{job.commit}</code></p>}<div className={styles.actions}>{job.state==='completed'&&job.reportUrl&&/^\/reports\/[a-f0-9-]{36}$/.test(job.reportUrl)&&<Link className="button primary" href={job.reportUrl}>Open private report<ArrowRight size={18} aria-hidden="true"/></Link>}{job.state==='queued'&&<button type="button" className="button" onClick={cancel} disabled={busy}><Square size={16} aria-hidden="true"/>Cancel queued scan</button>}</div></section>}
    {!signedOut&&schedules.length>0&&<section className={styles.status} aria-label="Monitored repositories"><h3>Monitored repositories</h3><ul className={styles.schedules}>{schedules.map(s=><li key={s.id} data-state={s.state}><div><strong>{s.repository}</strong><span className={styles.cadence}>{cadenceLabel(s)}</span><small>{scheduleStatus(s)}</small></div><div className={styles.actions}>{s.state==='active'?<button type="button" className="button" disabled={scheduleBusy===s.id} onClick={()=>void changeSchedule(s.id,'pause')} aria-label={`Pause monitoring ${s.repository}`}><Pause size={16} aria-hidden="true"/>Pause</button>:<button type="button" className="button" disabled={scheduleBusy===s.id} onClick={()=>void changeSchedule(s.id,'resume')} aria-label={`Resume monitoring ${s.repository}`}><Play size={16} aria-hidden="true"/>Resume</button>}<button type="button" className="button" disabled={scheduleBusy===s.id} onClick={()=>void changeSchedule(s.id,'remove')} aria-label={`Stop monitoring ${s.repository}`}><Trash2 size={16} aria-hidden="true"/>Stop</button></div></li>)}</ul></section>}
  </form>;
}
