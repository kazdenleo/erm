import { wbClusterFromPvzName } from '../src/utils/wbBuyerCluster.js';

describe('wbClusterFromPvzName', () => {
  test('maps buyer PVZ address to the same clusters as the FBO forecast', () => {
    expect(wbClusterFromPvzName('Ленинградская область Мурино улица Шувалова 27/7')).toBe(
      'Северо-Западный'
    );
    expect(wbClusterFromPvzName('Свердловская область село Костино Школьная улица 1')).toBe(
      'Уральский'
    );
    expect(wbClusterFromPvzName('Новосибирская область Татарск Смирновская улица 78А')).toBe(
      'Дальневосточный и Сибирский'
    );
    expect(wbClusterFromPvzName('Красноярский край Ачинск 26')).toBe(
      'Дальневосточный и Сибирский'
    );
    expect(wbClusterFromPvzName('Удмуртская Республика посёлок Яр Советская улица')).toBe(
      'Приволжский'
    );
    expect(wbClusterFromPvzName('Рязанская область Рязань Семчинская улица 3')).toBe('Центральный');
    expect(wbClusterFromPvzName('Краснодарский край Сочи')).toBe('Южный и Северо-Кавказский');
    expect(wbClusterFromPvzName('Республика Северная Осетия — Алания Владикавказ')).toBe(
      'Южный и Северо-Кавказский'
    );
    expect(wbClusterFromPvzName('Сахалинская область Южно-Сахалинск')).toBe(
      'Дальневосточный и Сибирский'
    );
    expect(wbClusterFromPvzName('Республика Саха (Якутия) Якутск')).toBe(
      'Дальневосточный и Сибирский'
    );
  });

  test('does not treat a street inside another region as that region', () => {
    expect(wbClusterFromPvzName('Москва улица Комиссарова 1')).toBe('Центральный');
  });

  test('empty address has no cluster', () => {
    expect(wbClusterFromPvzName('')).toBe(null);
    expect(wbClusterFromPvzName(null)).toBe(null);
  });
});