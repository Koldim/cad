import type { MouseEvent } from "react";
import type { ExchangeId } from "@cad/shared";
import { spotTradeUrl } from "../lib/exchangeLinks";

function stop(e: MouseEvent) {
  e.stopPropagation();
}

/** Купить / Продать deep-links to CEX spot pages. */
export function TradeActions({
  buyExchange,
  sellExchange,
  symbol,
  disabled,
}: {
  buyExchange: ExchangeId;
  sellExchange: ExchangeId;
  symbol: string;
  disabled?: boolean;
}) {
  const buyUrl = disabled ? null : spotTradeUrl(buyExchange, symbol);
  const sellUrl = disabled ? null : spotTradeUrl(sellExchange, symbol);

  return (
    <div className="trade-actions" onClick={stop} onMouseDown={stop}>
      {buyUrl ? (
        <a
          className="trade-btn trade-btn-buy"
          href={buyUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={`Купить на ${buyExchange}`}
          onClick={stop}
        >
          Купить
        </a>
      ) : (
        <span className="trade-btn trade-btn-disabled">Купить</span>
      )}
      {sellUrl ? (
        <a
          className="trade-btn trade-btn-sell"
          href={sellUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={`Продать на ${sellExchange}`}
          onClick={stop}
        >
          Продать
        </a>
      ) : (
        <span className="trade-btn trade-btn-disabled">Продать</span>
      )}
    </div>
  );
}
