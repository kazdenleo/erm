import {
  clusterFromInventoryWarehouse,
  normalizeForecastMarketplace,
} from '../src/services/fboSupplyForecast.service.js';

describe('кластер прогноза поставок', () => {
  test('площадка нормализуется', () => {
    expect(normalizeForecastMarketplace('Ozon')).toBe('ozon');
    expect(normalizeForecastMarketplace('yandex')).toBe('ym');
    expect(normalizeForecastMarketplace('')).toBe('wb');
  });

  test('Ozon: склад и кластер из строки снимка', () => {
    expect(clusterFromInventoryWarehouse('ozon', 'Хоругвино · Москва, МО и Дальние регионы')).toEqual({
      warehouse: 'Хоругвино',
      cluster: 'Москва, МО и Дальние регионы',
    });
  });

  test('Яндекс: склад кампании без имени региона', () => {
    expect(clusterFromInventoryWarehouse('ym', 'warehouseId:501')).toEqual({
      warehouse: 'warehouseId:501',
      cluster: 'Склад 501',
    });
  });

  test('пустой склад — без кластера', () => {
    expect(clusterFromInventoryWarehouse('ozon', '  ')).toEqual({
      warehouse: '',
      cluster: 'Без кластера',
    });
  });
});
