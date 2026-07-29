import { strict as assert } from 'node:assert';
import { resolveTimeout } from '../src/config';
assert.equal(resolveTimeout(0), 0);
assert.equal(resolveTimeout(null), 5000);
assert.equal(resolveTimeout(undefined), 5000);
assert.equal(resolveTimeout(250), 250);
