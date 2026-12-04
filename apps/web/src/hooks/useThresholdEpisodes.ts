import { useEffect, useMemo, useRef, useState } from "react";
import type { SpreadRow } from "@cad/shared";
import {
  ageBandOf,
  type ThresholdEpisode,
} from "../lib/thresholdEpisode";

type EpState = {
  aboveSince: number;
  peakNetPct: number;
  thresholdPct: number;
};

/**
 * Track continuous episodes where enriched net_pct ≥ board minNet.
 * Resets when the threshold changes; drops when spread falls below or disappears.
 */
export function useThresholdEpisodes(
  spreads: SpreadRow[],
  thresholdPct: number,
): Map<string, ThresholdEpisode> {
  const stateRef = useRef(new Map<string, EpState>());
  const [tick, setTick] = useState(0);
  const thr = Number.isFinite(thresholdPct) ? thresholdPct : 0;

  useEffect(() => {
    stateRef.current.clear();
  }, [thr]);

  useEffect(() => {
    const now = Date.now();
    const st = stateRef.current;
    const alive = new Set<string>();

    for (const s of spreads) {
      alive.add(s.id);
      if (s.net_pct + 1e-12 >= thr) {
        const prev = st.get(s.id);
        if (!prev) {
          st.set(s.id, {
            aboveSince: now,
            peakNetPct: s.net_pct,
            thresholdPct: thr,
          });
        } else {
          st.set(s.id, {
            aboveSince: prev.aboveSince,
            peakNetPct: Math.max(prev.peakNetPct, s.net_pct),
            thresholdPct: thr,
          });
        }
      } else {
        st.delete(s.id);
      }
    }

    for (const id of [...st.keys()]) {
      if (!alive.has(id)) st.delete(id);
    }
  }, [spreads, thr]);

  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  return useMemo(() => {
    const now = Date.now();
    const out = new Map<string, ThresholdEpisode>();
    for (const s of spreads) {
      const raw = stateRef.current.get(s.id);
      if (!raw) continue;
      const durationMs = Math.max(0, now - raw.aboveSince);
      out.set(s.id, {
        spreadId: s.id,
        thresholdPct: thr,
        aboveSince: raw.aboveSince,
        peakNetPct: Math.max(raw.peakNetPct, s.net_pct),
        currentNetPct: s.net_pct,
        durationMs,
        band: ageBandOf(durationMs),
      });
    }
    return out;
    // tick forces duration/band refresh every second
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is intentional
  }, [spreads, thr, tick]);
}
