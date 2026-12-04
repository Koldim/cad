import type { SpreadRow, TransferRoute } from "@cad/shared";
import { EXCHANGE_RU } from "./i18n-ru";

function tokenBase(symbol: string): string {
  return symbol.split("/")[0] ?? symbol;
}

function fmtPx(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1000) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toFixed(6);
}

function networkLine(route: TransferRoute | null | undefined, token: string): string {
  if (!route) {
    return `Сеть вывода пока неизвестна — сверьте вручную на бирже для ${token}.`;
  }
  if (route.ok && route.network_label) {
    return `Сеть: ${route.network_label} · монета: ${token}`;
  }
  switch (route.reason) {
    case "withdraw_closed":
      return `Вывод ${token} закрыт на бирже покупки — связку не брать.`;
    case "deposit_closed":
      return `Ввод ${token} закрыт на бирже продажи — связку не брать.`;
    case "no_common_network":
      return `Нет общей сети для перевода ${token} между биржами.`;
    case "stale":
      return `Статус сетей устарел — перепроверьте ввод/вывод ${token} вручную.`;
    default:
      return `Статус сетей неизвестен — сверьте вручную сеть для ${token}.`;
  }
}

/**
 * Numbered operator steps for the selected spread — always derived from
 * buy/sell exchanges, token, live VWAP prices, and markers (not a static checklist).
 */
export function buildTradeSteps(
  spread: SpreadRow,
  route?: TransferRoute | null,
): string[] {
  const buyEx = EXCHANGE_RU[spread.buy_exchange] ?? spread.buy_exchange;
  const sellEx = EXCHANGE_RU[spread.sell_exchange] ?? spread.sell_exchange;
  const token = tokenBase(spread.symbol);
  const buyPx = fmtPx(spread.buy_vwap);
  const sellPx = fmtPx(spread.sell_vwap);
  const notional = Number.isFinite(spread.notional_usdt)
    ? spread.notional_usdt.toFixed(0)
    : "—";
  const gasHint = spread.markers.includes("GAS_HIGH")
    ? " Сейчас газ дорогой (маркер GAS) — учтите комиссию сети."
    : "";
  const net = networkLine(route ?? spread.transfer, token);

  return [
    `На ${buyEx} сверьте баланс USDT (для расчёта связки ≈ ${notional} USDT)`,
    `Купите ${token} (${spread.symbol}) на ${buyEx} по ≈ ${buyPx} USDT (кнопка «Купить»)`,
    `На ${buyEx} откройте вывод ${token} на адрес депозита ${sellEx}. ${net}${gasHint}`,
    `Выведите ${token} с ${buyEx} → ${sellEx} вручную (продукт не выводит средства)`,
    `Дождитесь зачисления ${token} на ${sellEx}`,
    `Продайте ${token} на ${sellEx} по ≈ ${sellPx} USDT (кнопка «Продать»)`,
    `Сверьте «Общий баланс» в UI — он должен измениться примерно на чистую прибыль связки`,
  ];
}
