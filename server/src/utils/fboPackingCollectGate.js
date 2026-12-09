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

export function packingNotCollectedMessage(name, packed, collected) {
  const label = name || 'товар';
  const p = nonNegativeInt(packed);
  const c = nonNegativeInt(collected);
  if (p > c) {
    return `«${label}»: в грузоместах уже ${p} шт., собрано ${c}. Соберите недостающее на вкладке «Сборка» или уберите лишнее из коробки.`;
  }
  return `«${label}» нельзя положить в грузоместо: собрано ${c} шт., уже упаковано ${p}. Сначала отметьте сборку.`;
}
