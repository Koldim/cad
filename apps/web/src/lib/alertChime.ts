/** Soft short chime via Web Audio — no asset file. Needs a user gesture once. */

let ctx: AudioContext | null = null;
let unlocked = false;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AC =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  return ctx;
}

/** Call from a click/toggle so browsers allow sound in background later. */
export async function unlockAlertAudio(): Promise<boolean> {
  const c = getCtx();
  if (!c) return false;
  try {
    if (c.state === "suspended") await c.resume();
    unlocked = c.state === "running";
  } catch {
    unlocked = false;
  }
  return unlocked;
}

export function isAlertAudioUnlocked(): boolean {
  return unlocked && !!ctx && ctx.state === "running";
}

/** ~180ms soft two-tone blip, low volume. */
export async function playAlertChime(): Promise<void> {
  const c = getCtx();
  if (!c) return;
  try {
    if (c.state === "suspended") await c.resume();
  } catch {
    return;
  }
  unlocked = c.state === "running";
  if (!unlocked) return;

  const now = c.currentTime;
  const master = c.createGain();
  master.gain.setValueAtTime(0.0001, now);
  master.gain.exponentialRampToValueAtTime(0.045, now + 0.02);
  master.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
  master.connect(c.destination);

  const tone = (freq: number, start: number, dur: number) => {
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, start);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(1, start + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(g);
    g.connect(master);
    osc.start(start);
    osc.stop(start + dur + 0.02);
  };

  tone(523.25, now, 0.09); // C5
  tone(659.25, now + 0.07, 0.1); // E5
}
