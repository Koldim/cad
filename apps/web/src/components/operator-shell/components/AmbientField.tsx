import { useEffect, useRef } from "react";
import type { AutopilotMode } from "../types";

type Tint = { r: number; g: number; b: number };

const TINTS: Record<AutopilotMode, Tint> = {
  off: { r: 72, g: 88, b: 128 },
  advise: { r: 168, g: 108, b: 48 },
  armed: { r: 52, g: 148, b: 108 },
  halt: { r: 160, g: 56, b: 56 },
};

type Blob = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  phase: number;
  wobble: number;
};

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function mixTint(a: Tint, b: Tint, t: number): Tint {
  return {
    r: lerp(a.r, b.r, t),
    g: lerp(a.g, b.g, t),
    b: lerp(a.b, b.b, t),
  };
}

/** Soft volumetric fog + sparse drift filaments — own look, not a UI clone. */
export function AmbientField({ mode }: { mode: AutopilotMode }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modeRef = useRef(mode);
  const tintRef = useRef<Tint>({ ...TINTS[mode] });
  const targetRef = useRef<Tint>({ ...TINTS[mode] });

  modeRef.current = mode;
  targetRef.current = TINTS[mode];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return;

    let w = 0;
    let h = 0;
    let dpr = 1;
    let raf = 0;
    let running = true;
    const blobs: Blob[] = [];
    const filaments: { x0: number; y0: number; amp: number; speed: number; phase: number }[] =
      [];

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (blobs.length === 0) {
        const n = Math.max(5, Math.min(9, Math.floor((w * h) / 160_000)));
        for (let i = 0; i < n; i++) {
          blobs.push({
            x: Math.random() * w,
            y: Math.random() * h,
            vx: (Math.random() - 0.5) * 0.12,
            vy: (Math.random() - 0.5) * 0.1,
            r: 140 + Math.random() * 220,
            phase: Math.random() * Math.PI * 2,
            wobble: 0.35 + Math.random() * 0.55,
          });
        }
        for (let i = 0; i < 4; i++) {
          filaments.push({
            x0: Math.random() * w,
            y0: h * (0.15 + Math.random() * 0.7),
            amp: 28 + Math.random() * 48,
            speed: 0.00018 + Math.random() * 0.00022,
            phase: Math.random() * Math.PI * 2,
          });
        }
      }
    };

    const onVis = () => {
      if (document.hidden) {
        running = false;
        cancelAnimationFrame(raf);
      } else if (!running) {
        running = true;
        raf = requestAnimationFrame(frame);
      }
    };

    let t0 = performance.now();
    const frame = (now: number) => {
      if (!running) return;
      const dt = Math.min(40, now - t0);
      t0 = now;
      const t = now * 0.001;

      tintRef.current = mixTint(tintRef.current, targetRef.current, 0.04);
      const tint = tintRef.current;
      const pulse =
        modeRef.current === "armed"
          ? 0.55 + 0.45 * Math.sin(t * 0.9)
          : modeRef.current === "advise"
            ? 0.45 + 0.25 * Math.sin(t * 0.55)
            : 0.35;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = "#12141a";
      ctx.fillRect(0, 0, w, h);

      // deep radial wash
      const wash = ctx.createRadialGradient(
        w * 0.5,
        h * 0.18,
        0,
        w * 0.5,
        h * 0.45,
        Math.max(w, h) * 0.85,
      );
      wash.addColorStop(0, `rgba(${tint.r},${tint.g},${tint.b},${0.28 + pulse * 0.12})`);
      wash.addColorStop(0.55, `rgba(${tint.r * 0.45},${tint.g * 0.45},${tint.b * 0.55},0.12)`);
      wash.addColorStop(1, "rgba(18,20,26,0)");
      ctx.fillStyle = wash;
      ctx.fillRect(0, 0, w, h);

      ctx.globalCompositeOperation = "lighter";
      for (const b of blobs) {
        b.x += b.vx * (dt / 16);
        b.y += b.vy * (dt / 16);
        b.phase += 0.004 * (dt / 16);
        if (b.x < -b.r) b.x = w + b.r;
        if (b.x > w + b.r) b.x = -b.r;
        if (b.y < -b.r) b.y = h + b.r;
        if (b.y > h + b.r) b.y = -b.r;

        const rr = b.r * (0.85 + b.wobble * 0.15 * Math.sin(b.phase));
        const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, rr);
        const a = (0.14 + pulse * 0.1) * (0.75 + 0.25 * Math.sin(b.phase * 0.7));
        g.addColorStop(0, `rgba(${tint.r + 50},${tint.g + 40},${tint.b + 28},${a})`);
        g.addColorStop(0.45, `rgba(${tint.r},${tint.g},${tint.b},${a * 0.4})`);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(b.x, b.y, rr, 0, Math.PI * 2);
        ctx.fill();
      }

      // sparse filaments (fog ribbons, not UI rings)
      ctx.lineWidth = 1.25;
      for (const f of filaments) {
        ctx.beginPath();
        const span = w * 0.55;
        const steps = 28;
        for (let i = 0; i <= steps; i++) {
          const u = i / steps;
          const x = f.x0 - span * 0.5 + span * u;
          const y =
            f.y0 +
            Math.sin(u * Math.PI * 2 + t * f.speed * 1000 + f.phase) * f.amp +
            Math.sin(u * 5.2 + f.phase) * (f.amp * 0.25);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = `rgba(${tint.r + 70},${tint.g + 55},${tint.b + 45},${0.16 + pulse * 0.14})`;
        ctx.stroke();
      }

      ctx.globalCompositeOperation = "source-over";

      // soft vignette so content stays readable
      const vig = ctx.createRadialGradient(
        w * 0.5,
        h * 0.42,
        Math.min(w, h) * 0.25,
        w * 0.5,
        h * 0.5,
        Math.max(w, h) * 0.72,
      );
      vig.addColorStop(0, "rgba(18,20,26,0)");
      vig.addColorStop(1, "rgba(12,13,18,0.55)");
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, w, h);

      raf = requestAnimationFrame(frame);
    };

    resize();
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", onVis);
    raf = requestAnimationFrame(frame);

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="ambient"
      aria-hidden="true"
    />
  );
}
