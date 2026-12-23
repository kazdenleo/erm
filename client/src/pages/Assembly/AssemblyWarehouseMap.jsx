/**
 * Подсказка на сборке: фиксированный вид склада и ячейка текущего товара.
 * Схема открывается текстом «Показать маршрут» и снова закрывается на следующем заказе.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { addressStorageApi } from '../../services/addressStorage.api';
import { WarehouseIsoView } from '../AddressStorage/WarehouseIsoView';
import { groupRacks } from '../AddressStorage/addressStorageUtils';
import { hitsFromCodes, viewLayout } from '../AddressStorage/warehouseIso';
import { floorIdForAddress, normalizeFloors } from '../AddressStorage/warehouseStructure';
import '../AddressStorage/AddressStorage.css';

export function AssemblyWarehouseMap({
  warehouseId,
  codes = [],
  focusCode = '',
  ready = true,
  open = false,
  onReady = null,
}) {
  const [layout, setLayout] = useState(null);
  const [locations, setLocations] = useState([]);
  const [separator, setSeparator] = useState('-');
  const [levels, setLevels] = useState(null);

  useEffect(() => {
    if (!warehouseId) {
      setLayout(null);
      setLocations([]);
      return undefined;
    }
    let cancelled = false;
    Promise.all([
      addressStorageApi.getLayout(warehouseId),
      addressStorageApi.listLocations(warehouseId),
      addressStorageApi.listWarehouses(),
    ])
      .then(([nextLayout, nextLocations, warehouses]) => {
        if (cancelled) return;
        const wh = (warehouses || []).find((w) => Number(w.id) === Number(warehouseId));
        setLayout(nextLayout);
        setLocations(nextLocations || []);
        setSeparator(wh?.settings?.separator || '-');
        setLevels(wh?.settings?.levels || null);
      })
      .catch(() => {
        if (!cancelled) {
          setLayout(null);
          setLocations([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [warehouseId]);

  const racks = useMemo(() => groupRacks(locations, separator, levels), [locations, separator, levels]);
  const hits = useMemo(() => hitsFromCodes(locations, codes, separator, levels), [locations, codes, separator, levels]);
  const usedRackKeys = useMemo(
    () => [...new Set(hits.map((hit) => hit.rackKey).filter(Boolean))],
    [hits]
  );
  const focusHits = useMemo(() => {
    const code = focusCode || hits[0]?.code;
    const one = hits.filter((h) => h.code === code);
    return one.length ? one : hits;
  }, [hits, focusCode]);
  const floorLayout = useMemo(() => {
    if (!layout) return null;
    const floors = normalizeFloors(layout.floors);
    const floorId = floors.length > 1 ? floorIdForAddress(floors, hits.find((h) => h.floor)?.floor) : null;
    return viewLayout(layout, racks, floorId);
  }, [layout, racks, hits]);

  const canShow = Boolean(warehouseId && ready && layout && locations.length);

  useEffect(() => {
    onReady?.(canShow);
    return () => onReady?.(false);
  }, [canShow, onReady]);

  if (!canShow || !open) return null;

  return (
    <div className="assembly-warehouse-map">
      <WarehouseIsoView
        layout={floorLayout || layout}
        racks={racks}
        hits={focusHits}
        compact
        autoOpenHits
        aisleFocus
        usedRackKeys={usedRackKeys}
        focusCode={focusCode || focusHits[0]?.code || ''}
      />
    </div>
  );
}
