/**
 * Справочник ячеек: фильтры, генератор, редактирование, массовые действия, этикетки, импорт закрепления.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/common/Button/Button';
import { ToastOnly } from '../../context/UiFeedbackContext.jsx';
import { Modal } from '../../components/common/Modal/Modal';
import api from '../../services/api';
import { addressStorageApi, addressStorageError } from '../../services/addressStorage.api';
import {
  locationProductMatchesSearch,
  normalizeProductSearchQuery,
} from '../../utils/productSearch';
import { getLabelPrinter } from '../../utils/labelPrinterSettings.js';
import {
  canReachPrintHelper,
  normalizePrintHelperBase,
  printViaPrintHelper,
} from '../../utils/printHelperClient.js';
import {
  cachePrintHelperUrl,
  resolvePrintHelperUrl,
} from '../../hooks/useProductLabelPrint.js';
import { AssignProductModal } from './AssignProductModal';
import {
  LOCATION_TYPE_LABELS,
  STORAGE_KIND_LABELS,
  assignedCellProducts,
  downloadBlob,
  splitAddress,
  compareText,
  compareParts,
} from './addressStorageUtils';

import { appConfirm, appPrompt } from '../../utils/uiFeedback.js';

const PAGE = 300;

const OCCUPANCY_OPTIONS = [
  { value: 'empty', label: 'Пустые' },
  { value: 'busy', label: 'Занятые' },
  { value: 'inactive', label: 'Отключённые' },
];

function OccupancyFilter({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const selected = Array.isArray(value) ? value : [];

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = (key) => {
    if (!key) {
      onChange([]);
      return;
    }
    onChange(selected.includes(key) ? selected.filter((item) => item !== key) : [...selected, key]);
  };

  const label = selected.length
    ? OCCUPANCY_OPTIONS.filter((opt) => selected.includes(opt.value))
        .map((opt) => opt.label)
        .join(', ')
    : 'Все';

  return (
    <div className="address-occupancy" ref={rootRef}>
      <button
        type="button"
        className={`address-occupancy__trigger${open ? ' is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
      </button>
      {open ? (
        <div className="address-occupancy__menu" role="listbox" aria-multiselectable="true">
          <label className="address-occupancy__option">
            <input type="checkbox" checked={selected.length === 0} onChange={() => toggle('')} />
            Все
          </label>
          {OCCUPANCY_OPTIONS.map((opt) => (
            <label key={opt.value} className="address-occupancy__option">
              <input
                type="checkbox"
                checked={selected.includes(opt.value)}
                onChange={() => toggle(opt.value)}
              />
              {opt.label}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function locationSkuKey(loc) {
  const withSku = assignedCellProducts(loc).filter((p) => String(p?.sku || '').trim());
  return String(withSku[0]?.sku || '').trim();
}

function compareLocationsBySku(a, b) {
  const as = locationSkuKey(a);
  const bs = locationSkuKey(b);
  if (!as && bs) return 1;
  if (as && !bs) return -1;
  return compareText(as, bs) || compareParts(a.parts, b.parts);
}
const LEVEL_HINTS = ['A-C', '01-10', '1-5', '1-4', '1-3', '1-2'];
const CELL_LABELS_PAGE_MODE_LS = 'erm_cell_labels_page_mode';

function readCellLabelsPageMode(warehouseId) {
  try {
    const raw = localStorage.getItem(`${CELL_LABELS_PAGE_MODE_LS}_${warehouseId}`);
    if (raw === 'a4' || raw === 'single') return raw;
  } catch {
    /* ignore */
  }
  return 'single';
}

function GenerateModal({ isOpen, onClose, warehouseId, settings, onDone }) {
  const [values, setValues] = useState([]);
  const [type, setType] = useState('storage');
  const [storageKind, setStorageKind] = useState('shelf');
  const [capacity, setCapacity] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (isOpen) {
      setValues(settings.levels.map(() => ''));
      setPreview(null);
      setError(null);
    }
  }, [isOpen, settings.levels]);

  const body = (dryRun) => ({
    levels: values,
    type,
    storageKind,
    capacity: capacity === '' ? null : Number(capacity),
    dryRun,
  });

  const doPreview = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await addressStorageApi.generateLocations(warehouseId, body(true)));
    } catch (e) {
      setError(addressStorageError(e).message);
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  const doCreate = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await addressStorageApi.generateLocations(warehouseId, body(false));
      await onDone?.(r);
      onClose();
    } catch (e) {
      setError(addressStorageError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Создать ячейки" size="medium">
      <p className="muted-hint mt-0">
        Для каждого уровня перечислите значения: диапазон <code>1-10</code>, с нулями <code>01-12</code>, буквы{' '}
        <code>A-D</code> или список <code>A,B,F</code>. Будут созданы все сочетания; существующие пропускаются.
      </p>
      <div className="address-generate">
        {settings.levels.map((l, i) => (
          <label key={i} className="address-generate__row">
            <span>{l.label}</span>
            <input
              className="form-control form-control-sm"
              value={values[i] ?? ''}
              placeholder={LEVEL_HINTS[i] || '1-3'}
              onChange={(e) => {
                setValues((v) => v.map((x, idx) => (idx === i ? e.target.value : x)));
                setPreview(null);
              }}
            />
          </label>
        ))}
        <label className="address-generate__row">
          <span>Тип</span>
          <select className="form-select form-select-sm" value={type} onChange={(e) => setType(e.target.value)}>
            {Object.entries(LOCATION_TYPE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="address-generate__row">
          <span>Хранение</span>
          <select className="form-select form-select-sm" value={storageKind} onChange={(e) => setStorageKind(e.target.value)}>
            {Object.entries(STORAGE_KIND_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="address-generate__row">
          <span>Вместимость, шт</span>
          <input
            type="number"
            min={0}
            className="form-control form-control-sm"
            value={capacity}
            placeholder="не ограничена"
            onChange={(e) => setCapacity(e.target.value)}
          />
        </label>
      </div>
      <ToastOnly message={error} />
      {preview ? (
        <div className="address-generate__preview">
          Будет создано до <strong>{preview.total}</strong> ячеек:{' '}
          {preview.sample.map((c) => (
            <code key={c} className="address-code">
              {c}
            </code>
          ))}
          {preview.total > preview.sample.length ? ' …' : ''}
        </div>
      ) : null}
      <div className="address-modal__actions">
        <Button variant="secondary" onClick={doPreview} disabled={busy || values.some((v) => !v.trim())}>
          Предпросмотр
        </Button>
        <Button onClick={doCreate} disabled={busy || !preview}>
          {busy ? '…' : 'Создать'}
        </Button>
      </div>
    </Modal>
  );
}

function EditModal({ location, isNew, warehouseId, settings, onClose, onSaved }) {
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!location && !isNew) return;
    setError(null);
    setForm(
      isNew
        ? {
            parts: settings.levels.map(() => ''),
            type: 'storage',
            storageKind: 'shelf',
            capacity: '',
            routeOrder: '',
            barcode: '',
            note: '',
            isActive: false,
          }
        : {
            parts: [...location.parts],
            type: location.type,
            storageKind: location.storageKind || 'shelf',
            capacity: location.capacity ?? '',
            routeOrder: location.routeOrder,
            barcode: location.barcode || '',
            note: location.note || '',
            isActive: location.isActive,
          }
    );
  }, [location, isNew, settings.levels]);

  if (!form) return null;
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const hasAssigned = !isNew && assignedCellProducts(location).length > 0;

  const save = async () => {
    setBusy(true);
    setError(null);
    const body = {
      parts: form.parts,
      type: form.type,
      storageKind: form.storageKind,
      capacity: form.capacity === '' ? null : Number(form.capacity),
      barcode: form.barcode.trim() || null,
      note: form.note.trim() || null,
      isActive: form.isActive,
    };
    if (form.routeOrder !== '') body.routeOrder = Number(form.routeOrder);
    try {
      let saved = null;
      if (isNew) saved = await addressStorageApi.createLocation(warehouseId, body);
      else {
        saved = await addressStorageApi.updateLocation(warehouseId, location.id, body);
      }
      await onSaved?.(saved);
      onClose();
    } catch (e) {
      setError(addressStorageError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={isNew ? 'Новая ячейка' : `Ячейка ${location.code}`} size="medium">
      <div className="address-generate">
        <div className="address-generate__row">
          <span>Адрес</span>
          <div className="address-edit__parts">
            {settings.levels.map((l, i) => (
              <input
                key={i}
                className="form-control form-control-sm"
                title={l.label}
                placeholder={l.label}
                value={form.parts[i] ?? ''}
                onChange={(e) => set({ parts: form.parts.map((p, idx) => (idx === i ? e.target.value : p)) })}
              />
            ))}
          </div>
        </div>
        <label className="address-generate__row">
          <span>Тип</span>
          <select className="form-select form-select-sm" value={form.type} onChange={(e) => set({ type: e.target.value })}>
            {Object.entries(LOCATION_TYPE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="address-generate__row">
          <span>Хранение</span>
          <select
            className="form-select form-select-sm"
            value={form.storageKind || 'shelf'}
            onChange={(e) => set({ storageKind: e.target.value })}
          >
            {Object.entries(STORAGE_KIND_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="address-generate__row">
          <span>Вместимость, шт</span>
          <input
            type="number"
            min={0}
            className="form-control form-control-sm"
            value={form.capacity}
            placeholder="не ограничена"
            onChange={(e) => set({ capacity: e.target.value })}
          />
        </label>
        <label className="address-generate__row">
          <span>Порядок обхода</span>
          <input
            type="number"
            className="form-control form-control-sm"
            value={form.routeOrder}
            placeholder="в конец маршрута"
            onChange={(e) => set({ routeOrder: e.target.value })}
          />
        </label>
        <label className="address-generate__row">
          <span>Свой штрихкод</span>
          <input
            className="form-control form-control-sm"
            value={form.barcode}
            placeholder={isNew ? 'по умолчанию — адрес' : location.effectiveBarcode}
            onChange={(e) => set({ barcode: e.target.value })}
          />
        </label>
        <label className="address-generate__row">
          <span>Заметка</span>
          <input className="form-control form-control-sm" value={form.note} onChange={(e) => set({ note: e.target.value })} />
        </label>
        <label className="address-generate__row">
          <span>Активна</span>
          <input
            type="checkbox"
            checked={hasAssigned ? form.isActive : false}
            disabled={!hasAssigned}
            onChange={(e) => set({ isActive: e.target.checked })}
          />
        </label>
        {!hasAssigned ? (
          <p className="muted-hint">Пустая ячейка без закреплённого товара неактивна. Закрепите товар — ячейка включится.</p>
        ) : null}
      </div>
      <ToastOnly message={error} />
      <div className="address-modal__actions">
        <Button variant="secondary" onClick={onClose}>
          Отмена
        </Button>
        <Button onClick={save} disabled={busy}>
          {busy ? '…' : 'Сохранить'}
        </Button>
      </div>
    </Modal>
  );
}

function ImportModal({ isOpen, onClose, warehouseId, onDone }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (isOpen) {
      setResult(null);
      setError(null);
    }
  }, [isOpen]);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await addressStorageApi.importAssignments(warehouseId, text);
      setResult(r);
      await onDone?.();
    } catch (e) {
      setError(addressStorageError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Импорт закрепления товаров" size="medium">
      <p className="muted-hint mt-0">
        По строке на товар: <code>артикул;адрес</code> (разделитель — точка с запятой, запятая или табуляция). Можно
        скопировать два столбца из Excel.
      </p>
      <textarea
        className="form-control form-control-sm address-import__text"
        rows={10}
        value={text}
        placeholder={'TG-5127;A-01-3-2\nTG-5404;A-01-3-3'}
        onChange={(e) => setText(e.target.value)}
      />
      <ToastOnly message={error} />
      {result ? (
        <div className="mt-2">
          <div className="text-success">Закреплено товаров: {result.assigned}</div>
          {result.errorsTotal ? (
            <div className="address-import__errors">
              <div className="text-danger">Ошибок: {result.errorsTotal}</div>
              <ul>
                {result.errors.map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="address-modal__actions">
        <Button variant="secondary" onClick={onClose}>
          Закрыть
        </Button>
        <Button onClick={run} disabled={busy || !text.trim()}>
          {busy ? '…' : 'Импортировать'}
        </Button>
      </div>
    </Modal>
  );
}

export function LocationsTab({ warehouseId, settings, locations, locationsLoading, reloadLocations }) {
  const [q, setQ] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [rackFilter, setRackFilter] = useState('');
  const [shelfFilter, setShelfFilter] = useState('');
  const [sortBy, setSortBy] = useState('address');
  const [occupancy, setOccupancy] = useState([]);
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState(() => new Set());
  const [genOpen, setGenOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editId, setEditId] = useState(null);
  const [assignId, setAssignId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [pageMode, setPageMode] = useState(() => readCellLabelsPageMode(warehouseId));
  const [printHelperUrl, setPrintHelperUrl] = useState('');

  useEffect(() => {
    setPageMode(readCellLabelsPageMode(warehouseId));
  }, [warehouseId]);

  useEffect(() => {
    try {
      localStorage.setItem(`${CELL_LABELS_PAGE_MODE_LS}_${warehouseId}`, pageMode);
    } catch {
      /* ignore */
    }
  }, [warehouseId, pageMode]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get('/config');
        const url = (res?.data?.data?.printHelperUrl ?? res?.data?.printHelperUrl ?? '').trim();
        if (!cancelled) {
          const next = url || 'http://127.0.0.1:9100';
          setPrintHelperUrl(next);
          cachePrintHelperUrl(next);
        }
      } catch {
        if (!cancelled) setPrintHelperUrl('http://127.0.0.1:9100');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const sep = settings.separator;
  const rackKeys = useMemo(() => {
    const set = new Set(locations.map((l) => splitAddress(l.parts, sep, settings.levels).rackKey));
    return [...set].sort(compareText);
  }, [locations, sep, settings.levels]);

  const shelfKeys = useMemo(() => {
    const set = new Set();
    for (const loc of locations) {
      const addr = splitAddress(loc.parts, sep, settings.levels);
      if (rackFilter && addr.rackKey !== rackFilter) continue;
      if (addr.shelf) set.add(addr.shelf);
    }
    return [...set].sort(compareText);
  }, [locations, sep, rackFilter, settings.levels]);

  useEffect(() => {
    if (shelfFilter && !shelfKeys.includes(shelfFilter)) setShelfFilter('');
  }, [shelfKeys, shelfFilter]);

  const filtered = useMemo(() => {
    const term = normalizeProductSearchQuery(q).toLowerCase();
    const rows = locations.filter((l) => {
      const addr = splitAddress(l.parts, sep, settings.levels);
      if (typeFilter && l.type !== typeFilter) return false;
      if (rackFilter && addr.rackKey !== rackFilter) return false;
      if (shelfFilter && addr.shelf !== shelfFilter) return false;
      const occupied = assignedCellProducts(l).length > 0;
      if (occupancy.length) {
        const match =
          (occupancy.includes('empty') && !occupied) ||
          (occupancy.includes('busy') && occupied) ||
          (occupancy.includes('inactive') && !l.isActive);
        if (!match) return false;
      }
      if (!term) return true;
      if (l.code.toLowerCase().includes(term)) return true;
      if (String(l.barcode || '').toLowerCase().includes(term)) return true;
      if (String(l.effectiveBarcode || '').toLowerCase().includes(term)) return true;
      return assignedCellProducts(l).some((p) => locationProductMatchesSearch(p, term));
    });
    if (sortBy === 'sku') rows.sort(compareLocationsBySku);
    return rows;
  }, [locations, q, typeFilter, rackFilter, shelfFilter, occupancy, sep, sortBy]);

  useEffect(() => {
    setLimit(PAGE);
  }, [q, typeFilter, rackFilter, shelfFilter, occupancy, sortBy]);

  useEffect(() => {
    setSelected(new Set());
  }, [warehouseId]);

  const selectedIds = [...selected].filter((id) => locations.some((l) => l.id === id));
  const allFilteredSelected = filtered.length > 0 && filtered.every((l) => selected.has(l.id));
  const editLocation = editId === 'new' ? null : locations.find((l) => l.id === editId) || null;
  const assignLocation = locations.find((l) => l.id === assignId) || null;

  const toggle = (id) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const run = async (fn, okText) => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await fn();
      if (okText) setNotice({ ok: true, text: typeof okText === 'function' ? okText(r) : okText });
      await reloadLocations();
      return r;
    } catch (e) {
      setNotice({ ok: false, text: addressStorageError(e).message });
      return null;
    } finally {
      setBusy(false);
    }
  };

  const bulk = (patch, text) => run(() => addressStorageApi.bulkUpdateLocations(warehouseId, selectedIds, patch), text);

  const removeSelected = async () => {
    if (!await appConfirm(`Удалить ячеек: ${selectedIds.length}? Закрепления за ними тоже удалятся.`)) return;
    setBusy(true);
    setNotice(null);
    try {
      await addressStorageApi.deleteLocations(warehouseId, selectedIds);
    } catch (e) {
      const err = addressStorageError(e);
      if (err.code !== 'LOCATION_HAS_STOCK' || !await appConfirm(`${err.message}\n\nВсё равно удалить?`)) {
        setNotice({ ok: false, text: err.message });
        setBusy(false);
        return;
      }
      try {
        await addressStorageApi.deleteLocations(warehouseId, selectedIds, { force: true });
      } catch (e2) {
        setNotice({ ok: false, text: addressStorageError(e2).message });
        setBusy(false);
        return;
      }
    }
    setSelected(new Set());
    await reloadLocations();
    setBusy(false);
  };

  const printableLocations = useMemo(() => {
    const chosen = locations.filter((l) => selected.has(l.id));
    if (sortBy === 'sku') chosen.sort(compareLocationsBySku);
    else {
      const index = new Map(filtered.map((l, i) => [l.id, i]));
      chosen.sort(
        (a, b) => (index.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (index.get(b.id) ?? Number.MAX_SAFE_INTEGER)
      );
    }
    return chosen;
  }, [selected, locations, filtered, sortBy]);

  const printLabels = async () => {
    const ids = printableLocations.map((l) => l.id);
    if (!ids.length) {
      setNotice({ ok: false, text: 'Отметьте ячейки, которые нужно напечатать' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const filename =
        pageMode === 'a4' ? `cells-a4-${warehouseId}.pdf` : `cells-${warehouseId}.pdf`;
      const base = normalizePrintHelperBase(resolvePrintHelperUrl(printHelperUrl));
      const printer = getLabelPrinter('cell');
      const helperOk = Boolean(base && canReachPrintHelper(base));

      // Режим «Этикетки»: по одной странице на ячейку. Старый Print Helper с настройкой «1,…»
      // печатал только 1-ю страницу многостраничного PDF — шлём по одной этикетке.
      if (helperOk && pageMode === 'single' && ids.length > 1) {
        let okCount = 0;
        let lastErr = '';
        for (let i = 0; i < ids.length; i += 1) {
          const one = await addressStorageApi.labelsPdf(warehouseId, [ids[i]], { pageMode: 'single' });
          if (!(one instanceof Blob) || one.size <= 0) {
            lastErr = 'Пустой PDF этикетки';
            break;
          }
          const printed = await printViaPrintHelper({
            printHelperUrl: base,
            kind: 'cell',
            pdfBuffer: one,
            orderId: `cell-${ids[i]}-${Date.now()}-${i}`,
            printer,
            timeoutMs: 60000,
          });
          if (!printed.ok) {
            lastErr = printed.message || 'ошибка печати';
            break;
          }
          okCount += 1;
        }
        if (okCount === ids.length) {
          setNotice({
            ok: true,
            text: printer
              ? `Отправлено на принтер «${printer}»: ${okCount} этикеток`
              : `Отправлено на принтер по умолчанию: ${okCount} этикеток`,
          });
          return;
        }
        if (okCount > 0) {
          setNotice({
            ok: false,
            text: `Напечатано ${okCount} из ${ids.length}. Остальное не ушло: ${lastErr || 'ошибка Print Helper'}`,
          });
          return;
        }
        // Если ни одна не ушла — ниже скачаем общий PDF.
      }

      const blob = await addressStorageApi.labelsPdf(warehouseId, ids, { pageMode });
      let printed = { ok: false, message: '' };
      if (helperOk && blob instanceof Blob && blob.size > 0) {
        printed = await printViaPrintHelper({
          printHelperUrl: base,
          kind: 'cell',
          pdfBuffer: blob,
          orderId: `cells-${warehouseId}-${Date.now()}`,
          printer,
          timeoutMs: 120000,
        });
      }
      if (printed.ok) {
        setNotice({
          ok: true,
          text: printer
            ? `Отправлено на принтер «${printer}»: ${ids.length} этикеток`
            : `Отправлено на принтер по умолчанию: ${ids.length} этикеток`,
        });
        return;
      }
      downloadBlob(blob, filename);
      setNotice({
        ok: true,
        text: printed.message
          ? `Print Helper: ${printed.message}. Скачан PDF (${ids.length}). Принтер ячеек — в Настройки → Этикетки.`
          : pageMode === 'a4'
            ? `Скачан лист А4: ${ids.length} этикеток`
            : `Скачано этикеток: ${ids.length}`,
      });
    } catch (e) {
      let text = addressStorageError(e).message;
      if (/timeout/i.test(String(text)) || e?.code === 'ECONNABORTED') {
        text =
          'Превышено время ожидания печати. Попробуйте ещё раз — если снова долго, печатайте меньше ячеек за раз.';
      }
      const data = e?.response?.data;
      if (data instanceof Blob) {
        try {
          text = JSON.parse(await data.text()).message || text;
        } catch {
          /* не JSON */
        }
      }
      setNotice({ ok: false, text });
    } finally {
      setBusy(false);
    }
  };

  const renumber = (strategy) =>
    run(
      () => addressStorageApi.renumberRoute(warehouseId, strategy),
      (r) => `Маршрут пересчитан для ${r.updated} ячеек`
    );

  return (
    <div className="address-locations">
      <div className="address-toolbar">
        <input
          className="form-control form-control-sm address-toolbar__search"
          placeholder="Адрес, артикул, ШК или название товара"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select className="form-select form-select-sm" value={rackFilter} onChange={(e) => setRackFilter(e.target.value)}>
          <option value="">Все стеллажи</option>
          {rackKeys.map((k) => (
            <option key={k} value={k}>
              {k || '—'}
            </option>
          ))}
        </select>
        <select className="form-select form-select-sm" value={shelfFilter} onChange={(e) => setShelfFilter(e.target.value)}>
          <option value="">Все полки</option>
          {shelfKeys.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
        <select className="form-select form-select-sm" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
          <option value="address">По адресу</option>
          <option value="sku">По артикулу</option>
        </select>
        <select className="form-select form-select-sm" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
          <option value="">Все типы</option>
          {Object.entries(LOCATION_TYPE_LABELS).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <OccupancyFilter value={occupancy} onChange={setOccupancy} />
        <div className="address-toolbar__spacer" />
        <Button size="small" onClick={() => setGenOpen(true)}>
          + Сгенерировать
        </Button>
        <Button size="small" variant="secondary" onClick={() => setEditId('new')}>
          + Ячейка
        </Button>
        <Button size="small" variant="secondary" onClick={() => setImportOpen(true)}>
          Импорт закрепления
        </Button>
        <div className="address-print-mode" role="group" aria-label="Режим печати этикеток">
          <button
            type="button"
            className={`address-print-mode__btn${pageMode === 'single' ? ' is-active' : ''}`}
            onClick={() => setPageMode('single')}
            title="Одна этикетка = одна страница PDF (принтер этикеток)"
          >
            Этикетки
          </button>
          <button
            type="button"
            className={`address-print-mode__btn${pageMode === 'a4' ? ' is-active' : ''}`}
            onClick={() => setPageMode('a4')}
            title="Несколько этикеток на лист А4"
          >
            Лист А4
          </button>
        </div>
        <Button
          size="small"
          variant="secondary"
          onClick={printLabels}
          disabled={busy || !printableLocations.length}
          title="Печатаются отмеченные ячейки, в том числе отключённые"
        >
          🖨 Печать ({printableLocations.length})
        </Button>
      </div>

      <div className="address-toolbar address-toolbar--secondary">
        <span className="muted-hint">
          Ячеек: {locations.length}
          {filtered.length !== locations.length ? `, показано ${filtered.length}` : ''}
          {locationsLoading ? ' · обновление…' : ''}
        </span>
        <span className="muted-hint">Маршрут обхода:</span>
        <button type="button" className="btn btn-link btn-sm p-0" disabled={busy} onClick={() => renumber('code')}>
          по адресу
        </button>
        <button type="button" className="btn btn-link btn-sm p-0" disabled={busy} onClick={() => renumber('serpentine')}>
          змейкой
        </button>
        {selectedIds.length ? (
          <span className="address-bulk">
            <strong>Выбрано: {selectedIds.length}</strong>
            <select
              className="form-select form-select-sm"
              value=""
              disabled={busy}
              onChange={(e) => e.target.value && bulk({ type: e.target.value }, 'Тип изменён')}
            >
              <option value="">Тип…</option>
              {Object.entries(LOCATION_TYPE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <select
              className="form-select form-select-sm"
              value=""
              disabled={busy}
              onChange={(e) => e.target.value && bulk({ storageKind: e.target.value }, 'Тип хранения изменён')}
            >
              <option value="">Хранение…</option>
              {Object.entries(STORAGE_KIND_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-link btn-sm p-0"
              disabled={busy}
              onClick={async () => {
                const v = await appPrompt('Вместимость, шт (пусто — без ограничения)', '');
                if (v === null) return;
                void bulk({ capacity: v.trim() === '' ? null : Number(v) }, 'Вместимость изменена');
              }}
            >
              вместимость
            </button>
            <button type="button" className="btn btn-link btn-sm p-0" disabled={busy} onClick={() => bulk({ isActive: false }, 'Отключено')}>
              отключить
            </button>
            <button type="button" className="btn btn-link btn-sm p-0" disabled={busy} onClick={() => bulk({ isActive: true }, 'Включено')}>
              включить
            </button>
            <button type="button" className="btn btn-link btn-sm p-0 text-danger" disabled={busy} onClick={removeSelected}>
              удалить
            </button>
            <button type="button" className="btn btn-link btn-sm p-0" onClick={() => setSelected(new Set())}>
              снять выбор
            </button>
          </span>
        ) : null}
      </div>

      {notice ? (
        <div className={`alert py-2 ${notice.ok ? 'alert-success' : 'alert-danger'}`} role="status">
          {notice.text}
        </div>
      ) : null}

      {!locations.length && !locationsLoading ? (
        <div className="address-empty">
          <p>На складе ещё нет ячеек.</p>
          <Button onClick={() => setGenOpen(true)}>Сгенерировать ячейки по шаблону</Button>
        </div>
      ) : (
        <div className="table-responsive">
          <table className="table table-sm address-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}>
                  <input
                    type="checkbox"
                    checked={allFilteredSelected}
                    onChange={() =>
                      setSelected(allFilteredSelected ? new Set() : new Set(filtered.map((l) => l.id)))
                    }
                    aria-label="Выбрать все"
                  />
                </th>
                <th>Адрес</th>
                <th>Тип</th>
                <th>Хранение</th>
                <th className="text-end">Маршрут</th>
                <th className="text-end">Вместимость</th>
                <th>Товары</th>
                {settings.trackQuantities ? <th className="text-end">Шт</th> : null}
                <th>Штрихкод</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {filtered.slice(0, limit).map((l) => (
                <tr key={l.id} className={l.isActive ? '' : 'address-row--inactive'}>
                  <td>
                    <input type="checkbox" checked={selected.has(l.id)} onChange={() => toggle(l.id)} />
                  </td>
                  <td>
                    <code className="address-code">{l.code}</code>
                    {l.note ? <span className="muted-hint d-block">{l.note}</span> : null}
                  </td>
                  <td>
                    <span className={`address-type address-type--${l.type}`}>{LOCATION_TYPE_LABELS[l.type]}</span>
                  </td>
                  <td className="muted-hint">{STORAGE_KIND_LABELS[l.storageKind] || 'Полка'}</td>
                  <td className="text-end muted-hint">{l.routeOrder}</td>
                  <td className="text-end">{l.capacity ?? '—'}</td>
                  <td>
                    <div className="address-products">
                      {assignedCellProducts(l)
                        .slice(0, 4)
                        .map((p) => (
                          <span key={p.productId} className="address-chip" title={p.name}>
                            📌 {p.sku || `#${p.productId}`}
                          </span>
                        ))}
                      {assignedCellProducts(l).length > 4 ? (
                        <span className="muted-hint">+{assignedCellProducts(l).length - 4}</span>
                      ) : null}
                    </div>
                  </td>
                  {settings.trackQuantities ? (
                    <td
                      className={`text-end${l.capacity != null && l.stockQty > l.capacity ? ' text-danger fw-bold' : ''}`}
                    >
                      {l.stockQty || '—'}
                    </td>
                  ) : null}
                  <td className="muted-hint">{l.effectiveBarcode}</td>
                  <td className="text-nowrap">
                    <button type="button" className="btn btn-link btn-sm p-0 me-2" title="Закрепить товар" onClick={() => setAssignId(l.id)}>
                      📌
                    </button>
                    <button type="button" className="btn btn-link btn-sm p-0" title="Изменить" onClick={() => setEditId(l.id)}>
                      ✏️
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length > limit ? (
            <Button size="small" variant="secondary" onClick={() => setLimit((n) => n + PAGE)}>
              Показать ещё ({filtered.length - limit})
            </Button>
          ) : null}
        </div>
      )}

      <GenerateModal
        isOpen={genOpen}
        onClose={() => setGenOpen(false)}
        warehouseId={warehouseId}
        settings={settings}
        onDone={async (r) => {
          setNotice({ ok: true, text: `Создано ячеек: ${r.created}${r.skipped ? `, уже были: ${r.skipped}` : ''}` });
          await reloadLocations();
        }}
      />
      {editId != null ? (
        <EditModal
          location={editLocation}
          isNew={editId === 'new'}
          warehouseId={warehouseId}
          settings={settings}
          onClose={() => setEditId(null)}
          onSaved={async (saved) => {
            await reloadLocations();
            if (saved?.code) {
              setQ(saved.code);
              setOccupancy('');
              setRackFilter('');
              setShelfFilter('');
              setTypeFilter('');
              setLimit(PAGE);
              setNotice({
                ok: true,
                text:
                  editId === 'new'
                    ? `Создана ячейка ${saved.code}`
                    : `Сохранена ячейка ${saved.code}`,
              });
            }
          }}
        />
      ) : null}
      <ImportModal isOpen={importOpen} onClose={() => setImportOpen(false)} warehouseId={warehouseId} onDone={reloadLocations} />
      {assignLocation ? (
        <AssignProductModal
          warehouseId={warehouseId}
          location={assignLocation}
          onClose={() => setAssignId(null)}
          onChanged={reloadLocations}
        />
      ) : null}
    </div>
  );
}
