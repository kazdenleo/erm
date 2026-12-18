/**
 * Человекочитаемые ошибки Ozon FBO cargoes/create и cargoes-label.
 */

const OZON_CARGO_ERROR_REASON_RU = {
  WAREHOUSE_LIMITS_EXCEED:
    'Превышен лимит грузомест на складе Ozon для этой поставки. Удалите лишние короба в кабинете Ozon или нажмите «Подтянуть из Ozon», если короба уже созданы.',
  SUPPLY_IS_NOT_EDITABLE:
    'Поставку в Ozon уже нельзя менять — грузоместа создавайте в личном кабинете.',
  CARGO_ALREADY_EXISTS: 'Такое грузоместо уже есть в Ozon.',
  CARGOES_NOT_FOUND:
    'Ozon не нашёл эти грузоместа для этикеток. Нажмите «Подтянуть из Ozon» и повторите печать.',
  SUPPLY_NOT_FOUND: 'Поставка не найдена в Ozon.',
  SUPPLY_DOES_NOT_BELONG_TO_THE_CONTRACTOR:
    'Заявка на поставку не принадлежит этой организации в Ozon.',
  SUPPLY_DOES_NOT_BELONG_TO_THE_COMPANY: 'Заявка на поставку не принадлежит этому кабинету Ozon.',
  PALLET_SUPPLY_CONTAINS_BOXES:
    'Это палетная поставка: Ozon не даёт добавить транспортную паллету вместе с коробками.',
  SUPPLY_CARGOES_IS_FINALIZED: 'Состав грузомест в Ozon уже зафиксирован, транспортное грузоместо создать нельзя.',
  SUPPLY_CARGOES_LOCKED:
    'Ozon сейчас блокирует изменение грузомест этой поставки. Подождите минуту и повторите.',
  OPERATION_NOT_FOUND: 'Ozon не нашёл операцию с транспортным грузоместом.',
  ETTN_IS_UPLOADED: 'По поставке уже загружена эТТН, транспортные грузоместа менять нельзя.',
  BOX_SUPPLY_CONTAINS_PALLETS:
    'Эта поставка в Ozon только из коробов. Транспортную паллету к ней создать нельзя.',
  SUPPLY_IS_FINALIZED: 'Поставку в Ozon уже нельзя менять.',
  CAN_NOT_EDIT_TAG: 'Ozon не даёт включить транспортные грузоместа для этой поставки.',
  UNDEFINED: 'Ozon отклонил операцию с транспортным грузоместом.',
};

/** Разобрать errors из cargoes/create/info или cargoes-label/get. */
export function formatOzonCargoErrorReasons(errors) {
  if (errors == null) return null;
  if (typeof errors === 'string' && errors.trim()) return errors.trim();
  if (errors?.message) return String(errors.message);
  const reasons = errors?.error_reasons ?? errors?.errorReasons;
  if (Array.isArray(reasons) && reasons.length) {
    return reasons
      .map((code) => {
        const key = String(code || '').trim().toUpperCase();
        return OZON_CARGO_ERROR_REASON_RU[key] || key;
      })
      .join('; ');
  }
  if (Array.isArray(errors) && errors.length) {
    return errors.map((e) => e?.message || e?.description || JSON.stringify(e)).join('; ');
  }
  return null;
}
