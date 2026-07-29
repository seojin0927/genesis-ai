import { strict as assert } from 'node:assert';
import { fetchValue } from '../src/client';
import { executeWithRetry } from '../src/retryPolicy';
async function main(): Promise<void> {
  let attempts = 0;
  const value = await fetchValue(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error('transient');
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(attempts, 3);
  let failedAttempts = 0;
  try {
    await executeWithRetry(async () => { failedAttempts += 1; throw new Error(`failure-${failedAttempts}`); }, { maxAttempts: 2 });
    throw new Error('retry should have failed');
  } catch (error) {
    assert.equal((error as Error).message, 'failure-2');
  }
  assert.equal(failedAttempts, 2);
}
void main();
