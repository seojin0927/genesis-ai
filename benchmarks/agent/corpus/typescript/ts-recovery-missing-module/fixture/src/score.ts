import { clamp } from './clamp';
export function normalizeScore(value: number): number { return clamp(value, 0, 100); }
