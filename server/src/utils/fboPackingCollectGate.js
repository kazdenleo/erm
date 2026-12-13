function nonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/** Скан упаковки: в грузоместо нельзя положить штуку сверх уже собранного. */
export function isPackingBlockedByCollect(packed, collected) {
  return nonNegativeInt(packed) >= nonNegativeInt(collected);
}

/**
 * Экспресс добавляет и сборку, и упаковку. Если в коробках уже больше, чем собрано,
 * этот скан сборку не догонит — его нужно остановить до приёмки.
 */
export function isExpressBlockedByPackedAhead(packed, collected) {
  return nonNegativeInt(packed) > nonNegativeInt(collected);
}

/**
 * Экспресс просит закупку только в режиме «приёмка — сборка — упаковка»
 * и только если следующая штука ещё не покрыта резервом с наличия.
 * Режим «сборка — упаковка»: приёмка уже была, закупка не нужна.
 */
export function expressRequiresPurchase({
  deductStock = true,
  progressMode = 'receipt_collect_pack',
  collected = 0,
  reservedFromStock = 0,
  allowReceive = true,
} = {}) {
  if (deductStock !== true || allowReceive === false) return false;
  const mode = String(progressMode || '').trim().toLowerCase();
  if (mode === 'collect_pack' || mode === 'assembly_pack') return false;
  const need = Math.max(0, Math.floor(Number(collected) || 0)) + 1;
  const cover = Math.max(0, Math.floor(Number(reservedFromStock) || 0));
  return need > cover;
}

export function packingNotCollectedMessage(name, packed, collected) {
  const label = name || 'товар';
  const p = nonNegativeInt(packed);
  const c = nonNegativeInt(collected);
  if (p > c) {
    return `«${label}»: в грузоместах уже ${p} шт., собрано ${c}. Соберите недостающее на вкладке «Сборка» или уберите лишнее из коробки.`;
  }
  return `«${label}» нельзя положить в грузоместо: собрано ${c} шт., уже упаковано ${p}. Сначала отметьте сборку.`;
}
