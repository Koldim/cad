/** RU-only UI strings (VI/EN deferred). Tickers & exchange IDs stay Latin. */

export type Locale = "ru";

export const LOCALES: Locale[] = ["ru"];

export function asLocale(_v?: unknown): Locale {
  return "ru";
}

type Dict = Record<string, string>;

const ru: Dict = {
  brand_sub: "Терминал арбитража · lean panel",
  reconnect: "ПЕРЕПОДКЛЮЧЕНИЕ · показываем последние известные данные",
  clock_skew:
    "Расхождение часов с сервером — включите «Дата и время» → Set automatically",
  zone_a: "Биржи и free",
  zone_a_hint: "статус онлайн · Σ free · клик по free → детали",
  spreads: "Связки · interest",
  spreads_hint: "пузыри обновляются без F5 · клик → алгоритм",
  min_net: "Мин. %",
  category: "Категория",
  alert_from: "Уведомление от %",
  alert_on: "звук",
  only_clear: "только чистые",
  board_quality: "Фильтр",
  board_quality_all: "все · динамика",
  board_quality_route: "сеть известна",
  board_quality_clear: "к исполнению",
  logout: "Выйти",
  admin: "Админ",
  banner_default:
    "Только ручной мониторинг. Продукт не торгует и не выводит средства. Не финансовый совет.",
  loading: "Загрузка…",
};

export function t(_locale: Locale, key: string): string {
  return ru[key] ?? key;
}

export const MARKER_LABEL: Record<string, string> = {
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
};

export const CHAIN_LABEL: Record<string, string> = {
  arbitrum: "Arbitrum",
  base: "Base",
  bsc: "BSC",
  polygon: "Polygon",
};

export const WS_STATUS: Record<string, string> = {
  connecting: "подключение",
  open: "открыт",
  reconnecting: "переподключение",
  disconnected: "отключён",
};
