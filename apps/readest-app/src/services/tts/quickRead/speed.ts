export const QUICK_READ_SPEED_MIN = 0.05;
export const QUICK_READ_SPEED_MAX = 2.0;
export const QUICK_READ_SPEED_STEP = 0.05;
export const QUICK_READ_SPEED_DEFAULT = 1.0;

export function snapQuickReadRate(rate: number): number {
  if (!Number.isFinite(rate)) return QUICK_READ_SPEED_DEFAULT;
  const clamped = Math.min(QUICK_READ_SPEED_MAX, Math.max(QUICK_READ_SPEED_MIN, rate));
  const snapped = Math.round(clamped / QUICK_READ_SPEED_STEP) * QUICK_READ_SPEED_STEP;
  return Math.min(QUICK_READ_SPEED_MAX, Math.max(QUICK_READ_SPEED_MIN, Number(snapped.toFixed(2))));
}

export function stepQuickReadRate(currentRate: number, deltaSteps: number): number {
  return snapQuickReadRate(snapQuickReadRate(currentRate) + deltaSteps * QUICK_READ_SPEED_STEP);
}

export function formatQuickReadRate(rate: number): string {
  if (!Number.isFinite(rate)) return '1.0×';
  const rounded = Number(rate.toFixed(2));
  if (Number.isInteger(rounded)) return `${rounded.toFixed(1)}×`;
  return `${rounded.toFixed(2).replace(/0$/, '')}×`;
}
