declare module 'node:assert' {
  export const strict: {
    equal(actual: unknown, expected: unknown): void;
    throws(callback: () => unknown): void;
  };
}
