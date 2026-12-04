/** Plugin-owned xterm-256 palette and cosine breathing marker. */
export const UI_COLORS = {
  success: 35,
  error: 167,
  warning: 178,
  dim: 241,
  muted: 244,
} as const;

export type UiColor = keyof typeof UI_COLORS;

export const fg256 = (color: UiColor, text: string): string => `\x1b[38;5;${UI_COLORS[color]}m${text}\x1b[39m`;
export const pulse256 = (gray: number, text: string): string => `\x1b[38;5;${gray}m${text}\x1b[39m`;
export const spineSuccess = (text: string): string => fg256("success", text);

export const BREATH_MS = 1200;
const BREATH_LOW = 240, BREATH_HIGH = 253;

export function breath(now: number): number {
  return BREATH_LOW + Math.round((BREATH_HIGH - BREATH_LOW) * (1 - Math.cos((2 * Math.PI * now) / BREATH_MS)) / 2);
}
