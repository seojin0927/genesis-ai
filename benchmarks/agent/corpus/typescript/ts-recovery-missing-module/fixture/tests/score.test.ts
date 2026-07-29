import { strict as assert } from 'node:assert';
import { normalizeScore } from '../src/score';
import { clamp } from '../src/clamp';
assert.equal(normalizeScore(150), 100);
assert.equal(normalizeScore(-1), 0);
assert.throws(() => clamp(1, 3, 2));
