/** Device-pixel slop prevents selection jitter from quantizing musical values. */
export const dragThreshold = 4;

export function isIntentionalDrag(startX: number, startY: number, x: number, y: number): boolean {
  return Math.hypot(x - startX, y - startY) >= dragThreshold;
}
