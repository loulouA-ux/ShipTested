"use client";
import {safeReturnTo} from "@/lib/auth-navigation";
import {Github,LogIn,ShieldCheck} from 'lucide-react';
import Link from "next/link";
import { useEffect, useState } from "react";
import BrandHeader from "../brand-header";
import styles from "./sign-in.module.css";

const authReasons:Record<string,string>={
  cancelled:'GitHub sign-in was cancelled. Try again when you’re ready.',
  expired:'That sign-in link expired or belongs to another browser. Start again below.',
  unavailable:'GitHub sign-in could not finish. Try again in a moment.',
};

export default function SignIn() {
  const [next,setNext]=useState('/reports');
  const [notice,setNotice]=useState('');
  const [authError,setAuthError]=useState('');
  const [demoId,setDemoId]=useState("demo-offline");
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);
  // The access-key form is hidden for now. Local runtimes and tests can still reach it at /sign-in?key=1.
  const [showKey,setShowKey]=useState(false);
  useEffect(()=>{
    const params=new URLSearchParams(location.search);
    setNext(safeReturnTo(params.get('next')));
    setShowKey(params.get('key')==='1');
    if(params.get('signedOut')==='1')setNotice('You’re signed out of ShipTested. Your saved reports are still in your workspace.');
    setAuthError(authReasons[params.get('auth')||'']||'');
  },[]);
  useEffect(()=>{fetch('/api/demos?mode=availability').then(r=>r.json()).then(d=>{if(d.recorded)setDemoId('demo-recorded');}).catch(()=>{});},[]);
  async function submit(event:React.FormEvent<HTMLFormElement>){
    event.preventDefault();setBusy(true);setError("");
    const form=event.currentTarget;
    const key=String(new FormData(form).get("key"));
    try{
      const r=await fetch("/api/session",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key}),signal:AbortSignal.timeout(15000)});
      if(!r.ok){const d=await r.json();throw Error(d.error||"Sign-in failed.");}
      form.reset();
      location.replace(next);
    }catch(e){setError(e instanceof Error?e.message:"Sign-in failed.");}
    finally{setBusy(false);}
  }
  return (
    <><BrandHeader /><main id="main-content" tabIndex={-1} className={styles.layout}>
      <section className={styles.card} aria-labelledby="sign-in-heading">
        <h1 id="sign-in-heading">Sign in to ShipTested</h1>
        <p className={styles.lede}>Save reports, record review decisions and prepare tested repairs.</p>
        {notice&&<p role="status" className={styles.message}>{notice}</p>}
        {authError&&<p role="alert" className={styles.message} data-tone="error">{authError}</p>}
        <a className={`button primary ${styles.github}`} href={next==='/reports'?'/api/auth/github/start':`/api/auth/github/start?next=${encodeURIComponent(next)}`}><Github size={18} aria-hidden="true" className="action-icon"/>Continue with GitHub</a>
        <p className={styles.scope}><ShieldCheck size={16} aria-hidden="true"/><span>GitHub shares your profile only (<code>read:user</code>). Repositories stay private until you install the GitHub App and choose them.</span></p>
        {showKey&&<><div className={styles.divider}><span>or use an access key</span></div>
        <form className={styles.keyForm} onSubmit={submit}>
          <label htmlFor="access-key">Individual access key</label>
          <div className={styles.keyRow}>
            <input id="access-key" name="key" type="password" autoComplete="off" aria-describedby={error?"access-key-hint access-key-error":"access-key-hint"} aria-invalid={Boolean(error)} required maxLength={100}/>
            <button className="button" disabled={busy}><LogIn size={16} aria-hidden="true" className="action-icon"/>{busy?"Signing in…":"Sign in"}</button>
          </div>
          <p id="access-key-hint" className={styles.hint}>Your workspace owner gives you this key. It is not your GitHub password.</p>
          <p id="access-key-error" role="alert" className={styles.fieldError}>{error}</p>
        </form></>}
      </section>
      <p className={styles.foot}>No account yet? <Link href={`/reports/${demoId}`}>Run the demo</Link></p>
    </main></>
  );
}
