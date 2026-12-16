/**
 * Набор количества у поставщика с любых складов: сначала самый ранний приезд,
 * только склады, которые успевают за maxWaitDays календарных дней.
 */

export function calendarDaysUntil(todayYmd, targetYmd) {
  const from = String(todayYmd || '').trim();
  const to = String(targetYmd || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  const [y1, m1, d1] = from.split('-').map((x) => parseInt(x, 10));
  const [y2, m2, d2] = to.split('-').map((x) => parseInt(x, 10));
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

/**
 * @param {number} needQty
 * @param {Array<{ warehouseName: string, stock: number, plannedDeliveryYmd: string, shipDate?: string|null }>} offers
 * @param {{ maxWaitDays: number, todayYmd: string }} opts
 */
export function allocateQtyByLeadDays(needQty, offers, { maxWaitDays, todayYmd } = {}) {
  const need = Math.max(0, Math.floor(Number(needQty) || 0));
  const wait = Math.max(0, Math.floor(Number(maxWaitDays) || 0));
  const today = String(todayYmd || '').trim();
  const merged = new Map();

  for (const offer of offers || []) {
    const ymd = String(offer?.plannedDeliveryYmd || '').trim();
    const warehouseName = String(offer?.warehouseName || '').trim();
    const stock = Math.max(0, Math.floor(Number(offer?.stock) || 0));
    if (!warehouseName || stock < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) continue;
    const days = calendarDaysUntil(today, ymd);
    if (days == null || days < 0 || days > wait) continue;
    const key = `${warehouseName}\0${ymd}`;
    const prev = merged.get(key);
    if (prev) {
      prev.stock += stock;
    } else {
      merged.set(key, {
        warehouseName,
        stock,
        plannedDeliveryYmd: ymd,
        shipDate: offer?.shipDate || null,
        days,
      });
    }
  }

  const ranked = [...merged.values()].sort((a, b) => {
    if (a.plannedDeliveryYmd !== b.plannedDeliveryYmd) {
      return a.plannedDeliveryYmd < b.plannedDeliveryYmd ? -1 : 1;
    }
    return b.stock - a.stock;
  });

  const allocations = [];
  let left = need;
  for (const row of ranked) {
    if (left <= 0) break;
    const take = Math.min(left, row.stock);
    if (take < 1) continue;
    allocations.push({
      warehouseName: row.warehouseName,
      quantity: take,
      plannedDeliveryYmd: row.plannedDeliveryYmd,
      shipDate: row.shipDate || null,
    });
    left -= take;
  }

  return { allocations, missing: left, bought: need - left };
}
