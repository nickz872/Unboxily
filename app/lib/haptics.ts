type Cue = "tap" | "select" | "success" | "error";
type Preference = "vibration" | "sound";
type Tone = {
  frequency: number;
  endFrequency: number;
  duration: number;
  peak: number;
  type: OscillatorType;
};

const patterns: Record<Cue, number | number[]> = {
  tap: 10,
  select: 15,
  success: [12, 35, 18],
  error: [30, 25, 30],
};

const tones: Record<Cue, Tone> = {
  tap: { frequency: 220, endFrequency: 90, duration: 0.02, peak: 0.06, type: "sine" },
  select: { frequency: 320, endFrequency: 140, duration: 0.03, peak: 0.07, type: "triangle" },
  success: { frequency: 440, endFrequency: 587, duration: 0.06, peak: 0.07, type: "triangle" },
  error: { frequency: 150, endFrequency: 85, duration: 0.09, peak: 0.09, type: "sawtooth" },
};

const preferences = { vibration: true, sound: true };
let audio: AudioContext | undefined;

export function feedbackEnabled(preference: Preference) {
  try {
    const saved = window.localStorage.getItem(`unboxily-feedback-${preference}`);
    return saved === null ? preferences[preference] : saved === "on";
  } catch {
    return preferences[preference];
  }
}

export function setFeedbackEnabled(preference: Preference, enabled: boolean) {
  preferences[preference] = enabled;
  try {
    window.localStorage.setItem(`unboxily-feedback-${preference}`, enabled ? "on" : "off");
  } catch {
    // Keep the current page preference when storage is blocked.
  }
  if (preference === "vibration" && !enabled) vibrate(0);
}

function vibrate(pattern: number | number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Some browsers restrict or omit vibration.
  }
}

function playTone(tone: Tone, delay = 0) {
  const WebAudio = window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!WebAudio) return;

  try {
    const context = audio ??= new WebAudio();
    if (context.state === "suspended") void context.resume().catch(() => {});
    const start = context.currentTime + delay;
    const oscillator = context.createOscillator();
    const volume = context.createGain();

    oscillator.type = tone.type;
    oscillator.frequency.setValueAtTime(tone.frequency, start);
    oscillator.frequency.exponentialRampToValueAtTime(tone.endFrequency, start + tone.duration);
    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.linearRampToValueAtTime(tone.peak, start + 0.003);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + tone.duration);
    oscillator.connect(volume);
    volume.connect(context.destination);
    oscillator.onended = () => {
      oscillator.disconnect();
      volume.disconnect();
    };
    oscillator.start(start);
    oscillator.stop(start + tone.duration + 0.005);
  } catch {
    // Audio can be unavailable or blocked by the browser.
  }
}

export function playFeedback(cue: Cue) {
  if (typeof window === "undefined") return;
  if (feedbackEnabled("vibration")) vibrate(patterns[cue]);
  if (feedbackEnabled("sound")) {
    playTone(tones[cue]);
    if (cue === "success") {
      playTone({ frequency: 587, endFrequency: 784, duration: 0.07, peak: 0.07, type: "triangle" }, 0.045);
    }
  }
}
