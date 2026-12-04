import type {
  ExecutedTrade,
  ExchangeId,
  PnlSummary,
  RoundPreview,
} from "@cad/shared";
import { gatewayHttp } from "./apiBase";

function authHeaders(accessToken?: string | null): HeadersInit {
  const h: Record<string, string> = {
    "content-type": "application/json",
  };
  if (accessToken) h.Authorization = `Bearer ${accessToken}`;
  return h;
}

export type RebalanceInput = {
  mode: "equal_split" | "pick_sources";
  sources?: ExchangeId[];
};

export async function previewRound(params: {
  spreadId: string;
  amountUsdt: number;
  rebalance?: RebalanceInput;
  warnConfirmed?: boolean;
  accessToken?: string | null;
}): Promise<
  | { preview: RoundPreview }
  | { error: string; message: string; preview?: RoundPreview }
> {
  const res = await fetch(`${gatewayHttp()}/api/rounds/preview`, {
    method: "POST",
    credentials: "include",
    headers: authHeaders(params.accessToken),
    body: JSON.stringify({
      spread_id: params.spreadId,
      amount_usdt: params.amountUsdt,
      rebalance: params.rebalance,
      warn_confirmed: params.warnConfirmed ?? false,
    }),
  });
  const data = (await res.json()) as {
    preview?: RoundPreview;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "preview_failed",
      message: data.message ?? "Не удалось рассчитать круг",
      preview: data.preview,
    };
  }
  return { preview: data.preview! };
}

export async function startRound(params: {
  spreadId: string;
  amountUsdt: number;
  rebalance?: RebalanceInput;
  warnConfirmed?: boolean;
  accessToken?: string | null;
}): Promise<
  | { trade: ExecutedTrade; preview: RoundPreview }
  | { error: string; message: string; preview?: RoundPreview; trade?: ExecutedTrade }
> {
  const res = await fetch(`${gatewayHttp()}/api/rounds`, {
    method: "POST",
    credentials: "include",
    headers: authHeaders(params.accessToken),
    body: JSON.stringify({
      spread_id: params.spreadId,
      amount_usdt: params.amountUsdt,
      rebalance: params.rebalance,
      warn_confirmed: params.warnConfirmed ?? false,
    }),
  });
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    preview?: RoundPreview;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "start_failed",
      message: data.message ?? "Не удалось запустить круг",
      preview: data.preview,
      trade: data.trade,
    };
  }
  return { trade: data.trade!, preview: data.preview! };
}

export async function abortRound(
  id: string,
  accessToken?: string | null,
  opts?: { unwindConfirmed?: boolean },
): Promise<
  | { trade: ExecutedTrade; pnl?: PnlSummary }
  | { error: string; message: string; trade?: ExecutedTrade }
> {
  const res = await fetch(`${gatewayHttp()}/api/rounds/${id}/abort`, {
    method: "POST",
    credentials: "include",
    headers: authHeaders(accessToken),
    body: JSON.stringify({
      unwind_confirmed: Boolean(opts?.unwindConfirmed),
    }),
  });
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    pnl?: PnlSummary;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "abort_failed",
      message: data.message ?? "Не удалось остановить круг",
      trade: data.trade,
    };
  }
  return { trade: data.trade!, pnl: data.pnl };
}

export async function confirmWithdraw(
  id: string,
  accessToken?: string | null,
): Promise<{ trade: ExecutedTrade } | { error: string; message: string }> {
  const res = await fetch(
    `${gatewayHttp()}/api/rounds/${id}/confirm-withdraw`,
    {
      method: "POST",
      credentials: "include",
      headers: authHeaders(accessToken),
      // Fastify rejects empty body when Content-Type is application/json.
      body: "{}",
    },
  );
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "confirm_failed",
      message: data.message ?? "Не удалось подтвердить вывод",
    };
  }
  return { trade: data.trade! };
}

export async function confirmEqualize(
  id: string,
  accessToken?: string | null,
): Promise<{ trade: ExecutedTrade } | { error: string; message: string }> {
  const res = await fetch(
    `${gatewayHttp()}/api/rounds/${id}/confirm-equalize`,
    {
      method: "POST",
      credentials: "include",
      headers: authHeaders(accessToken),
      body: "{}",
    },
  );
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "confirm_failed",
      message: data.message ?? "Не удалось подтвердить equalize",
    };
  }
  return { trade: data.trade! };
}

export async function skipEqualize(
  id: string,
  accessToken?: string | null,
): Promise<{ trade: ExecutedTrade } | { error: string; message: string }> {
  const res = await fetch(
    `${gatewayHttp()}/api/rounds/${id}/skip-equalize`,
    {
      method: "POST",
      credentials: "include",
      headers: authHeaders(accessToken),
      body: "{}",
    },
  );
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "skip_failed",
      message: data.message ?? "Не удалось пропустить equalize",
    };
  }
  return { trade: data.trade! };
}
