"use client";

import { useState, type CSSProperties } from "react";
import Account from "./account";

const themes = [
  {name:"Christmas", box:"#a51e35", ribbon:"#e6c88a", backdrop:"#173b30"},
  {name:"Winter Snow", box:"#e5edf5", ribbon:"#467ba6", backdrop:"#253c55"},
  {name:"Midnight", box:"#333a70", ribbon:"#e6c88a", backdrop:"#171a33"},
  {name:"Rose", box:"#a75479", ribbon:"#f8d8cd", backdrop:"#382139"},
  {name:"Emerald", box:"#237a66", ribbon:"#dfcb92", backdrop:"#132f2c"},
];
const initial = {recipient:"Someone special", sender:"", message:"The world is better with you in it.", occasion:"Just because"};
const holidayMessages=["May your Christmas be filled with warmth, laughter and little moments of magic.","Sending you a little Christmas joy, wherever you are.","Wishing you a beautiful Christmas and a wonderful New Year."];

export default function Studio(){
  const [gift,setGift]=useState(initial);
  const [theme,setTheme]=useState(2);
  const [box,setBox]=useState(themes[2].box);
  const [ribbon,setRibbon]=useState(themes[2].ribbon);
  const [opened,setOpened]=useState(false);
  const [reward,setReward]=useState(false);
  const edit=(key:keyof typeof initial,value:string)=>setGift(old=>({...old,[key]:value}));
  const choose=(i:number)=>{setTheme(i);setBox(themes[i].box);setRibbon(themes[i].ribbon);setOpened(false)};
  const reset=()=>{setGift(initial);choose(2);setReward(false)};
  const style={"--box":box,"--ribbon":ribbon,"--backdrop":themes[theme].backdrop} as CSSProperties;
  return <main>
    <header className="top"><a className="brand" href="/">unboxily<span>✦</span></a><span className="tag">STUDIO / BETA</span></header>
    <section className="intro"><p className="eyebrow">A LITTLE MAGIC GOES A LONG WAY</p><h1>Make a moment.</h1><p>Design a surprise. Add your heart. Give them something to unwrap.</p></section>
    <div className="studio">
      <section className="panel editor" aria-label="Gift customization">
        <div className="sectionhead"><div><p className="eyebrow">01 / CUSTOMIZE</p><h2>Your gift</h2></div><button className="textbutton" onClick={reset}>Reset</button></div>
        <label>Occasion<select value={gift.occasion} onChange={e=>edit("occasion",e.target.value)}>{["Just because","Birthday","Christmas","New Year","Anniversary","Thank you"].map(x=><option key={x}>{x}</option>)}</select></label>
        <label>To<input maxLength={60} value={gift.recipient} onChange={e=>edit("recipient",e.target.value)} /></label>
        <label>From<input maxLength={60} placeholder="Your name (optional)" value={gift.sender} onChange={e=>edit("sender",e.target.value)} /></label>
        <label>Your message<textarea maxLength={500} rows={4} value={gift.message} onChange={e=>edit("message",e.target.value)} /><small>{gift.message.length}/500</small></label>
        {gift.occasion==="Christmas"&&<fieldset><legend>Christmas message inspiration</legend><div className="themes">{holidayMessages.map((m,i)=><button type="button" className="theme" key={m} onClick={()=>edit("message",m)}>Message {i+1}</button>)}</div></fieldset>}
        <fieldset><legend>Gift theme</legend><div className="themes">{themes.map((t,i)=><button type="button" key={t.name} className={"theme "+(i===theme?"selected":"")} aria-pressed={i===theme} onClick={()=>choose(i)}><span className="swatch" style={{background:t.box,borderColor:t.ribbon}}/>{t.name}</button>)}</div></fieldset>
        <div className="colors"><label>Box color<input type="color" value={box} onChange={e=>setBox(e.target.value)}/></label><label>Ribbon color<input type="color" value={ribbon} onChange={e=>setRibbon(e.target.value)}/></label></div>
        <label className="reward"><input type="checkbox" checked={reward} onChange={e=>setReward(e.target.checked)}/><span><strong>Add a sample merchant surprise</strong><small>Demo only · no real voucher or monetary value</small></span></label>
      </section>
      <section className="panel preview" aria-label="Gift preview" style={style}>
        <div className="sectionhead"><p className="eyebrow">02 / LIVE PREVIEW</p><span className="tag">FREE PREVIEW</span></div>
        <div className={"stage "+(opened?"opened":"")}>
          <p className="occasion">{gift.occasion}</p><h2>For {gift.recipient.trim()||"you"}</h2>
          <div className="magic" aria-hidden="true"><span>✧</span><span>✦</span><span>✧</span></div>
          {opened ? <div className="letter" aria-live="polite"><span className="heart" aria-hidden="true">♥</span><p>{gift.message||"A little something for you."}</p>{gift.sender&&<small>With love, {gift.sender}</small>}{reward&&<div className="coupon">☕ Sample coffee voucher<br/><small>Preview only · not redeemable</small></div>}</div> : <div className="present" aria-hidden="true"><div className="bow"><i/><i/></div><div className="lid"/><div className="boxbody"/></div>}
          <button className="unwrap" onClick={()=>setOpened(x=>!x)}>{opened?"Wrap it again":"Unwrap your gift ✦"}</button>
        </div>
        <Account gift={{...gift,box_color:box,ribbon_color:ribbon}}/>
      </section>
    </div>
    <footer>Don't just send a message. Send a moment. <span>•</span> Beta: saved gifts are private. Checkout is not yet enabled.</footer>
  </main>;
}
