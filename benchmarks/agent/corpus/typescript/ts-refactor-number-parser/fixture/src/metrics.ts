export function parseLatency(raw: string): number {
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) throw new Error('invalid number');
  return value;
}
export function parseThroughput(raw: string): number {
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) throw new Error('invalid number');
  return value;
}
