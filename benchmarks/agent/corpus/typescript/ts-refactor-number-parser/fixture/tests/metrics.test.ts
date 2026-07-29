import { strict as assert } from 'node:assert';
import { parseLatency, parseThroughput } from '../src/metrics';
import { parseFiniteNumber } from '../src/parseFiniteNumber';
assert.equal(parseLatency(' 12.5 '), 12.5);
assert.equal(parseThroughput('8'), 8);
assert.equal(parseFiniteNumber(' 3 '), 3);
assert.throws(() => parseLatency('nan'));
