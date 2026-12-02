import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveWildberriesOrderStatus } from '../src/services/orders.sync.service.js';

test('WB delivering_by_carrier maps to in_transit (cross-border)', () => {
  assert.equal(
    resolveWildberriesOrderStatus('complete', 'delivering_by_carrier', []),
    'in_transit'
  );
});

test('WB legacy accepted_by_carrier / sent_to_carrier still in_transit', () => {
  assert.equal(resolveWildberriesOrderStatus('complete', 'accepted_by_carrier', []), 'in_transit');
  assert.equal(resolveWildberriesOrderStatus('complete', 'sent_to_carrier', []), 'in_transit');
});

test('WB complete without logistics stays assembled', () => {
  assert.equal(resolveWildberriesOrderStatus('complete', 'waiting', []), 'assembled');
});
