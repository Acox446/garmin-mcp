import { mapPresent, round } from "../units.js";

export function comparison(current: number | null, previous: number | null, decimals: number) {
  const now = mapPresent(current, (value) => round(value, decimals));
  const before = mapPresent(previous, (value) => round(value, decimals));
  return {
    current: now,
    previous: before,
    change: now === null || before === null ? null : round(now - before, decimals),
    change_pct: now === null || before === null || before === 0 ? null : round(((now - before) / before) * 100, 1),
  };
}
