/**
 * «Пора пополнить запасы»: тот же расчёт, что и прогноз закупки.
 * Оставляет товары, у которых свободного запаса меньше порога предупреждения.
 */

import procurementForecastService from './procurementForecast.service.js';

const RUNWAY_URGENCY = ['out', 'critical', 'soon', 'ok'];

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function mskYmd(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(date);
}

function addDaysYmd(ymd, delta) {
  const [y, m, d] = ymd.split('-').map((x) => parseInt(x, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

class StockRunwayService {
  /**
   * @param {object} p
   * @param {number} p.profileId
   * @param {number|null} [p.warehouseId] один склад; по умолчанию все наши склады профиля
   * @param {number} [p.periodDays] за сколько дней считать расход
   * @param {number} [p.alertDays] «скоро закончится» — запаса меньше стольких дней
   * @param {number} [p.coverDays] на сколько дней предлагать заказ
   */
  async getRunway({ profileId, warehouseId = null, periodDays = 10, alertDays = 2, coverDays = 5, limit = 1000 } = {}) {
    const pid = Number(profileId);
    if (!Number.isFinite(pid) || pid < 1) throw httpError('Профиль не определён', 403);

    const days = clampInt(periodDays, 7, 120, 10);
    const alert = clampInt(alertDays, 1, 120, 2);
    const cover = clampInt(coverDays, 1, 180, 5);
    const criticalDays = Math.min(3, Math.max(1, alert - 1));
    const lim = clampInt(limit, 1, 5000, 1000);

    const toYmd = mskYmd(new Date());
    const fromYmd = addDaysYmd(toYmd, -(days - 1));
    const forecast = await procurementForecastService.getFbsForecast({
      profileId: pid,
      warehouseId: warehouseId || null,
      salesDateFrom: fromYmd,
      salesDateTo: toYmd,
      procurementDays: cover,
      bufferPercent: 0,
      excludeStockoutDays: true,
      seasonality: true,
      alertDays: alert,
      limit: 2000,
    });

    const rank = Object.fromEntries(RUNWAY_URGENCY.map((u, i) => [u, i]));
    const items = (forecast.items || [])
      .filter((row) => row.urgency && row.urgency !== 'ok')
      .map((row) => ({
        productId: row.productId,
        productName: row.productName,
        productSku: row.productSku,
        supplierId: row.supplierId,
        supplierName: row.supplierName,
        categoryId: row.categoryId,
        productType: row.productType,
        ordersQty: row.ordersQty,
        fboQty: row.fboQty,
        dailyRate: row.dailyRate,
        onHand: row.onHand,
        reserved: row.reserved,
        inKits: row.onHandInKits,
        available: row.stockCover,
        incoming: row.incoming,
        daysLeft: row.daysLeft,
        daysLeftWithIncoming: row.daysLeftWithIncoming,
        runOutDate: row.runOutDate,
        coveredByIncoming: row.coveredByIncoming,
        toOrder: row.toPurchase,
        orderMultiple: row.orderMultiple,
        urgency: row.urgency,
      }))
      .sort(
        (a, b) =>
          rank[a.urgency] - rank[b.urgency] ||
          Number(a.coveredByIncoming) - Number(b.coveredByIncoming) ||
          a.daysLeft - b.daysLeft ||
          b.dailyRate - a.dailyRate
      );

    const summary = { out: 0, critical: 0, soon: 0, coveredByIncoming: 0, toOrderUnits: 0 };
    for (const it of items) {
      summary[it.urgency] += 1;
      if (it.coveredByIncoming) summary.coveredByIncoming += 1;
      else summary.toOrderUnits += it.toOrder;
    }

    const wantWh = warehouseId != null && warehouseId !== '' ? Number(warehouseId) : null;
    return {
      params: { periodDays: days, alertDays: alert, coverDays: cover, criticalDays, warehouseId: wantWh },
      warehouses: forecast.warehouses || [],
      sources: forecast.sources || { orders: true, fboSupplies: true },
      summary,
      totalItems: items.length,
      items: items.slice(0, lim),
    };
  }
}

export default new StockRunwayService();
export { RUNWAY_URGENCY };
