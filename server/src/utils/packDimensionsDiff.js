/**
 * Расхождение габаритов упаковки: «Основное» ERP ↔ значения, пришедшие с маркетплейса.
 * Пустой МП не считаем расхождением. Пустой ERP — тоже нет (размеры ещё не заданы у нас).
 * WB/YM сравниваем в см: 55 мм и 60 мм это одно и то же (6 см).
 */

import { mmToCm, ymWeightDimensionsToErp } from './productMpFieldLinks.js';
import { WB_PACK_DIM_CHARC } from './marketplaceDimensions.js';

const DIM_KEYS = ['length', 'width', 'height', 'weight'];

function parseObj(raw) {
  if (raw == null) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const o = JSON.parse(raw);
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch {
      return {};
    }
  }
  return {};
}

function dimNum(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'object') {
    return dimNum(v.value ?? v.name ?? v.text ?? null);
  }
  const n = Number(String(v).replace(',', '.').replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function pickDims(src) {
  if (!src || typeof src !== 'object') return null;
  const out = {};
  for (const k of DIM_KEYS) {
    const n = dimNum(src[k]);
    if (n != null) out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}

function dimLenForCompare(v, mp) {
  const n = dimNum(v);
  if (n == null) return null;
  const code = String(mp || '').toLowerCase();
  if (code === 'ym' || code === 'wb') return mmToCm(n);
  return n;
}

function wbPackFromAttributes(rawAttrs) {
  const attrs = parseObj(rawAttrs);
  const lengthCm = dimNum(attrs[WB_PACK_DIM_CHARC.length]);
  const widthCm = dimNum(attrs[WB_PACK_DIM_CHARC.width]);
  const heightCm = dimNum(attrs[WB_PACK_DIM_CHARC.height]);
  if (lengthCm == null && widthCm == null && heightCm == null) return null;
  const out = {};
  if (lengthCm != null) out.length = Math.round(lengthCm * 10);
  if (widthCm != null) out.width = Math.round(widthCm * 10);
  if (heightCm != null) out.height = Math.round(heightCm * 10);
  return out;
}

/** Габариты упаковки с карточки МП (мм / г), без подстановки ERP. */
export function getMarketplacePackDimsMm(product, marketplace) {
  const mp = String(marketplace || '').toLowerCase();
  if (mp === 'ym') {
    const draft = parseObj(product?.ym_draft);
    const fromWd = ymWeightDimensionsToErp(draft.weightDimensions);
    if (fromWd) return fromWd;
    return pickDims(draft.dimensions);
  }
  if (mp === 'ozon') {
    const draft = parseObj(product?.ozon_draft);
    return pickDims(draft.dimensions);
  }
  if (mp === 'wb') {
    const draft = parseObj(product?.wb_draft);
    const fromDraft = pickDims(draft.dimensions);
    if (fromDraft) return fromDraft;
    return wbPackFromAttributes(product?.wb_attributes);
  }
  return null;
}

export function getErpPackDimsMm(product) {
  return pickDims({
    length: product?.length,
    width: product?.width,
    height: product?.height,
    weight: product?.weight,
  });
}

export function packDimensionsDiffer(erpDims, mpDims, marketplace) {
  if (!erpDims || !mpDims) return false;
  for (const k of DIM_KEYS) {
    const aRaw = dimNum(erpDims[k]);
    const bRaw = dimNum(mpDims[k]);
    if (aRaw == null || bRaw == null) continue;
    const a = k === 'weight' ? aRaw : dimLenForCompare(erpDims[k], marketplace);
    const b = k === 'weight' ? bRaw : dimLenForCompare(mpDims[k], marketplace);
    if (a !== b) return true;
  }
  return false;
}

function fmtPart(n) {
  const x = dimNum(n);
  return x == null ? '—' : String(x);
}

export function formatPackDimsMm(d) {
  if (!d) return '—';
  return `${fmtPart(d.length)}×${fmtPart(d.width)}×${fmtPart(d.height)} мм, ${fmtPart(d.weight)} г`;
}

export function describePackDimensionMismatch(product, marketplace) {
  const erp = getErpPackDimsMm(product);
  const mp = getMarketplacePackDimsMm(product, marketplace);
  if (!packDimensionsDiffer(erp, mp, marketplace)) return null;
  return {
    erpText: formatPackDimsMm(erp),
    mpText: formatPackDimsMm(mp),
    erp,
    mp,
  };
}

function isEmptyErpDim(v) {
  if (v == null) return true;
  if (typeof v === 'string') return v.trim() === '';
  return false;
}

/** В «Основное» пишем габариты площадки только в пустые поля. */
export function assignEmptyErpPackDims(updates, product, apiDims) {
  const src = pickDims(apiDims);
  if (!src || !updates || typeof updates !== 'object') return updates;
  if (isEmptyErpDim(product?.length) && src.length != null) updates.length = src.length;
  if (isEmptyErpDim(product?.width) && src.width != null) updates.width = src.width;
  if (isEmptyErpDim(product?.height) && src.height != null) updates.height = src.height;
  if (isEmptyErpDim(product?.weight) && src.weight != null) updates.weight = src.weight;
  return updates;
}

function rowMeas(row) {
  if (!row || typeof row !== 'object') return null;
  return pickDims({
    length: row.length_mm ?? row.length,
    width: row.width_mm ?? row.width,
    height: row.height_mm ?? row.height,
  });
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function safePhotoUrls(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((u) => String(u || '').trim())
    .filter((u) => /^https:\/\//i.test(u))
    .slice(0, 6);
}

function litersText(v) {
  const n = numOrNull(v);
  if (n == null || n <= 0) return null;
  const rounded = Math.round(n * 100) / 100;
  return `${String(rounded).replace('.', ',')} л`;
}

function rubText(v) {
  const n = numOrNull(v);
  if (n == null || n <= 0) return null;
  const rounded = Math.round(n * 100) / 100;
  const s = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return `${s} ₽`;
}

const AXIS_LABELS = [
  ['length', 'длина'],
  ['width', 'ширина'],
  ['height', 'высота'],
  ['weight', 'вес'],
];

function axesThatDiffer(a, b, mp) {
  if (!a || !b) return [];
  const out = [];
  for (const [key, label] of AXIS_LABELS) {
    const aRaw = dimNum(a[key]);
    const bRaw = dimNum(b[key]);
    if (aRaw == null || bRaw == null) continue;
    const left = key === 'weight' ? aRaw : dimLenForCompare(a[key], mp);
    const right = key === 'weight' ? bRaw : dimLenForCompare(b[key], mp);
    if (left !== right) out.push({ key, label });
  }
  return out;
}

function joinRu(labels) {
  if (!labels.length) return '';
  if (labels.length === 1) return labels[0];
  return `${labels.slice(0, -1).join(', ')} и ${labels[labels.length - 1]}`;
}

function dimPart(d) {
  if (!d) return '-';
  return DIM_KEYS.map((k) => {
    const n = dimNum(d[k]);
    return n == null ? '' : String(n);
  }).join('x');
}

/**
 * Какой замер WB показать.
 * В очередь попадает только тот, что отличается от карточки (или от ERP, если карточки нет).
 * Если оба совпали — возвращаем последний известный, без суммы удержания.
 */
export function selectWbDimensionFact(baseDims, penaltyRow, warehouseRow) {
  const pMeas = rowMeas(penaltyRow);
  const wMeas = rowMeas(warehouseRow);
  const pDiff = Boolean(pMeas && baseDims && packDimensionsDiffer(baseDims, pMeas, 'wb'));
  const wDiff = Boolean(wMeas && baseDims && packDimensionsDiffer(baseDims, wMeas, 'wb'));
  const chosen = pDiff ? penaltyRow : wDiff ? warehouseRow : penaltyRow || warehouseRow || null;
  if (!chosen) {
    return { fact: null, measurement: null, measurementDiffers: false, penaltyAmount: null };
  }
  const measurement = rowMeas(chosen);
  return {
    fact: chosen,
    measurement,
    measurementDiffers: Boolean(pDiff || wDiff),
    penaltyAmount: pDiff ? numOrNull(penaltyRow?.penalty_amount ?? penaltyRow?.penaltyAmount) : null,
  };
}

function ozonMeasurement(product) {
  const draft = parseObj(product?.ozon_draft);
  const locked = draft.dimensionsLocked === true;
  const measurement = locked ? pickDims(draft.measurement) || pickDims(draft.dimensions) : null;
  const sent = pickDims(draft.dimensionsSent);
  return { locked, measurement, sent };
}

/**
 * Сравнение «Основное» / карточка / замер склада.
 * active — есть что показать в очереди «Размеры».
 */
export function describeDimensionReview(product, marketplace, wbRows = null) {
  const mp = String(marketplace || '').toLowerCase();
  const erp = getErpPackDimsMm(product);
  const card = getMarketplacePackDimsMm(product, mp);
  const base = card || erp;
  const oz = mp === 'ozon' ? ozonMeasurement(product) : { locked: false, measurement: null, sent: null };
  const selected =
    mp === 'wb'
      ? selectWbDimensionFact(base, wbRows?.penalty, wbRows?.warehouse)
      : {
          fact: null,
          measurement: oz.measurement,
          measurementDiffers: Boolean(
            oz.measurement && base && packDimensionsDiffer(base, oz.measurement, mp)
          ),
          penaltyAmount: null,
        };
  const fact = selected.fact;
  const measurement = selected.measurement;
  const cardDiffers = packDimensionsDiffer(erp, card, mp);
  const measurementDiffers = selected.measurementDiffers;
  const sentDiffers = Boolean(oz.sent && card && packDimensionsDiffer(oz.sent, card, 'ozon'));
  const penaltyAmount =
    selected.penaltyAmount != null && selected.penaltyAmount > 0 ? selected.penaltyAmount : null;
  const volumeL = numOrNull(fact?.volume_l ?? fact?.volumeL);
  const sellerVolumeL = numOrNull(fact?.seller_volume_l ?? fact?.sellerVolumeL);
  const prcOver = numOrNull(fact?.prc_over ?? fact?.prcOver);
  const photoUrls = safePhotoUrls(fact?.photo_urls ?? fact?.photoUrls);
  const measuredAt = fact?.measured_at || fact?.measuredAt || (oz.locked ? parseObj(product?.ozon_draft).dimensionsLockedAt : null) || null;
  const seller = fact
    ? pickDims({
        length: fact.seller_length_mm ?? fact.sellerLength,
        width: fact.seller_width_mm ?? fact.sellerWidth,
        height: fact.seller_height_mm ?? fact.sellerHeight,
      })
    : null;

  const cardAxisDiffs = cardDiffers ? axesThatDiffer(erp, card, mp) : [];
  const measurementAxisDiffs =
    measurement && measurementDiffers ? axesThatDiffer(base, measurement, mp) : [];
  const vol = litersText(volumeL);
  const sellerVol = litersText(sellerVolumeL);
  const rub = rubText(penaltyAmount);
  const erpText = formatPackDimsMm(erp);
  const cardText = formatPackDimsMm(card);
  const measurementText = measurement
    ? `${formatPackDimsMm(measurement)}${vol ? `, ${vol}` : ''}`
    : mp === 'wb'
      ? 'отчёта ещё нет'
      : mp === 'ozon'
        ? 'Ozon ещё не закреплял замер'
        : 'отдельного отчёта нет';
  const sellerText = seller ? `В удержании WB заявлено ${formatPackDimsMm(seller)}${sellerVol ? `, ${sellerVol}` : ''}` : sellerVol ? `В удержании WB заявлено ${sellerVol}` : null;
  const sentText = sentDiffers ? `Мы отправляли: ${formatPackDimsMm(oz.sent)}.` : null;

  const diffParts = [];
  if (cardAxisDiffs.length) {
    diffParts.push(`«Основное» и карточка расходятся по: ${joinRu(cardAxisDiffs.map((a) => a.label))}.`);
  }
  if (measurementAxisDiffs.length) {
    diffParts.push(`Замер склада отличается по: ${joinRu(measurementAxisDiffs.map((a) => a.label))}.`);
  }
  if (oz.locked && cardDiffers) {
    diffParts.push('Ozon закрепил замер — отправить другие размеры в карточку нельзя.');
  }
  if (sentText) diffParts.push(sentText);
  if (sellerText) diffParts.push(`${sellerText}.`);
  if (rub) diffParts.push(`Удержание ${rub}.`);
  if (mp === 'ym' && cardDiffers && !measurementDiffers) {
    diffParts.push('Если Маркет поправил карточку после замера, в карточке уже фактические размеры.');
  }
  const difference = diffParts.join(' ') || 'Расхождений нет.';

  let action = 'Сверьте числа и запишите верные в «Основное». На площадку из этого раздела ничего не уходит.';
  if (mp === 'ozon' && oz.locked && cardDiffers) {
    action =
      'Запишите размеры карточки Ozon в «Основное»: это их замер. Карточку обратно не изменить. Если замер неверный — только поддержка Ozon.';
  } else if (mp === 'wb' && measurementDiffers && rub) {
    action =
      'Примите замер склада в «Основное». Карточку WB поднимите до этого замера отдельной отправкой: пока она меньше, удержание повторится.';
  } else if (measurementDiffers && measurement && erp && !packDimensionsDiffer(erp, measurement, mp) && cardDiffers) {
    action =
      '«Основное» уже совпадает с замером, его менять не нужно. Карточку площадки приведите к этим размерам отдельной отправкой.';
  } else if (mp === 'wb' && measurementDiffers && !cardDiffers) {
    action =
      'Карточка WB совпадает с «Основным», расходится замер склада. Если фото верное — примите замер в «Основное», затем обновите карточку WB.';
  } else if (measurementDiffers && cardDiffers) {
    action =
      'Ориентир — замер склада. Примите его в «Основное», затем отправьте карточку отдельно. Занижать карточку относительно замера не стоит.';
  } else if (mp === 'ym' && cardDiffers) {
    action =
      'Если это правка Маркета после замера — примите карточку в «Основное». Если карточка устарела, оставьте свои размеры и отправьте её отдельно.';
  } else if (cardDiffers) {
    action =
      'Либо примите карточку в «Основное», если она вернее, либо поправьте «Основное» и отправьте карточку отдельно.';
  }

  const fingerprint = [
    mp,
    dimPart(erp),
    dimPart(card),
    dimPart(measurementDiffers ? measurement : null),
    penaltyAmount != null ? String(Math.round(penaltyAmount)) : '',
  ].join('|');

  return {
    marketplace: mp,
    erp,
    card,
    measurement: measurement || null,
    sent: oz.sent,
    seller,
    locked: oz.locked,
    cardDiffers,
    measurementDiffers,
    sentDiffers,
    penaltyAmount,
    prcOver,
    volumeL,
    sellerVolumeL,
    photoUrls,
    measuredAt,
    erpText,
    cardText,
    measurementText,
    sellerText,
    sentText,
    difference,
    action,
    diffAxes: {
      card: cardAxisDiffs.map((a) => a.key),
      measurement: measurementAxisDiffs.map((a) => a.key),
    },
    hint: `${difference} ${action}`,
    fingerprint,
    active: Boolean(cardDiffers || measurementDiffers),
  };
}
