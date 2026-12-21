/**
 * Любое изменение складского количества должно пересчитать резерв:
 * может появиться свободный товар или уменьшиться наличие.
 * Резерв/снятие резерва и пакетные операции FBO сами ведут журнал резерва.
 */

function metaFlagTrue(value) {
  return value === true || value === 'true';
}

export function shouldRecalcReserveAfterStockMovement(type, meta = {}) {
  const t = String(type || '').trim().toLowerCase();
  if (t === 'reserve' || t === 'unreserve') return false;
  const m = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  if (metaFlagTrue(m.fbo_bulk_rebalance)) return false;
  if (metaFlagTrue(m.fbo_bulk_shipment)) return false;
  if (metaFlagTrue(m.skip_stock_side_effects)) return false;
  return true;
}
