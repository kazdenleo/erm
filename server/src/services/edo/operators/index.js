import { diadocOperator } from './diadoc.js';
import { sbisOperator } from './sbis.js';
import { taxcomOperator } from './taxcom.js';
import { astralOperator } from './astral.js';
import { edoError } from '../../../utils/edo.js';

export const EDO_OPERATOR_ADAPTERS = Object.freeze({
  diadoc: diadocOperator,
  sbis: sbisOperator,
  taxcom: taxcomOperator,
  astral: astralOperator,
});

export function getEdoAdapter(operatorId) {
  const adapter = EDO_OPERATOR_ADAPTERS[operatorId];
  if (!adapter) throw edoError('Неизвестный оператор ЭДО');
  return adapter;
}
