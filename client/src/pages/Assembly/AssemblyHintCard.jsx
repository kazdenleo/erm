/**
 * Карточка заказа на сборке FBS.
 * Собираемый заказ (prominent): крупно артикул, ячейка и сколько на полке,
 * справа — маркетплейс, номер, стикер и упаковка.
 * Последний собранный — обычный размер, открывается кнопкой.
 */

import React from 'react';
import {
  mergeComponentStock,
  onShelfLabel,
  stockOnShelf,
} from '../../utils/assemblyWarehouseStock';
import { marketplaceOrderIdForApi } from '../../utils/orderListGroupKey';
import { OrderStickerDisplay } from '../../components/orders/OrderStickerDisplay';
import { AddressBadge } from '../../components/addressStorage/AddressBadge';

function KindBadge({ kind }) {
  return (
    <span
      className={`assembly-next__kind${
        kind === 'Комплект' ? ' assembly-next__kind--kit' : ' assembly-next__kind--product'
      }`}
    >
      {kind}
    </span>
  );
}

function shelfLeft(stock, scanned) {
  if (!stock) return null;
  return Math.max(0, stockOnShelf(stock) - (Number(scanned) || 0));
}

function HintExtras({ packing, remaining }) {
  if (!packing && remaining == null) return null;
  return (
    <>
      {packing ? (
        <span className="assembly-hint-line__packing" title="Упаковка">
          {packing}
        </span>
      ) : null}
      {remaining != null ? (
        <span
          className={`assembly-hint-line__remaining${
            remaining > 0 ? '' : ' assembly-hint-line__remaining--done'
          }`}
        >
          {remaining > 0 ? `осталось ${remaining}` : 'готово'}
        </span>
      ) : null}
    </>
  );
}

function HintLine({
  article,
  quantity,
  stockLabel,
  shelfCount = null,
  remaining = null,
  packing = null,
  kit = false,
  address = null,
  prominent = false,
}) {
  if (prominent) {
    const shelfEmpty = shelfCount === 0;
    return (
      <div className={`assembly-hint-line assembly-hint-line--hero${kit ? ' assembly-hint-line--kit' : ''}`}>
        <div className="assembly-hero-cell">
          <span className="assembly-hero-cell__cap">Артикул</span>
          <span className="assembly-next__sku assembly-next__sku--hero">
            {article || '—'}
            {quantity > 0 ? (
              <span className="assembly-next__qty assembly-next__qty--hero">×{quantity}</span>
            ) : null}
          </span>
          <span className="assembly-hero-cell__extra">
            <HintExtras packing={packing} remaining={remaining} />
          </span>
        </div>
        <div className="assembly-hero-cell">
          <span className="assembly-hero-cell__cap">Ячейка</span>
          <span className="assembly-cell-hero">
            {address ? (
              <AddressBadge address={address} large title="Ячейка хранения" />
            ) : (
              <span className="assembly-hero-missing">—</span>
            )}
          </span>
        </div>
        <div
          className={`assembly-hero-cell assembly-hero-cell--shelf${
            shelfEmpty ? ' assembly-hero-cell--shelf-empty' : ''
          }`}
        >
          <span className="assembly-hero-cell__cap">На полке</span>
          <span className={`assembly-shelf-hero__n${shelfEmpty ? ' assembly-shelf-hero__n--empty' : ''}`}>
            {shelfCount == null ? '—' : shelfCount}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={`assembly-hint-line${kit ? ' assembly-hint-line--kit' : ''}`}>
      <span className="assembly-hint-line__left">
        <span className="assembly-next__sku">
          {article}
          {quantity > 0 ? <span className="assembly-next__qty">×{quantity}</span> : null}
        </span>
        {address ? <AddressBadge address={address} large title="Ячейка хранения" /> : null}
        <HintExtras packing={packing} remaining={remaining} />
      </span>
      {stockLabel ? (
        <span className="assembly-next__comp-stock muted-hint">{stockLabel}</span>
      ) : null}
    </div>
  );
}

function remainingFor(map, productId) {
  if (!(map instanceof Map)) return null;
  const pid = Number(productId);
  if (!Number.isFinite(pid) || !map.has(pid)) return null;
  return map.get(pid);
}

export function AssemblyHintCard({
  label,
  recommendation,
  hintStock,
  overlay,
  mpDisplay,
  emptyText,
  headerScan = null,
  scan = null,
  remainingByPid = null,
  showPacking = false,
  stickerAction = null,
  addressFor = null,
  prominent = false,
  headerAction = null,
  children = null,
}) {
  const addressOf = (productId) => {
    const pid = Number(productId);
    if (!addressFor || !Number.isFinite(pid) || pid <= 0) return null;
    return addressFor(pid, recommendation?.order?.warehouseId ?? recommendation?.order?.warehouse_id ?? null);
  };
  const header = (
    <div className="assembly-next__label">
      <span>{label}</span>
      {headerScan ? <div className="assembly-next__header-scan">{headerScan}</div> : null}
      {headerAction ? <div className="assembly-next__header-action">{headerAction}</div> : null}
    </div>
  );

  const cardClass = `assembly-hint-card${prominent ? ' assembly-hint-card--prominent' : ''}`;

  if (!recommendation) {
    return (
      <div className={`${cardClass} assembly-hint-card--empty`}>
        {header}
        <div className="assembly-next__skus assembly-next__skus--done">{emptyText}</div>
        {scan}
        {children}
      </div>
    );
  }

  const overlaySafe = overlay || { kitScanned: 0, byPid: new Map() };
  const items =
    Array.isArray(recommendation.items) && recommendation.items.length > 0
      ? recommendation.items
      : [recommendation];
  const multi = items.length > 1;
  const packingValues = Array.isArray(recommendation.packingValues)
    ? recommendation.packingValues
    : [String(recommendation.packingDisplayValue ?? '').trim()].filter(Boolean);
  // Разная упаковка у позиций — подписываем её у каждого комплекта, иначе легко упаковать не так.
  const packingPerItem = showPacking && packingValues.length > 1;
  const mp = mpDisplay?.(recommendation.order.marketplace);
  const orderNo =
    marketplaceOrderIdForApi(recommendation.rows, recommendation.order.marketplace) ||
    recommendation.order.orderId;
  const title = multi ? items.map((i) => i.productName).join(' + ') : recommendation.productName;

  const renderItem = (item, idx) => {
    const isPrimary = Number(item.productId) === Number(recommendation.productId);
    const itemStock = isPrimary ? hintStock : null;
    const merged = mergeComponentStock(item.components, hintStock?.components);
    return (
      <React.Fragment key={item.key || idx}>
        <HintLine
          prominent={prominent}
          kit={multi}
          article={item.article}
          quantity={item.quantity}
          address={addressOf(item.productId)}
          packing={packingPerItem ? item.packingDisplayValue || '—' : null}
          remaining={remainingFor(remainingByPid, item.productId)}
          shelfCount={shelfLeft(itemStock, overlaySafe.kitScanned)}
          stockLabel={
            itemStock
              ? onShelfLabel({
                  onShelf: stockOnShelf(itemStock),
                  scanned: overlaySafe.kitScanned,
                })
              : null
          }
        />
        {item.isKit && merged.length > 0 ? (
          <>
            <div
              className={`assembly-hint-line assembly-hint-line--section${
                prominent ? ' assembly-hint-line--section-hero' : ''
              }`}
            >
              Комплектующие
            </div>
            {merged.map((c, i) => {
              const pid = Number(c.productId ?? c.product_id ?? c.stock?.productId);
              const scanned =
                Number.isFinite(pid) && pid > 0 ? overlaySafe.byPid.get(pid) || 0 : 0;
              return (
                <HintLine
                  key={`${c.article}-${i}`}
                  prominent={prominent}
                  article={c.article}
                  quantity={c.quantity}
                  address={addressOf(pid)}
                  remaining={remainingFor(remainingByPid, pid)}
                  shelfCount={shelfLeft(c.stock, scanned)}
                  stockLabel={
                    c.stock
                      ? onShelfLabel({
                          onShelf: stockOnShelf(c.stock),
                          scanned,
                        })
                      : null
                  }
                />
              );
            })}
          </>
        ) : null}
      </React.Fragment>
    );
  };

  return (
    <div className={cardClass}>
      {header}
      <div className="assembly-next__name-row">
        <span className="assembly-next__name" title={title}>
          {title}
        </span>
        <KindBadge kind={recommendation.isKit ? 'Комплект' : 'Товар'} />
      </div>
      <div className="assembly-hint-cols">
        <div className="assembly-hint-cols__goods">
          <div className="assembly-hint-lines">{items.map(renderItem)}</div>
        </div>
        <dl className="assembly-hint-cols__order">
          <div className="assembly-hint-meta">
            <dt>Маркетплейс</dt>
            <dd>
              {mp ? (
                <span className={`mp-badge ${mp.badgeClass}`} title={mp.name} aria-label={mp.name}>
                  {mp.shortLabel}
                </span>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div className="assembly-hint-meta">
            <dt>Заказ</dt>
            <dd>{orderNo ? `№ ${orderNo}` : '—'}</dd>
          </div>
          <div className="assembly-hint-meta">
            <dt>Стикер</dt>
            <dd className="assembly-hint-meta__sticker">
              <OrderStickerDisplay order={recommendation.order} groupOrders={recommendation.rows} />
              {stickerAction}
            </dd>
          </div>
          {showPacking ? (
            <div className="assembly-hint-meta">
              <dt>Упаковка</dt>
              <dd>
                {packingPerItem ? (
                  <span className="assembly-hint-meta__packing-warn">
                    разная: {packingValues.join(', ')}
                  </span>
                ) : (
                  packingValues[0] || '—'
                )}
              </dd>
            </div>
          ) : null}
        </dl>
      </div>
      {scan}
      {children}
    </div>
  );
}
