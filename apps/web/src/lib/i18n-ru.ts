/** Короткие русские подписи UI (тикеры/биржи оставляем латиницей). */

export const HEALTH_RU: Record<string, string> = {
  online: "Онлайн",
  degraded: "Сбой",
  down: "Офлайн",
  reconnecting: "Переподключение",
};

export const MODE_RU: Record<string, string> = {
  live: "live",
  mock: "mock",
};

export const WS_STATUS_RU: Record<string, string> = {
  connecting: "подключение",
  open: "открыт",
  reconnecting: "переподключение",
  disconnected: "отключён",
};

export const MARKER_RU: Record<string, string> = {
  CLEAR: "ОК",
  CAUTION: "ОСТОРОЖНО",
  BLOCK: "СТОП",
  FAST: "БЫСТРО",
  STABLE: "СТОЙКО",
  THIN: "ТОНКИЙ",
  STALE: "УСТАРЕЛО",
  INSUFFICIENT: "МАЛО FREE",
  BAL_STALE: "БАЛАНС?",
  GAS_HIGH: "GAS",
  WITHDRAW_UNKNOWN: "ВЫВОД?",
  WITHDRAW_CLOSED: "ВЫВОД✕",
  DEPOSIT_CLOSED: "ВВОД✕",
  NO_ROUTE: "НЕТ СЕТИ",
  FEE_HIGH: "FEE↑",
  BELOW_MIN_WD: "MIN WD",
};

export const MARKER_HINT_RU: Record<string, string> = {
  CLEAR: "Можно смотреть к исполнению",
  CAUTION: "Есть предупреждения",
  BLOCK: "Не брать — риск / устаревшие данные",
  FAST: "Окно короткое — действовать быстро",
  STABLE: "Связка держится дольше",
  THIN: "Тонкий стакан относительно notional",
  STALE: "Котировки устарели",
  INSUFFICIENT:
    "Суммы free USDT на всех биржах не хватает на объём круга (даже с добором)",
  BAL_STALE: "Балансы устарели",
  GAS_HIGH: "Газ дорогой",
  WITHDRAW_UNKNOWN: "Статус ввода/вывода неизвестен или устарел",
  WITHDRAW_CLOSED: "Вывод монеты закрыт на бирже покупки",
  DEPOSIT_CLOSED: "Ввод монеты закрыт на бирже продажи",
  NO_ROUTE: "Нет общей сети перевода между биржами",
  FEE_HIGH: "Комиссия сети выше route_max_fee (по умолчанию $0.50)",
  BELOW_MIN_WD: "Объём круга меньше минимального вывода на сети",
};

export const EXCHANGE_RU: Record<string, string> = {
  bybit: "Bybit",
  gate: "Gate",
  bingx: "BingX",
  okx: "OKX",
  kucoin: "KuCoin",
  bitunix: "Bitunix",
  coinw: "CoinW",
  phemex: "Phemex",
  xt: "XT",
  blofin: "BloFin",
};
