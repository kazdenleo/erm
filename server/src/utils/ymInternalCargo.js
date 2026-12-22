/**
 * Внутренние грузоместа Яндекс.Маркета: официальный ярлык появляется после упаковки,
 * а на сборке нужен свой номер коробки.
 */

export function ymInternalCargoBarcode(supplyId, boxNo) {
  return `YM${Number(supplyId)}-${Number(boxNo)}`;
}

export function parseYmInternalCargoBoxNo(barcode, supplyId) {
  const code = String(barcode || '').trim();
  const id = Number(supplyId);
  if (!code || !Number.isFinite(id) || id <= 0) return null;
  const match = code.match(new RegExp(`^YM${id}-(\\d+)$`, 'i'));
  if (!match) return null;
  const boxNo = Number(match[1]);
  return Number.isInteger(boxNo) && boxNo > 0 ? boxNo : null;
}

export function isYmInternalCargoBarcode(barcode, supplyId) {
  return parseYmInternalCargoBoxNo(barcode, supplyId) != null;
}

export function ymSupplyCity(supply) {
  const cluster = String(supply?.placementCluster ?? supply?.placement_cluster ?? '').trim();
  if (cluster) return cluster;
  return String(supply?.marketplaceWarehouseName ?? supply?.marketplace_warehouse_name ?? '').trim();
}

export function ymSupplyNumber(supply) {
  const ext = String(supply?.externalShipmentNumber ?? supply?.external_shipment_number ?? '').trim();
  if (ext) return ext;
  return supply?.id != null ? String(supply.id) : '';
}

export function formatYmInternalCargoLabel(supply, barcode) {
  const boxNo = parseYmInternalCargoBoxNo(barcode, supply?.id);
  if (!boxNo) return null;
  const parts = [];
  const supplyNo = ymSupplyNumber(supply);
  if (supplyNo) parts.push(`№ ${supplyNo}`);
  const city = ymSupplyCity(supply);
  if (city) parts.push(city);
  parts.push(`короб ${boxNo}`);
  return parts.join(' · ');
}

export function nextYmInternalCargoBoxNo(barcodes, supplyId) {
  let max = 0;
  for (const barcode of barcodes || []) {
    const boxNo = parseYmInternalCargoBoxNo(barcode, supplyId);
    if (boxNo && boxNo > max) max = boxNo;
  }
  return max + 1;
}
