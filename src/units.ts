export function round(value: number, decimals = 0): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function paceSecondsPerKm(speedMetersPerSecond: number | null | undefined): number | null {
  if (!speedMetersPerSecond) return null;
  return round(1000 / speedMetersPerSecond);
}

export function formatPace(secondsPerKm: number | null): string | null {
  if (secondsPerKm === null) return null;
  const minutes = Math.floor(secondsPerKm / 60);
  const seconds = Math.round(secondsPerKm % 60);
  return `${String(minutes)}:${String(seconds).padStart(2, "0")}/km`;
}

export function mapPresent<T, R>(value: T | null | undefined, map: (present: T) => R): R | null {
  return value === null || value === undefined ? null : map(value);
}
