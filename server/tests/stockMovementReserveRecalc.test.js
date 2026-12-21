import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRecalcReserveAfterStockMovement } from '../src/utils/stockMovementReserveRecalc.js';

test('обычное движение остатка пересчитывает резерв', () => {
  assert.equal(shouldRecalcReserveAfterStockMovement('receipt', {}), true);
  assert.equal(shouldRecalcReserveAfterStockMovement('shipment', {}), true);
  assert.equal(shouldRecalcReserveAfterStockMovement('transfer', {}), true);
  assert.equal(shouldRecalcReserveAfterStockMovement('inventory', {}), true);
  assert.equal(shouldRecalcReserveAfterStockMovement('manual', {}), true);
});

test('пропуск синхронизации с маркетплейсом не отменяет пересчёт резерва', () => {
  assert.equal(
    shouldRecalcReserveAfterStockMovement('receipt', { skip_marketplace_sync: true }),
    true
  );
  assert.equal(
    shouldRecalcReserveAfterStockMovement('receipt', {
      skip_marketplace_sync: true,
      fbo_supply_return: true,
    }),
    true
  );
});

test('запись резерва и пакетные операции FBO не запускают повторный пересчёт', () => {
  assert.equal(shouldRecalcReserveAfterStockMovement('reserve', {}), false);
  assert.equal(shouldRecalcReserveAfterStockMovement('unreserve', {}), false);
  assert.equal(
    shouldRecalcReserveAfterStockMovement('reserve', { fbo_bulk_rebalance: true }),
    false
  );
  assert.equal(
    shouldRecalcReserveAfterStockMovement('shipment', { fbo_bulk_shipment: true }),
    false
  );
  assert.equal(
    shouldRecalcReserveAfterStockMovement('receipt', { skip_stock_side_effects: true }),
    false
  );
});
