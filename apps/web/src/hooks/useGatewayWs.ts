import { useCallback, useEffect, useRef, useState } from "react";
import type { WsServerMessage } from "@cad/shared";

export type ConnStatus =
  | "connecting"
  | "open"
  | "reconnecting"
  | "disconnected";

interface Options {
  onMessage: (msg: WsServerMessage) => void;
  /** Session token appended as ?access_token= for WS auth */
  accessToken?: string | null;
}

function withToken(url: string, token?: string | null): string {
  if (!token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}access_token=${encodeURIComponent(token)}`;
}

/** EMA alpha for clock offset — dampens one-off RTT glitches. */
const OFFSET_EMA = 0.35;

export function useGatewayWs(url: string, opts: Options) {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [lastSeq, setLastSeq] = useState(0);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  /** server_time − client Date.now(); apply to age displays when clocks drift. */
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const seqRef = useRef(0);
  const wsRef = useRef<WebSocket | null>(null);
  const attemptRef = useRef(0);
  const pingIdRef = useRef(0);
  const pendingPingRef = useRef<{ id: number; t0: number } | null>(null);
  const offsetEmaRef = useRef<number | null>(null);
  const onMessageRef = useRef(opts.onMessage);
  onMessageRef.current = opts.onMessage;
  const tokenRef = useRef(opts.accessToken);
  tokenRef.current = opts.accessToken;

  const sendPing = useCallback((ws: WebSocket) => {
    const id = (pingIdRef.current += 1);
    const t0 = Date.now();
    pendingPingRef.current = { id, t0 };
    ws.send(JSON.stringify({ type: "ping", id }));
  }, []);

  const connect = useCallback(() => {
    setStatus(attemptRef.current === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(withToken(url, tokenRef.current));
    wsRef.current = ws;

    ws.onopen = () => {
      attemptRef.current = 0;
      setStatus("open");
      ws.send(JSON.stringify({ type: "subscribe" }));
      if (seqRef.current > 0) {
        ws.send(
          JSON.stringify({ type: "resume", last_seq: seqRef.current }),
        );
      }
      sendPing(ws);
    };

    ws.onmessage = (ev) => {
      let msg: WsServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as WsServerMessage;
      } catch {
        return;
      }
      if ((msg as { type?: string }).type === "error") {
        setStatus("disconnected");
        return;
      }
      if (msg.type === "pong") {
        const clientNow = Date.now();
        const pending = pendingPingRef.current;
        const pingId =
          typeof (msg as { ping_id?: unknown }).ping_id === "number"
            ? (msg as { ping_id: number }).ping_id
            : undefined;
        // Only trust matched ping replies for clock math (ignore stale/unsolicited).
        if (
          pending &&
          (pingId == null || pingId === pending.id) &&
          typeof msg.server_time === "number" &&
          Number.isFinite(msg.server_time)
        ) {
          const rtt = clientNow - pending.t0;
          const mid = pending.t0 + rtt / 2;
          const sample = msg.server_time - mid;
          const prev = offsetEmaRef.current;
          const next =
            prev == null ? sample : prev + OFFSET_EMA * (sample - prev);
          offsetEmaRef.current = next;
          setClockOffsetMs(next);
          setLatencyMs(rtt);
          if (pingId === pending.id || pingId == null) {
            pendingPingRef.current = null;
          }
        }
        return;
      }
      if ("seq" in msg) {
        seqRef.current = msg.seq;
        setLastSeq(msg.seq);
      }
      onMessageRef.current(msg);
    };

    ws.onclose = () => {
      setStatus("reconnecting");
      attemptRef.current += 1;
      const base = Math.min(15_000, 400 * 2 ** Math.min(attemptRef.current, 5));
      const delay = base + Math.floor(Math.random() * 300);
      setTimeout(connect, delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }, [url, sendPing]);

  useEffect(() => {
    connect();
    const ping = setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendPing(ws);
      }
    }, 10_000);
    return () => {
      clearInterval(ping);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
      setStatus("disconnected");
    };
  }, [connect, opts.accessToken, sendPing]);

  return { status, lastSeq, latencyMs, clockOffsetMs };
}
