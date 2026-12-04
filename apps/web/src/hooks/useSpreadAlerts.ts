import { useEffect, useRef } from "react";
import type { SpreadRow } from "@cad/shared";
import { playAlertChime, unlockAlertAudio } from "../lib/alertChime";

const STORAGE_ENABLED = "cad.alert.enabled";
const STORAGE_FROM = "cad.alert.fromPct";

/** Min gap between chimes when many links appear at once. */
const COOLDOWN_MS = 45_000;

export function loadAlertEnabled(): boolean {
  try {
    const v = localStorage.getItem(STORAGE_ENABLED);
    return v == null ? true : v === "1";
  } catch {
    return true;
  }
}

export function loadAlertFromPct(): number {
  try {
    const n = Number(localStorage.getItem(STORAGE_FROM));
    return Number.isFinite(n) ? n : 0.2;
  } catch {
    return 0.2;
  }
}

export function saveAlertEnabled(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_ENABLED, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function saveAlertFromPct(n: number): void {
  try {
    localStorage.setItem(STORAGE_FROM, String(n));
  } catch {
    /* ignore */
  }
}

/**
 * Soft chime when new spreads cross `fromPct`.
 * - One sound per cooldown window (no spam if many appear).
 * - Same spread id does not re-chime until it drops below threshold.
 * - Tab may be in background if audio was unlocked by a user gesture.
 */
export function useSpreadAlerts(
  candidates: SpreadRow[],
  opts: { enabled: boolean; fromPct: number },
): void {
  const armedRef = useRef<Set<string>>(new Set());
  const lastChimeRef = useRef(0);
  const candidatesRef = useRef(candidates);
  const optsRef = useRef(opts);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const primedRef = useRef(false);

  candidatesRef.current = candidates;
  optsRef.current = opts;

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const evaluate = () => {
      const { enabled, fromPct } = optsRef.current;
      if (!enabled) {
        armedRef.current.clear();
        clearTimer();
        return;
      }

      const above = candidatesRef.current.filter((s) => s.net_pct >= fromPct);
      const aboveIds = new Set(above.map((s) => s.id));

      for (const id of [...armedRef.current]) {
        if (!aboveIds.has(id)) armedRef.current.delete(id);
      }

      const fresh = above.filter((s) => !armedRef.current.has(s.id));
      if (!fresh.length) {
        clearTimer();
        return;
      }

      const now = Date.now();
      const wait = COOLDOWN_MS - (now - lastChimeRef.current);
      if (wait > 0) {
        if (!timerRef.current) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            evaluate();
          }, wait);
        }
        return;
      }

      lastChimeRef.current = now;
      for (const s of above) armedRef.current.add(s.id);
      clearTimer();
      void playAlertChime();
    };

    evaluate();
    return clearTimer;
  }, [candidates, opts.enabled, opts.fromPct]);

  useEffect(() => {
    if (!opts.enabled || primedRef.current) return;
    const unlock = () => {
      void unlockAlertAudio().then((ok) => {
        if (ok) primedRef.current = true;
      });
    };
    window.addEventListener("pointerdown", unlock, { once: true });
    return () => window.removeEventListener("pointerdown", unlock);
  }, [opts.enabled]);
}
