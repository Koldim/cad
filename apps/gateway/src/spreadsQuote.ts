import {
  DEFAULT_FEE_TABLE,
  RedisKeys,
  quoteSpreadAtNotional,
  type BookLevel,
  type DepthQuote,
  type ExchangeId,
  type FeeTable,
  type OrderBook,
} from "@cad/shared";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";

const DEFAULT_NOTIONALS = [100, 500, 2000, 5000, 10_000];

type BookRedis = {
  exchange?: ExchangeId;
  symbol?: string;
  bids?: BookLevel[];
  asks?: BookLevel[];
  ts?: number;
};

async function loadFees(redis: Redis): Promise<FeeTable> {
  try {
    const raw = await redis.get(RedisKeys.fees);
    if (!raw) return { ...DEFAULT_FEE_TABLE, taker: { ...DEFAULT_FEE_TABLE.taker } };
    const parsed = JSON.parse(raw) as FeeTable;
    return {
      taker: {
        bybit: Number(parsed.taker?.bybit ?? DEFAULT_FEE_TABLE.taker.bybit),
        gate: Number(parsed.taker?.gate ?? DEFAULT_FEE_TABLE.taker.gate),
        bingx: Number(parsed.taker?.bingx ?? DEFAULT_FEE_TABLE.taker.bingx),
        okx: Number(parsed.taker?.okx ?? DEFAULT_FEE_TABLE.taker.okx),
        kucoin: Number(parsed.taker?.kucoin ?? DEFAULT_FEE_TABLE.taker.kucoin),
        bitunix: Number(
          parsed.taker?.bitunix ?? DEFAULT_FEE_TABLE.taker.bitunix,
        ),
        coinw: Number(parsed.taker?.coinw ?? DEFAULT_FEE_TABLE.taker.coinw),
        phemex: Number(
          parsed.taker?.phemex ?? DEFAULT_FEE_TABLE.taker.phemex,
        ),
        xt: Number(parsed.taker?.xt ?? DEFAULT_FEE_TABLE.taker.xt),
        blofin: Number(parsed.taker?.blofin ?? DEFAULT_FEE_TABLE.taker.blofin),
      },
      withdraw_pct: Number(parsed.withdraw_pct ?? DEFAULT_FEE_TABLE.withdraw_pct),
    };
  } catch {
    return { ...DEFAULT_FEE_TABLE, taker: { ...DEFAULT_FEE_TABLE.taker } };
  }
}

async function loadBook(
  redis: Redis,
  exchange: ExchangeId,
  symbol: string,
): Promise<OrderBook | null> {
  const raw = await redis.get(RedisKeys.book(exchange, symbol));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as BookRedis;
    if (!parsed.bids?.length || !parsed.asks?.length) return null;
    return {
      exchange,
      symbol,
      bids: parsed.bids,
      asks: parsed.asks,
      ts: parsed.ts ?? Date.now(),
    };
  } catch {
    return null;
  }
}

export function registerSpreadQuoteRoutes(
  app: FastifyInstance,
  redis: Redis,
): void {
  app.post<{
    Body: {
      buy_exchange?: ExchangeId;
      sell_exchange?: ExchangeId;
      symbol?: string;
      notionals?: number[];
      withdraw_fee_usdt?: number | null;
    };
  }>("/api/spreads/quote", async (req, reply) => {
    const buy = req.body?.buy_exchange;
    const sell = req.body?.sell_exchange;
    const symbol = req.body?.symbol?.trim();
    if (!buy || !sell || !symbol || buy === sell) {
      return reply.code(400).send({
        error: "bad_request",
        message: "Нужны buy_exchange, sell_exchange и symbol",
      });
    }

    const rawNotionals = Array.isArray(req.body?.notionals)
      ? req.body.notionals
      : DEFAULT_NOTIONALS;
    const notionals = [
      ...new Set(
        rawNotionals
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > 0)
          .map((n) => Math.min(1_000_000, n)),
      ),
    ].slice(0, 8);
    if (!notionals.length) {
      return reply.code(400).send({
        error: "bad_request",
        message: "Пустой список объёмов",
      });
    }

    const [buyBook, sellBook, fees] = await Promise.all([
      loadBook(redis, buy, symbol),
      loadBook(redis, sell, symbol),
      loadFees(redis),
    ]);

    if (!buyBook || !sellBook) {
      return reply.code(404).send({
        error: "no_book",
        message: "Нет стакана для одной из ног связки",
      });
    }

    const withdrawFee =
      req.body?.withdraw_fee_usdt != null &&
      Number.isFinite(Number(req.body.withdraw_fee_usdt))
        ? Number(req.body.withdraw_fee_usdt)
        : null;

    const quotes: DepthQuote[] = notionals.map((n) =>
      quoteSpreadAtNotional({
        buyAsks: buyBook.asks,
        sellBids: sellBook.bids,
        notionalUsdt: n,
        buyFee: fees.taker[buy],
        sellFee: fees.taker[sell],
        withdrawFeeUsdt: withdrawFee,
        withdrawPct: withdrawFee == null ? fees.withdraw_pct : 0,
      }),
    );

    return {
      symbol,
      buy_exchange: buy,
      sell_exchange: sell,
      withdraw_fee_usdt: withdrawFee,
      book_ts: Math.min(buyBook.ts, sellBook.ts),
      quotes,
    };
  });
}
