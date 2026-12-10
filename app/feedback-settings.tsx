"use client";

import { useEffect, useState } from "react";
import { feedbackEnabled, setFeedbackEnabled } from "./lib/haptics";

export function FeedbackSettings() {
  const [enabled, setEnabled] = useState({ vibration: true, sound: true });
  useEffect(() => {
    setEnabled({ vibration: feedbackEnabled("vibration"), sound: feedbackEnabled("sound") });
  }, []);

  function toggle(preference: keyof typeof enabled, checked: boolean) {
    setFeedbackEnabled(preference, checked);
    setEnabled(current => ({ ...current, [preference]: checked }));
  }

  return (
    <fieldset className="feedback-settings">
      <legend>Feedback</legend>
      <label><input type="checkbox" checked={enabled.vibration} onChange={event => toggle("vibration", event.target.checked)} /> Vibration</label>
      <label><input type="checkbox" checked={enabled.sound} onChange={event => toggle("sound", event.target.checked)} /> Sound</label>
    </fieldset>
  );
}
