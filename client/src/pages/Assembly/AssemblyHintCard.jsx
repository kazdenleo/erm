/**
 * Карточка заказа на сборке FBS: слева артикул, ячейка и остаток,
 * справа маркетплейс, номер, стикер и упаковка.
 * У собираемого заказа (readable) ячейка, количество и остаток крупнее.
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

function cellGroups(address) {
  if (address == null) return [];
  const raw = String(address).trim();
  if (!raw || raw === 'null' || raw === 'undefined' || raw === '—' || raw === '-') return [];
  return raw
    .split(/\s*,\s*/)
    .map((code) => code.split(/[-–—./\s·]+/).filter(Boolean))
    .filter((parts) => parts.length > 0);
}

function CellCode({ address }) {
  const groups = cellGroups(address);
  if (!groups.length) {
    return <span className="assembly-cell-read__n assembly-cell-read__n--empty">—</span>;
  }
  return (
    <span className="assembly-cell-read__n">
      {groups.map((parts, groupIndex) => (
        <span key={groupIndex} className="assembly-cell-read__code">
          {groupIndex > 0 ? <span className="assembly-cell-read__comma">, </span> : null}
          {parts.map((part, partIndex) => (
            <React.Fragment key={`${part}-${partIndex}`}>
              {partIndex > 0 ? (
                <span className="assembly-cell-read__dot" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <span className="assembly-cell-read__part">{part}</span>
            </React.Fragment>
          ))}
        </span>
      ))}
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
  readable = false,
}) {
  const shelfEmpty = shelfCount === 0;
  if (readable) {
    return (
      <div className={`assembly-hint-line assembly-hint-line--cols${kit ? ' assembly-hint-line--kit' : ''}`}>
        <span className="assembly-hint-line__left">
          <span className="assembly-next__sku">
            {article || '—'}
            <span className="assembly-next__qty">×{quantity > 0 ? quantity : '—'}</span>
          </span>
          <HintExtras packing={packing} remaining={remaining} />
        </span>
        <span className="assembly-cell-read" title="Ячейка хранения">
          <CellCode address={address} />
        </span>
        <span className={`assembly-shelf-read${shelfEmpty ? ' assembly-shelf-read--empty' : ''}`}>
          <span className="assembly-shelf-read__cap">в ячейке</span>
          <span className="assembly-shelf-read__n">{shelfCount == null ? '—' : shelfCount}</span>
        </span>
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
      {readable && shelfCount != null ? (
        <span className={`assembly-shelf-read${shelfEmpty ? ' assembly-shelf-read--empty' : ''}`}>
          <span className="assembly-shelf-read__cap">в ячейке</span>
          <span className="assembly-shelf-read__n">{shelfCount}</span>
        </span>
      ) : stockLabel ? (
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
  readable = false,
  assembledBy = '',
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

  const cardClass = `assembly-hint-card${readable ? ' assembly-hint-card--readable' : ''}`;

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
          readable={readable}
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
            <div className="assembly-hint-line assembly-hint-line--section">Комплектующие</div>
            {merged.map((c, i) => {
              const pid = Number(c.productId ?? c.product_id ?? c.stock?.productId);
              const scanned =
                Number.isFinite(pid) && pid > 0 ? overlaySafe.byPid.get(pid) || 0 : 0;
              return (
                <HintLine
                  key={`${c.article}-${i}`}
                  readable={readable}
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
            <dt>Заказ</dt>
            <dd className="assembly-hint-meta__order">
              {mp ? (
                <span className={`mp-badge ${mp.badgeClass}`} title={mp.name} aria-label={mp.name}>
                  {mp.shortLabel}
                </span>
              ) : (
                '—'
              )}
              <span>{orderNo ? `№ ${orderNo}` : '—'}</span>
            </dd>
          </div>
          <div className="assembly-hint-meta">
            <dt>Стикер</dt>
            <dd className="assembly-hint-meta__sticker">
              <OrderStickerDisplay order={recommendation.order} groupOrders={recommendation.rows} />
              {stickerAction}
            </dd>
          </div>
          {assembledBy ? (
            <div className="assembly-hint-meta">
              <dt>Собрал</dt>
              <dd>{assembledBy}</dd>
            </div>
          ) : null}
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
