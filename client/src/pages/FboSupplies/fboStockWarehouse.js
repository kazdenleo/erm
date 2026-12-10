const KEY = 'fbo_supply_stock_warehouse_id';

export function readStockWarehouseId() {
  try {
    const n = Number(localStorage.getItem(KEY));
    return Number.isFinite(n) && n > 0 ? String(n) : '';
  } catch {
    return '';
  }
}

export function writeStockWarehouseId(id) {
  try {
    if (id == null || id === '') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(id));
  } catch {
    /* ignore */
  }
}
