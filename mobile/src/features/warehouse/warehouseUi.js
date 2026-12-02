import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { productsApi, warehousesApi } from '../../api/erp';
import { errorMessage } from '../../api/client';
import { scanError, scanOk } from '../../lib/feedback';
import { colors } from '../../ui/theme';

export function isOwnWarehouse(w) {
  return w && String(w.type || '').toLowerCase() !== 'supplier' && !w.supplierId && !w.supplier_id;
}

export function useOwnWarehouses(organizationId) {
  const [warehouses, setWarehouses] = useState(null);
  const [warehouseId, setWarehouseId] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    warehousesApi.list(organizationId).then(
      (all) => {
        const list = (all || []).filter(isOwnWarehouse);
        setWarehouses(list);
        if (list.length === 1) setWarehouseId(list[0].id);
      },
      (e) => {
        setWarehouses([]);
        setError(errorMessage(e, 'Не удалось загрузить склады'));
      }
    );
  }, [organizationId]);

  const sorted = useMemo(
    () => [...(warehouses || [])].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ru')),
    [warehouses]
  );

  return { warehouses, sorted, warehouseId, setWarehouseId, error, setError };
}

export function WarehouseList({ warehouses, warehouseId, onSelect }) {
  if (!warehouses) return <Text style={styles.muted}>Загрузка складов…</Text>;
  if (!warehouses.length) return <Text style={styles.muted}>Нет доступных складов</Text>;
  return warehouses.map((w) => {
    const active = String(w.id) === String(warehouseId);
    return (
      <Pressable key={w.id} onPress={() => onSelect(w.id)} style={[styles.option, active && styles.optionActive]}>
        <Text style={[styles.optionText, active && styles.optionTextActive]}>{w.name || `Склад #${w.id}`}</Text>
      </Pressable>
    );
  });
}

/** Локальный список сканов: каждый штрихкод добавляет 1 шт. */
export function useScanLines() {
  const [lines, setLines] = useState([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const busyRef = useRef(false);

  const scan = (code) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMessage(null);
    productsApi
      .byBarcode(code)
      .then((product) => {
        const productId = Number(product?.id ?? product?.productId);
        if (!productId) throw new Error('Товар не найден');
        setLines((prev) => {
          const idx = prev.findIndex((l) => l.productId === productId);
          if (idx >= 0) {
            const next = prev.slice();
            next[idx] = { ...next[idx], quantity: next[idx].quantity + 1 };
            return next;
          }
          return [
            {
              productId,
              name: product.name || 'Без названия',
              sku: product.sku || '',
              quantity: 1,
            },
            ...prev,
          ];
        });
        setMessage({ kind: 'success', text: `+1 · ${product.name || product.sku || code}` });
        scanOk();
      })
      .catch((e) => {
        setMessage({ kind: 'error', text: `${code}: ${errorMessage(e, 'Товар не найден')}` });
        scanError();
      })
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  const setQty = (productId, quantity) => {
    const q = Math.max(0, Math.round(Number(quantity) || 0));
    setLines((prev) =>
      q <= 0 ? prev.filter((l) => l.productId !== productId) : prev.map((l) => (l.productId === productId ? { ...l, quantity: q } : l))
    );
  };

  return { lines, busy, message, setMessage, scan, setQty };
}

export function ScanLineList({ lines, onChangeQty }) {
  if (!lines.length) return <Text style={styles.muted}>Отсканируйте товар</Text>;
  return lines.map((line) => (
    <View key={line.productId} style={styles.line}>
      <View style={styles.flex}>
        <Text style={styles.lineTitle}>{line.name}</Text>
        {line.sku ? <Text style={styles.muted}>{line.sku}</Text> : null}
      </View>
      <View style={styles.qtyRow}>
        <Pressable onPress={() => onChangeQty(line.productId, line.quantity - 1)} style={styles.qtyBtn}>
          <Text style={styles.qtyBtnText}>−</Text>
        </Pressable>
        <Text style={styles.qty}>{line.quantity}</Text>
        <Pressable onPress={() => onChangeQty(line.productId, line.quantity + 1)} style={styles.qtyBtn}>
          <Text style={styles.qtyBtnText}>+</Text>
        </Pressable>
      </View>
    </View>
  ));
}

const styles = StyleSheet.create({
  muted: { fontSize: 14, color: colors.muted },
  option: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: colors.border },
  optionActive: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  optionText: { fontSize: 16, color: colors.text },
  optionTextActive: { color: colors.primary, fontWeight: '600' },
  line: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  flex: { flex: 1 },
  lineTitle: { fontSize: 16, fontWeight: '700', color: colors.text },
  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  qtyBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primarySoft,
  },
  qtyBtnText: { fontSize: 20, fontWeight: '700', color: colors.primary },
  qty: { minWidth: 28, textAlign: 'center', fontSize: 18, fontWeight: '700', color: colors.text },
});
