export function resolveTimeout(value: number | null | undefined): number {
  return value || 5000;
}
