"use client";
import {useState} from "react";
type Gift={recipient:string;sender:string;message:string;occasion:string;box_color:string;ribbon_color:string};
const url=process.env.NEXT_PUBLIC_SUPABASE_URL;
const key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
type Session={access_token:string;user:{id:string}};
export default function Account({gift}:{gift:Gift}){
 const [email,E]=useState("");const [password,P]=useState("");const [session,S]=useState<Session|null>(null);const [notice,N]=useState("");const [busy,B]=useState(false);const [saved,G]=useState<string[]>([]);
 async function request(path:string,body?:unknown,token?:string){
 if(!url||!key)throw Error("Service configuration unavailable.");
 const response=await fetch(url+path,{method:body===undefined?"GET":"POST",headers:{apikey:key,"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{}),...(path.startsWith("/rest/")?{Prefer:"return=representation"}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const data=await response.json();if(!response.ok)throw Error("Request unsuccessful. Check your details and try again.");return data;
 }
 async function run(fn:()=>Promise<void>){B(true);N("");try{await fn()}catch(e){N(e instanceof Error?e.message:"Request failed.")}finally{B(false)}}
 function auth(signup:boolean){return run(async()=>{const data=await request(signup?"/auth/v1/signup":"/auth/v1/token?grant_type=password",{email,password});P("");if(data.access_token&&data.user){S(data);N("Signed in.")}else N("Check your email to confirm your account, then sign in.");})}
 function save(){return run(async()=>{if(!session)return;const rows=await request("/rest/v1/gifts",{...gift,sender:gift.sender.trim()||"Anonymous",recipient:gift.recipient.trim()||"Someone special",owner_id:session.user.id},session.access_token);N("Gift saved privately: "+rows[0].id);})}
 function list(){return run(async()=>{if(!session)return;const rows=await request("/rest/v1/gifts?select=id,recipient,created_at&order=created_at.desc&limit=30",undefined,session.access_token);G(rows.map((r:{id:string;recipient:string})=>r.recipient+" · "+r.id));N("Saved gifts loaded.");})}
 return <section className="editor" aria-label="Account and private gifts"><h2>{session?"Your private gifts":"Save your creation"}</h2>{session?<><button disabled={busy} onClick={save}>Save new gift</button> <button disabled={busy} onClick={list}>My gifts</button> <button disabled={busy} onClick={()=>{S(null);G([]);N("Signed out locally.")}}>Sign out</button><ul>{saved.map(x=><li key={x}>{x}</li>)}</ul></>:<><label>Email<input type="email" autoComplete="email" value={email} onChange={e=>E(e.target.value)}/></label><label>Password<input type="password" autoComplete="current-password" minLength={8} value={password} onChange={e=>P(e.target.value)}/></label><button disabled={busy||!email||password.length<8} onClick={()=>auth(false)}>Sign in</button> <button disabled={busy||!email||password.length<8} onClick={()=>auth(true)}>Register</button></>}<p role="status">{notice}</p><small>Beta · session stays in memory until reload. Payments not enabled.</small></section>
}
