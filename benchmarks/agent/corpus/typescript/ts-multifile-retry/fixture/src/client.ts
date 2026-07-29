export async function fetchValue(operation: () => Promise<string>): Promise<string> {
  return operation();
}
