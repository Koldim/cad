/** Короткие русские подписи для UI (без англ. жаргона). */

import type { SkipReasonCode } from "./types";

export const POLICY_RU = {
  learning: "Обучение",
  earn: "Заработок",
} as const;

export const SKIP_RU: Record<SkipReasonCode, string> = {
  aes: "оценка",
  proven: "белый список",
  cooldown: "пауза",
  cash: "баланс",
  thin: "тонкий стакан",
  duplicate: "дубль",
  capacity: "лимит кругов",
  veto_expired: "окно отмены",
};

export function skipLabel(code: string): string {
  return SKIP_RU[code as SkipReasonCode] ?? code;
}
