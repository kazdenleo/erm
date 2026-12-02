import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveWbSupplyWarehouseFields,
  normalizeWbSupplyClusterLabel,
  resolveWbPlacementCluster,
  wbAcceptedQtyWithCorrection,
  wbQtyFromGoodsRow,
  wbQtyFromSupplyDetails,
} from '../src/services/fboSuppliesImport.service.js';

test('resolveWbSupplyWarehouseFields uses supply details warehouseName', () => {
  const listRow = {
    supplyID: 39658634,
    preorderID: 51895542,
    statusID: 4,
  };
  const details = {
    warehouseID: 300862,
    warehouseName: 'СЦ Абакан 2',
    actualWarehouseID: 300862,
    actualWarehouseName: 'СЦ Абакан 2',
  };
  const fields = resolveWbSupplyWarehouseFields(listRow, details);
  assert.equal(fields.marketplaceWarehouseName, 'СЦ Абакан 2');
  assert.equal(fields.marketplaceWarehouseId, '300862');
  assert.equal(fields.shippingCluster, 'Абакан 2');
});

test('resolveWbSupplyWarehouseFields falls back when details missing', () => {
  const fields = resolveWbSupplyWarehouseFields(
    { warehouseName: 'Коледино', warehouseID: 507 },
    null
  );
  assert.equal(fields.marketplaceWarehouseName, 'Коледино');
  assert.equal(fields.shippingCluster, 'Коледино');
});

test('normalizeWbSupplyClusterLabel strips sorting center prefix', () => {
  assert.equal(normalizeWbSupplyClusterLabel('СЦ Абакан 2'), 'Абакан 2');
  assert.equal(normalizeWbSupplyClusterLabel('Новосемейкино'), 'Новосемейкино');
});

test('resolveWbPlacementCluster reads warehouse fields', () => {
  assert.equal(resolveWbPlacementCluster({ warehouseName: 'СЦ Абакан 2' }), 'СЦ Абакан 2');
});

test('wbAcceptedQtyWithCorrection adds correctedQuantity outside acceptedQuantity', () => {
  assert.equal(wbAcceptedQtyWithCorrection({ acceptedQuantity: 10, correctedQuantity: 2 }), 12);
  assert.equal(wbAcceptedQtyWithCorrection({ acceptedQuantity: 10 }), 10);
  assert.equal(wbAcceptedQtyWithCorrection({}), null);
  assert.equal(wbAcceptedQtyWithCorrection({ correctedQuantity: 3 }), 3);
});

test('wbQtyFromGoodsRow keeps declared quantity and falls back to accepted+corrected', () => {
  assert.equal(wbQtyFromGoodsRow({ quantity: 8, acceptedQuantity: 7, correctedQuantity: 1 }), 8);
  assert.equal(wbQtyFromGoodsRow({ acceptedQuantity: 7, correctedQuantity: 1 }), 8);
  assert.equal(wbQtyFromGoodsRow({ readyForSaleQuantity: 5, acceptedQuantity: 7 }), 5);
});

test('wbQtyFromSupplyDetails prefers declared quantity over acceptance correction', () => {
  assert.equal(
    wbQtyFromSupplyDetails({ quantity: 20, acceptedQuantity: 18, correctedQuantity: 1 }),
    20
  );
  assert.equal(wbQtyFromSupplyDetails({ acceptedQuantity: 18, correctedQuantity: 1 }), 19);
});
