import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  TRUST_BAND_HINT_RU,
  TRUST_BAND_RU,
  type SpreadRow,
  type TrustStatsBundle,
} from "@cad/shared";
import {
  EXCHANGE_SHORT,
  EXCHANGE_TONE,
  coinIconUrl,
} from "../lib/assetIcons";
import { EXCHANGE_RU, MARKER_HINT_RU, MARKER_RU } from "../lib/i18n-ru";
import {
  markersTooltip,
  primaryMarker,
  secondaryMarkers,
} from "../lib/markers";
import {
  AGE_BAND_HINT_RU,
  AGE_BAND_RU,
  ageBandProgress,
  fmtAboveThresholdLong,
  fmtAboveThresholdShort,
  type ThresholdEpisode,
} from "../lib/thresholdEpisode";
import { trustForSpread } from "../lib/trust";
import { buildTradeSteps } from "../lib/tradeSteps";
import { TradeActions } from "./TradeActions";

const SIZE_MIN = 92;
const SIZE_MAX = 300;
const SIZE_RATIO = 3.2;
/** Below this diameter: ticker + % only (no icons / exchange chrome). */
const RICH_MIN = 130;
/** Gap between bubble edges (px) — hard separation target. */
const GAP = 10;
/** Radius ease rate (size first; layout follows). */
const R_LERP = 3.2;
/** Position ease toward pack target (slower than size). */
const POS_LERP = 2.4;
/** How often to recompute pack from settled radii (ms). */
const REPACK_MS = 420;
/** Radius delta (sum) that forces an early repack. */
const REPACK_R_EPS = 14;
/** Soft idle float — only when not interacting. */
const BREATHE_PX = 0.55;
/** Keep pin briefly after pointer leaves so click isn't stolen. */
const HOVER_HOLD_MS = 450;

type Packed = {
  id: string;
  x: number;
  y: number;
  r: number;
  spread: SpreadRow;
};

type SimNode = {
  id: string;
  x: number;
  y: number;
  r: number;
  targetR: number;
  packX: number;
  packY: number;
  spread: SpreadRow;
};

function fmtNetShort(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function fmtPriceShort(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1000) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toFixed(6);
}

function tokenBase(symbol: string): string {
  return symbol.split("/")[0] ?? symbol;
}

function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10_000) / 10_000;
}

function sizeByInterestRank(
  interest: number,
  sortedAsc: number[],
  quiet: boolean,
): number {
  const floor = quiet ? 84 : SIZE_MIN;
  const ceil = Math.min(
    quiet ? Math.round(84 * SIZE_RATIO) : SIZE_MAX,
    Math.round(floor * SIZE_RATIO),
  );
  if (sortedAsc.length <= 1) return Math.round((floor + ceil) / 2);
  let lo = 0;
  let hi = sortedAsc.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedAsc[mid]! < interest) lo = mid + 1;
    else hi = mid;
  }
  const t = lo / (sortedAsc.length - 1);
  const soft = Math.pow(t, 0.55);
  return Math.round(floor + soft * (ceil - floor));
}

/** Seed from previous layout when possible — avoids thrash / teleport. */
function packCircles(
  items: { id: string; r: number; spread: SpreadRow }[],
  width: number,
  height: number,
  prevPos?: Map<string, { x: number; y: number }>,
  pinnedIds?: Set<string>,
): Packed[] {
  if (!items.length || width < 40 || height < 40) return [];
  const pad = 8;
  const cx = width / 2;
  const cy = height / 2;
  const nodes: Packed[] = items.map((it, i) => {
    const prev = prevPos?.get(it.id);
    if (prev) {
      return {
        id: it.id,
        r: it.r,
        spread: it.spread,
        x: prev.x,
        y: prev.y,
      };
    }
    const a = hash01(it.id) * Math.PI * 2;
    const rad =
      0.12 * Math.min(width, height) +
      hash01(it.id + "r") * 0.28 * Math.min(width, height);
    const ang = a + i * 0.65;
    return {
      id: it.id,
      r: it.r,
      spread: it.spread,
      x: cx + Math.cos(ang) * rad * (0.35 + hash01(it.id + "x")),
      y: cy + Math.sin(ang) * rad * (0.35 + hash01(it.id + "y")),
    };
  });

  const pinned = pinnedIds ?? new Set<string>();
  const iterations = Math.min(140, 70 + nodes.length * 3);
  for (let iter = 0; iter < iterations; iter++) {
    // Near-hard separation (stronger late iterations)
    const strength = 0.72 + 0.28 * (iter / iterations);
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = a.r + b.r + GAP;
        if (dist < 1e-6) {
          dx = (hash01(a.id) - 0.5) * 0.02;
          dy = (hash01(b.id) - 0.5) * 0.02;
          dist = Math.hypot(dx, dy) || 0.02;
        }
        if (dist < minDist) {
          const overlap = minDist - dist;
          const push = (overlap / dist) * strength;
          const ux = dx * push;
          const uy = dy * push;
          const aPin = pinned.has(a.id);
          const bPin = pinned.has(b.id);
          if (aPin && bPin) {
            /* both frozen — skip */
          } else if (aPin) {
            b.x += ux;
            b.y += uy;
          } else if (bPin) {
            a.x -= ux;
            a.y -= uy;
          } else {
            const wa = b.r / (a.r + b.r);
            const wb = a.r / (a.r + b.r);
            a.x -= ux * wa;
            a.y -= uy * wa;
            b.x += ux * wb;
            b.y += uy * wb;
          }
        }
      }
    }
    for (const n of nodes) {
      if (pinned.has(n.id)) {
        n.x = Math.min(width - pad - n.r, Math.max(pad + n.r, n.x));
        n.y = Math.min(height - pad - n.r, Math.max(pad + n.r, n.y));
        continue;
      }
      n.x += (cx - n.x) * 0.022;
      n.y += (cy - n.y) * 0.022;
      n.x = Math.min(width - pad - n.r, Math.max(pad + n.r, n.x));
      n.y = Math.min(height - pad - n.r, Math.max(pad + n.r, n.y));
    }
  }
  // Center the overall mass (area-weighted) in the field — fixes left bias.
  centerClusterMass(nodes, cx, cy, pinned, pad, width, height);
  return nodes;
}

/** Shift free nodes so Σ(r²·pos) / Σ(r²) lands on field center. */
function centerClusterMass(
  nodes: { id: string; x: number; y: number; r: number }[],
  cx: number,
  cy: number,
  pinned: Set<string>,
  pad: number,
  width: number,
  height: number,
): void {
  let wSum = 0;
  let mx = 0;
  let my = 0;
  for (const n of nodes) {
    const w = n.r * n.r;
    wSum += w;
    mx += n.x * w;
    my += n.y * w;
  }
  if (wSum < 1e-6) return;
  const dx = cx - mx / wSum;
  const dy = cy - my / wSum;
  if (Math.hypot(dx, dy) < 0.5) return;
  for (const n of nodes) {
    if (pinned.has(n.id)) continue;
    n.x += dx;
    n.y += dy;
    n.x = Math.min(width - pad - n.r, Math.max(pad + n.r, n.x));
    n.y = Math.min(height - pad - n.r, Math.max(pad + n.r, n.y));
  }
}

/** Runtime collision pass — keeps display non-overlapping while r lerps. */
function resolveCollisions(
  nodes: SimNode[],
  width: number,
  height: number,
  pinned: Set<string>,
  rounds = 4,
): void {
  const pad = 8;
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = a.r + b.r + GAP;
        if (dist < 1e-6) {
          dx = 0.01;
          dy = 0.01;
          dist = Math.SQRT2 * 0.01;
        }
        if (dist >= minDist) continue;
        const push = ((minDist - dist) / dist) * 0.92;
        const ux = dx * push;
        const uy = dy * push;
        const aPin = pinned.has(a.id);
        const bPin = pinned.has(b.id);
        if (aPin && !bPin) {
          b.x += ux;
          b.y += uy;
        } else if (bPin && !aPin) {
          a.x -= ux;
          a.y -= uy;
        } else if (!aPin && !bPin) {
          const wa = b.r / (a.r + b.r);
          const wb = a.r / (a.r + b.r);
          a.x -= ux * wa;
          a.y -= uy * wa;
          b.x += ux * wb;
          b.y += uy * wb;
        }
      }
    }
    for (const n of nodes) {
      n.x = Math.min(width - pad - n.r, Math.max(pad + n.r, n.x));
      n.y = Math.min(height - pad - n.r, Math.max(pad + n.r, n.y));
    }
  }
}

function toneClass(spread: SpreadRow): string {
  const m = primaryMarker(spread.markers);
  if (m === "BLOCK" || m === "INSUFFICIENT") return "tone-bad";
  if (m === "STALE" || m === "THIN" || m === "BAL_STALE" || m === "CAUTION") {
    return spread.net_pct >= 0 ? "tone-warn" : "tone-bad";
  }
  if (spread.net_pct < 0) return "tone-bad";
  return "tone-good";
}

function CoinMark({ base, size }: { base: string; size: number }) {
  const [failed, setFailed] = useState(false);
  const url = coinIconUrl(base);
  if (!url || failed) {
    return (
      <span className="coin-fallback" style={{ width: size, height: size }}>
        {base.slice(0, 1)}
      </span>
    );
  }
  return (
    <img
      className="coin-img"
      src={url}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

function ExChip({ exchange }: { exchange: string }) {
  return (
    <span className={`ex-chip ${EXCHANGE_TONE[exchange] ?? ""}`}>
      {EXCHANGE_SHORT[exchange] ?? exchange.slice(0, 3)}
    </span>
  );
}

export function BubbleBoard({
  spreads,
  episodes,
  trustStats,
  selectedId,
  focusedId,
  onSelect,
  onClear,
  onOpenDetail,
  onLaunchRound,
  quiet,
}: {
  spreads: SpreadRow[];
  /** time-above board minNet, keyed by spread id */
  episodes?: Map<string, ThresholdEpisode>;
  trustStats?: TrustStatsBundle | null;
  selectedId: string | null;
  focusedId: string | null;
  /** Select bubble + open algorithm drawer */
  onSelect: (id: string) => void;
  onClear: () => void;
  /** Open full sidebar from drawer */
  onOpenDetail: (id: string) => void;
  /** Open guided-round wizard for this spread */
  onLaunchRound?: (spread: SpreadRow) => void;
  quiet?: boolean;
}) {
  const fieldRef = useRef<HTMLDivElement>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [fieldSize, setFieldSize] = useState({ w: 960, h: 520 });
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverHoldUntil = useRef(0);
  const hoveredIdRef = useRef<string | null>(null);
  const pinnedRef = useRef<Set<string>>(new Set());
  const simRef = useRef<Map<string, SimNode>>(new Map());
  const lastRepackAt = useRef(0);
  const lastPackRadii = useRef<Map<string, number>>(new Map());
  const lastMembershipRef = useRef("");
  const lastFieldKeyRef = useRef("");
  const fieldSizeRef = useRef(fieldSize);
  fieldSizeRef.current = fieldSize;
  const [visual, setVisual] = useState<
    Array<{ id: string; x: number; y: number; r: number; spread: SpreadRow }>
  >([]);

  const top = useMemo(() => spreads.slice(0, 40), [spreads]);
  hoveredIdRef.current = hoveredId;

  useEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setFieldSize({
        w: Math.max(320, Math.floor(r.width)),
        h: Math.max(400, Math.floor(r.height)),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keep pinned set in sync (hover hold + select/focus).
  useEffect(() => {
    const pinned = new Set<string>();
    if (hoveredId) pinned.add(hoveredId);
    if (selectedId) pinned.add(selectedId);
    if (focusedId) pinned.add(focusedId);
    if (!hoveredId && performance.now() < hoverHoldUntil.current) {
      /* hold last hover id via hoverHoldUntil handled in rAF */
    }
    pinnedRef.current = pinned;
  }, [hoveredId, selectedId, focusedId]);

  // Sync live spreads + target radii; do NOT re-pack every tick.
  useEffect(() => {
    const { w, h } = fieldSize;
    const interests = top.map((s) => s.interest).sort((a, b) => a - b);
    const sim = simRef.current;
    const seen = new Set<string>();
    const cx = w / 2;
    const cy = h / 2;

    for (const s of top) {
      seen.add(s.id);
      const targetR = sizeByInterestRank(s.interest, interests, !!quiet) / 2;
      const existing = sim.get(s.id);
      if (existing) {
        existing.spread = s;
        existing.targetR = targetR;
      } else {
        const a = hash01(s.id) * Math.PI * 2;
        const rad = 0.2 * Math.min(w, h) * (0.4 + hash01(s.id + "n"));
        const x = cx + Math.cos(a) * rad;
        const y = cy + Math.sin(a) * rad;
        sim.set(s.id, {
          id: s.id,
          spread: s,
          targetR,
          r: Math.max(16, targetR * 0.78),
          x,
          y,
          packX: x,
          packY: y,
        });
      }
    }
    for (const id of [...sim.keys()]) {
      if (!seen.has(id)) sim.delete(id);
    }

    // Labels update immediately via next visual frame.
    setVisual(
      [...sim.values()].map((n) => ({
        id: n.id,
        x: n.x,
        y: n.y,
        r: n.r,
        spread: n.spread,
      })),
    );
  }, [top, fieldSize.w, fieldSize.h, quiet]);

  // Simulation: size → occasional pack → soft position follow + hard collision.
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let running = true;
    let lastHoverId: string | null = null;
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

    const tick = (now: number) => {
      if (!running) return;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const { w, h } = fieldSizeRef.current;
      const sim = simRef.current;
      const nodes = [...sim.values()];
      if (!nodes.length) {
        raf = requestAnimationFrame(tick);
        return;
      }

      // Hover / select pin — freeze that bubble so it doesn't flee the cursor.
      const liveHover = hoveredIdRef.current;
      if (liveHover) {
        lastHoverId = liveHover;
        hoverHoldUntil.current = now + HOVER_HOLD_MS;
      }
      const pinned = new Set(pinnedRef.current);
      if (now < hoverHoldUntil.current && lastHoverId) {
        pinned.add(lastHoverId);
      }
      const interacting = pinned.size > 0;

      const rAlpha = 1 - Math.exp(-dt * (reduceMotion ? 14 : R_LERP));
      const pAlpha = 1 - Math.exp(-dt * (reduceMotion ? 12 : POS_LERP));

      // 1) Lerp radii toward targets (size drives layout).
      let rDelta = 0;
      for (const n of nodes) {
        const prev = n.r;
        n.r += (n.targetR - n.r) * rAlpha;
        rDelta += Math.abs(n.r - prev);
      }

      // 2) Repack from *current* radii when settled / membership / field change.
      //    Pause global reflow while user is interacting.
      const membershipKey = nodes
        .map((n) => n.id)
        .sort()
        .join("|");
      const needMembership =
        membershipKey !== lastMembershipRef.current ||
        lastFieldKeyRef.current !== `${w}x${h}`;
      const radiiSettled = rDelta < 0.35;
      const radiiMovedALot = (() => {
        let sum = 0;
        for (const n of nodes) {
          const prev = lastPackRadii.current.get(n.id);
          if (prev == null) return true;
          sum += Math.abs(n.r - prev);
        }
        return sum >= REPACK_R_EPS;
      })();
      const due = now - lastRepackAt.current > REPACK_MS;

      if (
        !interacting &&
        (needMembership || (due && (radiiSettled || radiiMovedALot)))
      ) {
        const items = nodes.map((n) => ({
          id: n.id,
          r: n.r,
          spread: n.spread,
        }));
        const prevPos = new Map(
          nodes.map((n) => [n.id, { x: n.x, y: n.y }] as const),
        );
        const packed = packCircles(items, w, h, prevPos, pinned);
        for (const p of packed) {
          const n = sim.get(p.id);
          if (!n) continue;
          n.packX = p.x;
          n.packY = p.y;
        }
        lastRepackAt.current = now;
        lastMembershipRef.current = membershipKey;
        lastFieldKeyRef.current = `${w}x${h}`;
        lastPackRadii.current = new Map(nodes.map((n) => [n.id, n.r]));
      }

      // 3) Soft follow pack targets (frozen nodes stay put).
      for (const n of nodes) {
        if (pinned.has(n.id)) continue;
        n.x += (n.packX - n.x) * pAlpha;
        n.y += (n.packY - n.y) * pAlpha;
      }

      // 4) Hard-ish collision on display radii (others move around pinned).
      resolveCollisions(nodes, w, h, pinned, interacting ? 6 : 4);

      // 5) Keep cluster mass centered (skip while interacting).
      if (!interacting) {
        // Soft continuous pull of the mass centroid toward field center.
        let wSum = 0;
        let mx = 0;
        let my = 0;
        for (const n of nodes) {
          const ww = n.r * n.r;
          wSum += ww;
          mx += n.x * ww;
          my += n.y * ww;
        }
        if (wSum > 1e-6) {
          const pull = 1 - Math.exp(-dt * 3.5);
          const dx = (w / 2 - mx / wSum) * pull;
          const dy = (h / 2 - my / wSum) * pull;
          if (Math.hypot(dx, dy) > 0.15) {
            for (const n of nodes) {
              if (pinned.has(n.id)) continue;
              n.x += dx;
              n.y += dy;
            }
          }
        }
        centerClusterMass(nodes, w / 2, h / 2, pinned, 8, w, h);
        // Sync pack anchors so follow doesn't pull back off-center.
        for (const n of nodes) {
          if (pinned.has(n.id)) continue;
          n.packX = n.x;
          n.packY = n.y;
        }
      }

      // Breathe is display-only (never mutates sim → no drift / flee).
      const breathe = reduceMotion || interacting ? 0 : BREATHE_PX;
      setVisual(
        nodes.map((n) => {
          let x = n.x;
          let y = n.y;
          if (breathe > 0 && !pinned.has(n.id)) {
            const phase = hash01(n.id) * Math.PI * 2;
            x += Math.sin(now * 0.0007 + phase) * breathe;
            y += Math.cos(now * 0.0006 + phase * 1.2) * breathe;
          }
          return {
            id: n.id,
            x,
            y,
            r: n.r,
            spread: n.spread,
          };
        }),
      );
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => {
      running = false;
      cancelAnimationFrame(raf);
    };
  }, []);

  const drawerSpread = selectedId
    ? (top.find((s) => s.id === selectedId) ??
      spreads.find((s) => s.id === selectedId) ??
      null)
    : null;

  useEffect(() => {
    if (!focusedId || !fieldRef.current) return;
    const el = fieldRef.current.querySelector<HTMLElement>(
      `[data-spread-id="${CSS.escape(focusedId)}"]`,
    );
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [focusedId]);

  const onEnter = (id: string) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    setHoveredId(id);
    hoverHoldUntil.current = performance.now() + HOVER_HOLD_MS;
  };
  const onLeaveBubble = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverHoldUntil.current = performance.now() + HOVER_HOLD_MS;
    hoverTimer.current = setTimeout(() => setHoveredId(null), HOVER_HOLD_MS);
  };
  const onLeaveField = () => {
    onLeaveBubble();
  };

  if (!top.length) {
    return (
      <div className="bubble-empty" role="status">
        Нет связок под фильтром · ждём котировки
      </div>
    );
  }

  return (
    <div className="bubble-stage is-full">
      <div
        className={`bubble-field ${quiet ? "is-quiet" : ""}`}
        ref={fieldRef}
        onMouseLeave={onLeaveField}
      >
        {visual.map((n) => {
          const s = n.spread;
          const marker = primaryMarker(s.markers);
          const d = n.r * 2;
          const targetR = simRef.current.get(s.id)?.targetR ?? n.r;
          const rich = Math.max(d, targetR * 2) >= RICH_MIN;
          const selected = s.id === selectedId;
          const focused = s.id === focusedId;
          const hovered = s.id === hoveredId;
          const base = tokenBase(s.symbol);
          const ep = episodes?.get(s.id);
          const trust = trustForSpread(s, ep, trustStats);
          const trustTitle = `Доверие ${TRUST_BAND_RU[trust.band]} (${trust.score}) · ${TRUST_BAND_HINT_RU[trust.band]} · ${trust.reasons
            .slice(0, 3)
            .map((r) => r.text)
            .join("; ")}`;
          const ageClass = ep ? `age-${ep.band}` : "";
          const ageP = ep ? ageBandProgress(ep.durationMs, ep.band) : 0;
          const ageTitle = ep
            ? `${AGE_BAND_RU[ep.band]} · ${fmtAboveThresholdLong(ep)} · ${AGE_BAND_HINT_RU[ep.band]}`
            : undefined;
          const ageShort = ep
            ? fmtAboveThresholdShort(ep.durationMs, ep.thresholdPct)
            : null;
          return (
            <button
              key={s.id}
              type="button"
              data-spread-id={s.id}
              className={`bubble ${toneClass(s)} marker-${marker} trust-${trust.band} ${rich ? "is-rich" : "is-compact"} ${selected ? "is-selected" : ""} ${focused ? "is-focused" : ""} ${hovered ? "is-hovered" : ""} ${ageClass}${s.priority_rank != null ? " is-priority" : ""}`}
              style={{
                width: d,
                height: d,
                left: n.x - n.r,
                top: n.y - n.r,
                zIndex:
                  selected || focused || hovered
                    ? 8
                    : s.priority_rank != null
                      ? 5
                      : 1,
                ["--bubble-size" as string]: `${d}px`,
                ["--age-p" as string]: String(ageP),
              }}
              onClick={() => {
                if (onLaunchRound) onLaunchRound(s);
                else onSelect(s.id);
              }}
              onMouseEnter={() => onEnter(s.id)}
              onMouseLeave={onLeaveBubble}
              onFocus={() => onEnter(s.id)}
              onBlur={onLeaveBubble}
              aria-pressed={selected}
              aria-label={`${s.symbol}, чистый ${fmtNetShort(s.net_pct)}, купить ${s.buy_exchange}, продать ${s.sell_exchange}, доверие ${TRUST_BAND_RU[trust.band]}${ep ? `, ${AGE_BAND_RU[ep.band]}, ${ageShort}` : ""}${s.priority_rank != null ? `, брать ${s.priority_rank}-м` : ""}${s.rebalance_fee_usdt != null && s.rebalance_fee_usdt > 0 ? `, добор USDT ≈ $${s.rebalance_fee_usdt.toFixed(2)}` : ""}`}
              title={[
                s.priority_rank != null
                  ? `Брать ${s.priority_rank}-м · priority ${s.priority_score ?? "—"} · ${(s.priority_reasons ?? []).slice(0, 3).join("; ")}`
                  : null,
                ageTitle,
                trustTitle,
                s.rebalance_fee_usdt != null && s.rebalance_fee_usdt > 0
                  ? `net уже с добором USDT ≈ $${s.rebalance_fee_usdt.toFixed(2)}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              {ep ? (
                <span className="bubble-age-ring" aria-hidden title={ageTitle} />
              ) : null}
              {s.priority_rank != null ? (
                <span
                  className="bubble-priority"
                  title={`Брать ${s.priority_rank}-м · ${(s.priority_reasons ?? []).join("; ")}`}
                >
                  {s.priority_rank === 1 ? "первым" : `#${s.priority_rank}`}
                </span>
              ) : null}
              {rich ? (
                <CoinMark base={base} size={Math.round(Math.min(36, d * 0.22))} />
              ) : null}
              <span className="bubble-net mono">{fmtNetShort(s.net_pct)}</span>
              <span className="bubble-sym">{base}</span>
              {rich && ageShort ? (
                <span className="bubble-age-chip mono" title={ageTitle ?? undefined}>
                  {ageShort}
                </span>
              ) : null}
              {rich ? (
                <span
                  className={`bubble-trust trust-${trust.band}`}
                  title={trustTitle}
                >
                  {trust.band === "high"
                    ? "дов↑"
                    : trust.band === "mid"
                      ? "дов·"
                      : "дов↓"}
                </span>
              ) : null}
              {rich ? (
                <span className="bubble-ex-row" aria-hidden>
                  <ExChip exchange={s.buy_exchange} />
                  <span className="bubble-ex-arrow">→</span>
                  <ExChip exchange={s.sell_exchange} />
                </span>
              ) : null}
              <span
                className="bubble-tag"
                title={markersTooltip(s.markers, MARKER_RU, MARKER_HINT_RU)}
              >
                {MARKER_RU[marker] ?? marker}
              </span>
            </button>
          );
        })}
      </div>

      {/* Guided flow: click opens wizard directly. Legacy drawer only without onLaunchRound. */}
      {!onLaunchRound && drawerSpread ? (
        <BubbleAlgoDrawer
          spread={drawerSpread}
          episode={episodes?.get(drawerSpread.id)}
          onClose={onClear}
          onOpenFull={() => onOpenDetail(drawerSpread.id)}
        />
      ) : null}
    </div>
  );
}

function BubbleAlgoDrawer({
  spread,
  episode,
  onClose,
  onOpenFull,
}: {
  spread: SpreadRow;
  episode?: ThresholdEpisode;
  onClose: () => void;
  onOpenFull: () => void;
}) {
  const buyEx = EXCHANGE_RU[spread.buy_exchange] ?? spread.buy_exchange;
  const sellEx = EXCHANGE_RU[spread.sell_exchange] ?? spread.sell_exchange;
  const token = tokenBase(spread.symbol);
  const blocked =
    spread.markers.includes("BLOCK") ||
    spread.markers.includes("INSUFFICIENT") ||
    spread.markers.includes("WITHDRAW_CLOSED") ||
    spread.markers.includes("DEPOSIT_CLOSED") ||
    spread.markers.includes("NO_ROUTE") ||
    spread.markers.includes("FEE_HIGH") ||
    spread.markers.includes("BELOW_MIN_WD");
  const marker = primaryMarker(spread.markers);
  const rest = secondaryMarkers(spread.markers, marker);
  const tip = markersTooltip(spread.markers, MARKER_RU, MARKER_HINT_RU);
  const steps = buildTradeSteps(spread, spread.transfer);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div
      className="bal-drawer-backdrop bubble-drawer-backdrop"
      onClick={onClose}
      role="presentation"
    >
      <aside
        className="bal-drawer bubble-algo-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Алгоритм ${spread.symbol}`}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="bal-drawer-head">
          <div>
            <h2>
              {spread.symbol} · алгоритм
            </h2>
            <p className="mono bubble-hint-meta">
              купить {buyEx} → продать {sellEx} · чистый{" "}
              {fmtNetShort(spread.net_pct)}
            </p>
            {episode ? (
              <p className="mono bubble-hint-meta age-line">
                {fmtAboveThresholdLong(episode)}
              </p>
            ) : null}
          </div>
          <button type="button" className="link-btn" onClick={onClose}>
            Закрыть
          </button>
        </header>

        <div className="side-markers">
          <span className={`marker marker-${marker} is-primary`} title={tip}>
            {MARKER_RU[marker] ?? marker}
          </span>
          {episode ? (
            <span
              className={`age-pill age-pill-${episode.band}`}
              title={AGE_BAND_HINT_RU[episode.band]}
            >
              {AGE_BAND_RU[episode.band]}
            </span>
          ) : null}
          {rest.length ? (
            <span className="marker-more" title={tip}>
              +{rest.length}
            </span>
          ) : null}
        </div>

        <div className="bubble-drawer-hero">
          <CoinMark base={token} size={40} />
          <div>
            <strong>
              {token} · {spread.symbol}
            </strong>
            <div className="mono bubble-hint-meta">
              маркер {MARKER_RU[marker] ?? marker}
              {episode
                ? ` · ${fmtAboveThresholdShort(episode.durationMs, episode.thresholdPct)}`
                : ""}
            </div>
          </div>
        </div>

        <section className="side-block">
          <div className="bubble-hint-row">
            <span className="bubble-hint-label buy">Что купить</span>
            <div>
              <strong>
                {token} на {buyEx}
              </strong>
              <div className="mono bubble-hint-meta">
                ≈ {fmtPriceShort(spread.buy_vwap)} USDT
              </div>
            </div>
          </div>
          <div className="bubble-hint-row">
            <span className="bubble-hint-label sell">Где продать</span>
            <div>
              <strong>на {sellEx}</strong>
              <div className="mono bubble-hint-meta">
                ≈ {fmtPriceShort(spread.sell_vwap)} USDT
              </div>
            </div>
          </div>
        </section>

        <section className="side-block">
          <h3>Шаги</h3>
          <ol className="bubble-hint-steps">
            {steps.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ol>
        </section>

        <section className="side-block">
          <h3>Биржи</h3>
          <TradeActions
            buyExchange={spread.buy_exchange}
            sellExchange={spread.sell_exchange}
            symbol={spread.symbol}
            disabled={blocked}
          />
          <button
            type="button"
            className="link-btn"
            style={{ marginTop: "0.65rem" }}
            onClick={onOpenFull}
          >
            Подробнее
          </button>
        </section>
      </aside>
    </div>,
    document.body,
  );
}
