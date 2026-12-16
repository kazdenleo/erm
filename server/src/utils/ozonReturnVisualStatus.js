/**
 * visual.status.sys_name и filter.visual_status_name метода POST /v1/returns/list.
 * Значения с 08.12.2026: спор закрыт, возврат не приняли, товар ищут или списали.
 */

export const OZON_RETURN_VISUAL_STATUS_LABELS = {
  disputeclosed: 'Спор с покупателем закрыт',
  notaccepted: 'Возврат не приняли в пункте выдачи',
  potentiallylost: 'Поиск товара',
  writeoff: 'Товар списан',
  checkatpickuppoint: 'Поиск товара в пункте выдачи',
};

/** Не список «заберите с ПВЗ»: текст статуса может упоминать пункт выдачи. */
export const OZON_RETURN_NOT_PICKUP_SYS = new Set(Object.keys(OZON_RETURN_VISUAL_STATUS_LABELS));

/** Не товар, который ещё едет на наш склад. */
export const OZON_RETURN_NOT_INBOUND_SYS = OZON_RETURN_NOT_PICKUP_SYS;

export function ozonVisualSysKey(sys) {
  return String(sys || '').trim().toLowerCase();
}

export function ozonVisualStatusLabel(sys) {
  return OZON_RETURN_VISUAL_STATUS_LABELS[ozonVisualSysKey(sys)] || null;
}

/** Спор закрыт или товар списан — решение продавца больше не требуется. */
export function ozonReturnVisualIsClosed(sys) {
  const key = ozonVisualSysKey(sys);
  return key === 'disputeclosed' || key === 'writeoff';
}
