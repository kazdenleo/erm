import { parseOzonJson, toOzonJsonId } from '../src/utils/ozonJsonId.js';

describe('toOzonJsonId', () => {
  test('keeps small integers as number', () => {
    expect(toOzonJsonId('50001234')).toBe(50001234);
    expect(toOzonJsonId(999)).toBe(999);
  });

  test('parse keeps 19-digit cargo ids that JSON.parse would round', () => {
    const ids = ['1000000000076665123', '1000000000076665124', '1000000000076665200'];
    const raw = `{"result":{"cargoes":[${ids
      .map((id, i) => `{"key":"k${i}","value":{"cargo_id":${id}}}`)
      .join(',')}]},"count":3}`;
    const data = parseOzonJson(raw);
    expect(data.count).toBe(3);
    expect(data.result.cargoes.map((c) => c.value.cargo_id)).toEqual(ids);
    expect(JSON.parse(raw).result.cargoes.map((c) => String(c.value.cargo_id))).not.toEqual(ids);
  });

  test('preserves long Ozon cargo ids as digit strings', () => {
    const id = '1000000000064728284';
    expect(toOzonJsonId(id)).toBe(id);
    expect(toOzonJsonId(id)).not.toBe(Number(id));
  });
});
