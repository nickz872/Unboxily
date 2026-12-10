"use client";

import { useState } from "react";
import Account from "./account";
import { FeedbackSettings } from "./feedback-settings";
import { playFeedback } from "./lib/haptics";
import GiftStage from "./gift-stage";
import { giftColors, type Gift } from "./lib/gifts";

const themes = [
  {name:"Christmas", box:"#a51e35", ribbon:"#e6c88a", backdrop:"#173b30"},
  {name:"Winter Snow", box:"#e5edf5", ribbon:"#467ba6", backdrop:"#253c55"},
  {name:"Midnight", box:"#333a70", ribbon:"#e6c88a", backdrop:"#171a33"},
  {name:"Rose", box:"#a75479", ribbon:"#f8d8cd", backdrop:"#382139"},
  {name:"Emerald", box:"#237a66", ribbon:"#dfcb92", backdrop:"#132f2c"},
];
const initial: Gift = {
  recipient: "Someone special", sender: "", message: "The world is better with you in it.", occasion: "Just because",
  box_color: themes[2].box, ribbon_color: themes[2].ribbon, backdrop_color: themes[2].backdrop,
};
const occasions = ["Just because", "Birthday", "Christmas", "New Year", "Anniversary", "Thank you"];
const holidayMessages = ["May your Christmas be filled with warmth, laughter and little moments of magic.", "Sending you a little Christmas joy, wherever you are.", "Wishing you a beautiful Christmas and a wonderful New Year."];

export default function Studio({ livePayments, checkoutAvailable }: { livePayments: boolean; checkoutAvailable: boolean }) {
  const [newGift, setNewGift] = useState(initial);
  const [draft, setDraft] = useState<{ id: string; gift: Gift } | null>(null);
  const [previewVersion, setPreviewVersion] = useState(0);
  const [reward, setReward] = useState(false);
  const design = draft?.gift ?? newGift;

  function update(changes: Partial<Gift>) {
    if (draft) setDraft({ ...draft, gift: { ...draft.gift, ...changes } });
    else setNewGift((current) => ({ ...current, ...changes }));
  }

  function editDraft(id: string, savedGift: Gift) {
    setDraft({ id, gift: savedGift });
    setPreviewVersion((version) => version + 1);
    document.getElementById("gift-editor")?.focus();
  }

  function closeDraft() {
    setDraft(null);
    setPreviewVersion((version) => version + 1);
  }

  function reset() {
    playFeedback("tap");
    setNewGift(initial);
    setReward(false);
    setPreviewVersion((version) => version + 1);
  }

  return <main>
    <header className="top"><a className="brand" href="/">unboxily<span>✦</span></a><a className="studio-nav" href="#my-gifts">My Gifts</a></header>
    <section className="intro"><p className="eyebrow">A LITTLE MAGIC GOES A LONG WAY</p><h1>Make a moment.</h1><p>Design a surprise. Add your heart. Give them something to unwrap.</p></section>
    <div className="studio">
      <section id="gift-editor" className="panel editor" aria-label="Gift customization" tabIndex={-1}>
        <div className="sectionhead">
          <h2>{draft ? "Edit draft" : "Your gift"}</h2>
          {draft ? <button className="textbutton" onClick={closeDraft}>Cancel edit</button>
            : <button className="textbutton" onClick={reset}>Reset</button>}
        </div>
        <label>Occasion<select value={design.occasion} onChange={(event) => update({ occasion: event.target.value })}>
          {!occasions.includes(design.occasion) && <option>{design.occasion}</option>}
          {occasions.map((occasion) => <option key={occasion}>{occasion}</option>)}
        </select></label>
        <label>To<input maxLength={120} value={design.recipient} onChange={(event) => update({ recipient: event.target.value })} /></label>
        <label>From<input maxLength={120} placeholder="Your name (optional)" value={design.sender} onChange={(event) => update({ sender: event.target.value })} /></label>
        <label>Your message<textarea maxLength={4000} rows={4} value={design.message} onChange={(event) => update({ message: event.target.value })} />
          <small>{design.message.length}/4000</small>
        </label>
        {design.occasion === "Christmas" && <fieldset><legend>Christmas message inspiration</legend><div className="themes">
          {holidayMessages.map((message, index) => <button type="button" className="theme" key={message} onClick={() => update({ message })}>Message {index + 1}</button>)}
        </div></fieldset>}
        <fieldset><legend>Gift theme</legend><div className="themes">
          {themes.map((theme) => {
            const selected = design.backdrop_color.toLowerCase() === theme.backdrop;
            return <button type="button" key={theme.name} className={selected ? "theme selected" : "theme"} aria-pressed={selected} onClick={() => {
              playFeedback("select");
              update({ box_color: theme.box, ribbon_color: theme.ribbon, backdrop_color: theme.backdrop });
              setPreviewVersion((version) => version + 1);
            }}><span className="swatch" style={{ background: theme.box, borderColor: theme.ribbon }} />{theme.name}</button>;
          })}
        </div></fieldset>
        <div className="colors">
          <label>Box color<input type="color" value={design.box_color} onChange={(event) => update({ box_color: event.target.value })} /></label>
          <label>Ribbon color<input type="color" value={design.ribbon_color} onChange={(event) => update({ ribbon_color: event.target.value })} /></label>
        </div>
        {draft ? <button className="unwrap" type="submit" form="save-draft">Save changes</button> : (
          <label className="reward"><input type="checkbox" checked={reward} onChange={(event) => setReward(event.target.checked)} />
            <span><strong>Add a sample merchant surprise</strong><small>Demo only · no real voucher or monetary value</small></span>
          </label>
        )}
      </section>
      <section className="panel preview" aria-label="Gift preview" style={giftColors(design)}>
        <p className="eyebrow">Live preview</p>
        <GiftStage key={previewVersion} gift={design} sampleReward={!draft && reward} />
        <FeedbackSettings />
      </section>
    </div>
    <Account gift={design} draftId={draft?.id} onEdit={editDraft} onCloseDraft={closeDraft}
      livePayments={livePayments} checkoutAvailable={checkoutAvailable} />
    <footer>Don't just send a message. Send a moment. <span>•</span> Saved gifts are private.</footer>
  </main>;
}
