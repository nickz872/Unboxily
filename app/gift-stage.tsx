"use client";

import { useState } from "react";

import { playFeedback } from "./lib/haptics";
import type { Gift } from "./lib/gifts";

export default function GiftStage({ gift, sampleReward = false }: { gift: Gift; sampleReward?: boolean }) {
  const [opened, setOpened] = useState(false);

  return (
    <div className={"stage " + (opened ? "opened" : "")}>
      <p className="occasion">{gift.occasion}</p>
      <h2>For {gift.recipient.trim() || "you"}</h2>
      <div className="magic" aria-hidden="true"><span>✧</span><span>✦</span><span>✧</span></div>
      {opened ? (
        <div className="letter" aria-live="polite">
          <span className="heart" aria-hidden="true">♥</span>
          <p>{gift.message || "A little something for you."}</p>
          {gift.sender && <small>With love, {gift.sender}</small>}
          {sampleReward && (
            <div className="coupon">☕ Sample coffee voucher<br /><small>Preview only · not redeemable</small></div>
          )}
        </div>
      ) : (
        <div className="present" aria-hidden="true">
          <div className="bow"><i /><i /></div><div className="lid" /><div className="boxbody" />
        </div>
      )}
      <button className="unwrap" onClick={() => {
        playFeedback(opened ? "tap" : "success");
        setOpened(!opened);
      }}>
        {opened ? "Wrap it again" : "Unwrap your gift ✦"}
      </button>
    </div>
  );
}
