/** Both Business report endpoints already send percentage points, including 0 and 1. */
export function readProgressPercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null;
}

const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function formatProgressPercent(value: number | null): string {
  const percent = readProgressPercent(value);
  if (percent === null) return '—';
  if (percent > 0 && percent < 0.01) return '<0.01%';
  if (percent > 99.99 && percent < 100) return '>99.99%';
  return `${decimal.format(percent)}%`;
}
