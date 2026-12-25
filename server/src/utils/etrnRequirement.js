/**
 * Нужна ли электронная транспортная накладная.
 * Основание — договор перевозки или экспедиции, а не тип складского документа.
 */

export const DELIVERY_METHODS = Object.freeze({
  hired_carrier: {
    id: 'hired_carrier',
    label: 'Транспортная компания',
    etrnRequired: true,
    hint: 'Груз везёт нанятый перевозчик. ЭТрН оформляет грузоотправитель.',
  },
  forwarder: {
    id: 'forwarder',
    label: 'Экспедитор',
    etrnRequired: true,
    hint: 'Если экспедитор принял груз во владение, накладную оформляет он. Иначе грузоотправитель — вы.',
  },
  own_transport: {
    id: 'own_transport',
    label: 'Свой транспорт',
    etrnRequired: false,
    hint: 'Свой автомобиль и свой водитель: договора перевозки нет, ЭТрН не оформляется.',
  },
  self_delivery: {
    id: 'self_delivery',
    label: 'Везём сами',
    etrnRequired: false,
    hint: 'Личная доставка без нанятого перевозчика. ЭТрН не оформляется.',
  },
  marketplace_pickup: {
    id: 'marketplace_pickup',
    label: 'Забор площадкой или курьером',
    etrnRequired: false,
    hint: 'Договор перевозки заключает площадка или её курьер. ЭТрН со стороны продавца не оформляется.',
  },
});

export const DELIVERY_METHOD_IDS = Object.freeze(Object.keys(DELIVERY_METHODS));

export const TRIP_STATUSES = Object.freeze({
  draft: 'Черновик',
  prepared: 'Готова к оформлению',
  uid_recorded: 'УИД внесён',
  in_transit: 'В пути',
  delivered: 'Доставлена',
  cancelled: 'Отменена',
});

export const TRIP_STATUS_IDS = Object.freeze(Object.keys(TRIP_STATUSES));

export const SOURCE_TYPES = Object.freeze({
  shipment: 'Отгрузка',
  fbo_supply: 'Поставка FBO',
  purchase: 'Закупка',
  return_supplier: 'Возврат поставщику',
  transfer: 'Перемещение',
  warehouse_receipt: 'Складской документ',
});

export const ETRN_OPERATORS = Object.freeze({
  '': 'Не указан',
  diadoc: 'Диадок',
  sbis: 'СБИС',
  taxcom: 'Такском',
  astral: 'Калуга Астрал',
  other: 'Другой оператор',
});

/**
 * Стартовые реквизиты грузополучателя для поставок на склад площадки.
 * Поля можно править в карточке: перед оформлением их стоит сверить с кабинетом.
 */
export const MARKETPLACE_CONSIGNEES = Object.freeze({
  ozon: {
    name: 'ООО «Интернет Решения»',
    inn: '7704217370',
    kpp: '997750001',
  },
  wb: {
    name: 'ООО «РВБ»',
    inn: '9714053621',
    kpp: '',
  },
  wildberries: {
    name: 'ООО «РВБ»',
    inn: '9714053621',
    kpp: '',
  },
});

export function normalizeDeliveryMethod(value) {
  const id = String(value || '').trim();
  return DELIVERY_METHODS[id] ? id : '';
}

export function etrnRequirement(method) {
  const id = normalizeDeliveryMethod(method);
  if (!id) {
    return {
      required: true,
      method: '',
      reason: 'unknown_method',
      hint: 'Укажите способ доставки. Пока он не выбран, считаем, что ЭТрН может понадобиться.',
    };
  }
  const meta = DELIVERY_METHODS[id];
  return {
    required: meta.etrnRequired === true,
    method: id,
    reason: meta.etrnRequired ? 'carriage_contract' : id,
    hint: meta.hint,
  };
}

export function etrnStatusLabel({ method, status, uid } = {}) {
  const req = etrnRequirement(method);
  if (!req.required) return 'ЭТрН не нужна';
  const cleanUid = String(uid || '').trim();
  if (cleanUid) return 'УИД внесён';
  if (status === 'cancelled') return 'Отменена';
  if (status === 'prepared' || status === 'in_transit' || status === 'delivered') {
    return 'Нужна ЭТрН';
  }
  return 'Черновик ЭТрН';
}
