/**
 * Межскладское перемещение в ячейку: скан ячейки куда → товары в список → один ПМ.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useAuth } from '../../context/AuthContext';
import { addressStorageApi, receiptsApi } from '../../api/erp';
import { errorMessage } from '../../api/client';
import { scanError, scanOk } from '../../lib/feedback';
import { ScanBar } from '../../components/ScanBar';
import { Banner, Button, Card, Field, Loading } from '../../ui/components';
import { colors } from '../../ui/theme';

function lineKey(productId, toLocationId) {
  return `${productId}:${toLocationId || ''}`;
}

export default function AddressTransferScreen() {
  const { organizationId } = useAuth();
  const busyRef = useRef(false);
  const [warehouses, setWarehouses] = useState(null);
  const [toWarehouseId, setToWarehouseId] = useState(null);
  const [fromWarehouseId, setFromWarehouseId] = useState(null);
  const [toLocation, setToLocation] = useState(null);
  const [lines, setLines] = useState([]);
  const [activeProduct, setActiveProduct] = useState(null);
  const [productInfo, setProductInfo] = useState(null);
  const [qty, setQty] = useState('1');
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    addressStorageApi.listWarehouses().then(
      (all) => {
        const list = (all || []).filter(
          (w) => organizationId == null || Number(w.organizationId) === Number(organizationId)
        );
        setWarehouses(list);
        const dest = list.filter((w) => w.settings?.enabled && w.settings?.trackQuantities);
        if (dest.length === 1) setToWarehouseId(dest[0].id);
      },
      (e) => {
        setWarehouses([]);
        setMessage({ kind: 'error', text: errorMessage(e, 'Не удалось загрузить склады') });
      }
    );
  }, [organizationId]);

  const destWarehouses = useMemo(
    () => (warehouses || []).filter((w) => w.settings?.enabled && w.settings?.trackQuantities),
    [warehouses]
  );

  const sourceWarehouses = useMemo(
    () =>
      (warehouses || []).filter(
        (w) =>
          Number(w.id) !== Number(toWarehouseId) &&
          Number(w.organizationId) ===
            Number((warehouses || []).find((x) => Number(x.id) === Number(toWarehouseId))?.organizationId)
      ),
    [warehouses, toWarehouseId]
  );

  const qtyOnWarehouse = useCallback((info, warehouseId) => {
    if (!info || warehouseId == null) return 0;
    const wh = (info.warehouses || []).find(
      (w) => Number(w.warehouseId) === Number(warehouseId)
    );
    if (!wh) return 0;
    // Свободный остаток (минус резерв), иначе весь on-hand.
    if (wh.availableQty != null && Number.isFinite(Number(wh.availableQty))) {
      return Math.max(0, Number(wh.availableQty) || 0);
    }
    return Math.max(0, Number(wh.warehouseQty) || 0);
  }, []);

  const sourceAvailable = useMemo(
    () => qtyOnWarehouse(productInfo, fromWarehouseId),
    [productInfo, fromWarehouseId, qtyOnWarehouse]
  );

  const qtyInCart = useCallback(
    (productId, locationId) => {
      const locId = locationId ?? toLocation?.id;
      return (
        lines.find(
          (l) =>
            Number(l.productId) === Number(productId) && Number(l.toLocationId) === Number(locId)
        )?.quantity || 0
      );
    },
    [lines, toLocation]
  );

  const resetDoc = useCallback(() => {
    setToLocation(null);
    setLines([]);
    setActiveProduct(null);
    setProductInfo(null);
    setQty('1');
  }, []);

  useEffect(() => {
    resetDoc();
    setFromWarehouseId(null);
    setMessage(null);
  }, [toWarehouseId, resetDoc]);

  useEffect(() => {
    if (!fromWarehouseId && sourceWarehouses.length === 1) {
      setFromWarehouseId(sourceWarehouses[0].id);
    }
  }, [fromWarehouseId, sourceWarehouses]);

  const pickBestSource = useCallback(
    (info) => {
      const ranked = sourceWarehouses
        .map((w) => ({ id: w.id, qty: qtyOnWarehouse(info, w.id) }))
        .sort((a, b) => b.qty - a.qty);
      const best = ranked.find((r) => r.qty > 0) || ranked[0] || null;
      if (best) setFromWarehouseId(best.id);
      return best;
    },
    [sourceWarehouses, qtyOnWarehouse]
  );

  const putLine = useCallback(
    (product, quantity, loc, availableOnSource) => {
      const location = loc || toLocation;
      if (!location?.id) {
        setMessage({ kind: 'error', text: 'Сначала отсканируйте ячейку куда' });
        return false;
      }
      const q = Math.floor(Number(quantity) || 0);
      if (q < 1) {
        setMessage({ kind: 'error', text: 'Укажите количество' });
        return false;
      }
      if (availableOnSource != null && q > availableOnSource) {
        setMessage({ kind: 'error', text: `На складе-источнике только ${availableOnSource} шт` });
        return false;
      }
      const toLocationId = Number(location.id);
      const toLocationCode = String(location.code || '').trim();
      setLines((prev) => {
        const rest = prev.filter(
          (l) =>
            !(
              Number(l.productId) === Number(product.id || product.productId) &&
              Number(l.toLocationId) === toLocationId
            )
        );
        return [
          ...rest,
          {
            productId: product.id || product.productId,
            sku: product.sku,
            name: product.name,
            quantity: q,
            toLocationId,
            toLocationCode,
            availableOnSource:
              availableOnSource != null ? Math.max(0, Number(availableOnSource) || 0) : null,
          },
        ];
      });
      setMessage(null);
      return true;
    },
    [toLocation]
  );

  const loadAndSelectProduct = useCallback(
    async (p, { autoAdd = false, addQty = 1 } = {}) => {
      const info = await addressStorageApi.productLocations(p.id);
      setActiveProduct(p);
      setProductInfo(info);

      let sourceId = fromWarehouseId;
      if (!sourceId) {
        const best = pickBestSource(info);
        sourceId = best?.id || null;
      }
      const available = qtyOnWarehouse(info, sourceId);
      const already = qtyInCart(p.id, toLocation?.id);
      const nextQty = autoAdd ? Math.max(1, already + Math.max(1, Number(addQty) || 1)) : Math.max(1, already || 1);
      const capped = available > 0 ? Math.min(nextQty, available) : nextQty;
      setQty(String(capped));

      if (autoAdd && toLocation?.id && sourceId && available > 0) {
        if (putLine(p, capped, toLocation, available)) {
          return { ok: true, qty: capped, available };
        }
        return { ok: false, available };
      }
      return { ok: true, qty: capped, available, deferred: true };
    },
    [fromWarehouseId, pickBestSource, qtyInCart, toLocation, putLine, qtyOnWarehouse]
  );

  const handleScan = useCallback(
    async (raw) => {
      const code = String(raw || '').trim();
      if (!code || !toWarehouseId || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setMessage(null);
      try {
        const r = await addressStorageApi.resolveScan(toWarehouseId, code);
        if (!r) {
          scanError();
          setMessage({ kind: 'error', text: `Не распознано: «${code}»` });
          return;
        }
        if (r.type === 'location' || r.location) {
          scanOk();
          setToLocation(r.location);
          setActiveProduct(null);
          setProductInfo(null);
          setQty('1');
          const stockItems = (Array.isArray(r.items) ? r.items : []).filter(
            (it) => it?.productId && Number(it.quantity) > 0
          );
          const assigned = (Array.isArray(r.assigned) ? r.assigned : []).filter((it) => it?.productId);
          const auto =
            stockItems.length === 1
              ? stockItems[0]
              : stockItems.length === 0 && assigned.length === 1
                ? assigned[0]
                : null;
          if (auto) {
            const res = await loadAndSelectProduct(
              { id: auto.productId, sku: auto.sku, name: auto.name },
              { autoAdd: false }
            );
            setMessage({
              kind: res.available > 0 ? 'success' : 'warning',
              text:
                res.available > 0
                  ? `Ячейка ${r.location.code}: ${auto.sku} — укажите кол-во или скан ШК (+1), затем «В список»`
                  : `Ячейка ${r.location.code}: ${auto.sku}, на источнике 0 шт — смените склад откуда`,
            });
          } else if (assigned.length > 0 && stockItems.length === 0) {
            setMessage({
              kind: 'warning',
              text: `Ячейка ${r.location.code}: закреплено ${assigned
                .map((a) => a.sku)
                .join(', ')} — отсканируйте товар`,
            });
          } else {
            setMessage({
              kind: 'success',
              text: `Ячейка ${r.location.code}: сканируйте товар`,
            });
          }
          return;
        }
        if (r.type === 'product' || r.product) {
          if (!toLocation?.id) {
            scanError();
            setMessage({ kind: 'error', text: 'Сначала отсканируйте ячейку куда' });
            return;
          }
          const p = { id: r.product.id, sku: r.product.sku, name: r.product.name };
          const res = await loadAndSelectProduct(p, { autoAdd: true, addQty: 1 });
          if (res.ok && !res.deferred) {
            scanOk();
            setMessage({
              kind: 'success',
              text: `${p.sku}: ${res.qty} шт → ${toLocation.code}. Ещё товар или «Создать документ».`,
            });
          } else if (res.available <= 0) {
            scanError();
            setMessage({ kind: 'error', text: `На складе-источнике только 0 шт (${p.sku})` });
          } else {
            scanOk();
          }
          return;
        }
        scanError();
        setMessage({ kind: 'error', text: 'Не распознано' });
      } catch (e) {
        scanError();
        setMessage({ kind: 'error', text: errorMessage(e, 'Ошибка скана') });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [toWarehouseId, toLocation, loadAndSelectProduct]
  );

  const addCurrentToList = () => {
    if (!toLocation?.id) {
      setMessage({ kind: 'error', text: 'Отсканируйте ячейку назначения' });
      return;
    }
    if (!activeProduct?.id) {
      setMessage({ kind: 'error', text: 'Отсканируйте товар' });
      return;
    }
    if (!fromWarehouseId) {
      setMessage({ kind: 'error', text: 'Выберите склад-источник' });
      return;
    }
    const quantity = Math.floor(Number(qty) || 0);
    if (quantity < 1) {
      setMessage({ kind: 'error', text: 'Укажите количество' });
      return;
    }
    if (quantity > sourceAvailable) {
      setMessage({ kind: 'error', text: `На складе-источнике только ${sourceAvailable} шт` });
      return;
    }
    if (!putLine(activeProduct, quantity, toLocation, sourceAvailable)) return;
    scanOk();
    setMessage({
      kind: 'success',
      text: `${activeProduct.sku}: ${quantity} шт → ${toLocation.code}. Скан следующего или документ.`,
    });
    setActiveProduct(null);
    setProductInfo(null);
    setQty('1');
  };

  const submit = async () => {
    if (!lines.length) {
      setMessage({ kind: 'error', text: 'Добавьте товары в список' });
      return;
    }
    if (!fromWarehouseId) {
      setMessage({ kind: 'error', text: 'Выберите склад-источник' });
      return;
    }
    const dest = (warehouses || []).find((w) => Number(w.id) === Number(toWarehouseId));
    const orgId = dest?.organizationId || organizationId;
    if (!orgId) {
      setMessage({ kind: 'error', text: 'Не определена организация' });
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const res = await receiptsApi.create({
        documentType: 'transfer',
        organizationId: Number(orgId),
        warehouseId: Number(fromWarehouseId),
        toWarehouseId: Number(toWarehouseId),
        lines: lines.map((l) => ({
          productId: l.productId,
          quantity: l.quantity,
          toLocationId: Number(l.toLocationId),
        })),
      });
      const receipt = res?.receipt || res;
      const num = receipt?.receipt_number || receipt?.receiptNumber || '';
      const totalQty = lines.reduce((s, l) => s + l.quantity, 0);
      scanOk();
      setMessage({
        kind: 'success',
        text: `ПМ ${num || ''} · ${lines.length} поз. / ${totalQty} шт`.trim(),
      });
      resetDoc();
    } catch (e) {
      scanError();
      setMessage({ kind: 'error', text: errorMessage(e, 'Не удалось оформить перемещение') });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (warehouses === null) return <Loading text="Загружаем склады…" />;

  const sourceName =
    sourceWarehouses.find((w) => String(w.id) === String(fromWarehouseId))?.name ||
    `Склад #${fromWarehouseId || '?'}`;
  const destName =
    destWarehouses.find((w) => String(w.id) === String(toWarehouseId))?.name ||
    `Склад #${toWarehouseId || '?'}`;
  const formatPlace = (whName, cellCode) => {
    const cell = String(cellCode || '').trim();
    return cell ? `${whName} · ${cell}` : whName;
  };

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.hint}>
        Ячейка куда → товар и количество → «В список» (или повторный скан ШК +1). Можно несколько позиций —
        в конце один документ перемещения.
      </Text>

      <Banner kind={message?.kind} text={message?.text} onClose={() => setMessage(null)} />

      <Card style={styles.gap}>
        <Text style={styles.section}>Склад куда</Text>
        {destWarehouses.length === 0 ? (
          <Text style={styles.muted}>Нет складов с учётом количества по ячейкам</Text>
        ) : (
          destWarehouses.map((w) => {
            const active = String(w.id) === String(toWarehouseId);
            return (
              <Pressable
                key={w.id}
                onPress={() => setToWarehouseId(w.id)}
                style={[styles.option, active && styles.optionActive]}
              >
                <Text style={[styles.optionText, active && styles.optionTextActive]}>
                  {w.name || `Склад #${w.id}`}
                </Text>
              </Pressable>
            );
          })
        )}
      </Card>

      {toWarehouseId ? (
        <>
          <Card style={styles.gap}>
            <Text style={styles.section}>Склад откуда</Text>
            <Text style={styles.muted}>Один источник на весь документ</Text>
            {sourceWarehouses.length === 0 ? (
              <Text style={styles.muted}>Нет другого склада той же организации</Text>
            ) : (
              sourceWarehouses.map((w) => {
                const active = String(w.id) === String(fromWarehouseId);
                const stock = productInfo ? qtyOnWarehouse(productInfo, w.id) : null;
                return (
                  <Pressable
                    key={w.id}
                    onPress={() => {
                      setFromWarehouseId(w.id);
                      if (stock != null && stock > 0) {
                        setQty(String(Math.min(stock, Math.max(1, Number(qty) || 1))));
                      }
                      setMessage(null);
                    }}
                    hitSlop={8}
                    style={[styles.option, active && styles.optionActive]}
                  >
                    <Text style={[styles.optionText, active && styles.optionTextActive]}>
                      {w.name}
                      {stock != null ? ` · ${stock} шт` : activeProduct ? ' · нет данных об остатке' : ''}
                    </Text>
                  </Pressable>
                );
              })
            )}
          </Card>

          <ScanBar
            onScan={handleScan}
            busy={busy}
            placeholder={
              toLocation ? 'Товар (+1 в список) или другая ячейка' : 'Сканируйте ячейку куда'
            }
          />

          <Card style={styles.gap}>
            <View style={styles.rowBetween}>
              <Text style={styles.section}>Ячейка куда</Text>
              {toLocation ? (
                <Button
                  title="Сбросить ячейку"
                  variant="secondary"
                  small
                  onPress={() => {
                    setToLocation(null);
                    setActiveProduct(null);
                    setProductInfo(null);
                    setQty('1');
                  }}
                  disabled={busy}
                />
              ) : null}
            </View>
            <Text style={styles.value}>
              {toLocation ? toLocation.code : '— отсканируйте штрихкод ячейки'}
            </Text>

            <Text style={styles.section}>Товар</Text>
            {activeProduct ? (
              <View style={styles.gap}>
                <Text style={styles.value}>
                  {activeProduct.sku} · {activeProduct.name}
                </Text>
                <Field
                  label="Количество"
                  value={qty}
                  onChangeText={setQty}
                  keyboardType="number-pad"
                  placeholder="шт"
                />
                {fromWarehouseId ? (
                  <Text style={styles.muted}>
                    Доступно на {sourceName}: {sourceAvailable} шт
                    {qtyInCart(activeProduct.id, toLocation?.id)
                      ? ` · уже в списке ${qtyInCart(activeProduct.id, toLocation?.id)}`
                      : ''}
                  </Text>
                ) : null}
                <Button
                  title="В список"
                  onPress={addCurrentToList}
                  disabled={
                    busy ||
                    !toLocation ||
                    !fromWarehouseId ||
                    Math.floor(Number(qty) || 0) < 1 ||
                    sourceAvailable < 1
                  }
                />
              </View>
            ) : (
              <Text style={styles.muted}>Отсканируйте штрихкод товара</Text>
            )}
          </Card>

          {lines.length ? (
            <Card style={styles.gap}>
              <Text style={styles.section}>В документе ({lines.length})</Text>
              {lines.map((l) => (
                <View key={lineKey(l.productId, l.toLocationId)} style={styles.lineRow}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={styles.itemTitle}>
                      {l.sku} · {l.quantity}
                      {l.availableOnSource != null ? ` из ${l.availableOnSource}` : ''} шт
                    </Text>
                    <Text style={styles.muted}>
                      {formatPlace(sourceName, null)} → {formatPlace(destName, l.toLocationCode)}
                    </Text>
                  </View>
                  <Button
                    title="Убрать"
                    variant="secondary"
                    small
                    disabled={busy}
                    onPress={() =>
                      setLines((prev) =>
                        prev.filter(
                          (x) =>
                            !(
                              Number(x.productId) === Number(l.productId) &&
                              Number(x.toLocationId) === Number(l.toLocationId)
                            )
                        )
                      )
                    }
                  />
                </View>
              ))}
              <Button
                title={busy ? 'Оформляю…' : 'Создать документ перемещения'}
                onPress={submit}
                loading={busy}
                disabled={!fromWarehouseId || !lines.length}
              />
              <Button title="Очистить список" variant="secondary" onPress={resetDoc} disabled={busy} />
            </Card>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 14, paddingBottom: 40 },
  hint: { fontSize: 15, color: colors.muted, lineHeight: 22 },
  gap: { gap: 10 },
  section: { fontSize: 17, fontWeight: '700', color: colors.text, marginTop: 4 },
  value: { fontSize: 16, color: colors.text },
  muted: { fontSize: 14, color: colors.muted },
  option: {
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
  },
  optionActive: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  optionText: { fontSize: 16, color: colors.text },
  optionTextActive: { fontWeight: '700', color: colors.primary },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  itemTitle: { fontSize: 16, fontWeight: '600', color: colors.text, flex: 1 },
  lineRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
});
