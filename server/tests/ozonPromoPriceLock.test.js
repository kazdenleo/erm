import { ozonSellerPromotionActive } from '../src/utils/ozonPromoPriceLock.js';

describe('ozonPromoPriceLock', () => {
  test('акция продавца в marketing_actions блокирует смену цены', () => {
    expect(
      ozonSellerPromotionActive({
        marketing_actions: {
          ozon_actions_exist: false,
          actions: [{ title: 'Эластичный бустинг', value: 10 }],
        },
        price: { price: '1204', marketing_seller_price: '1204' },
      })
    ).toBe(true);
  });

  test('только акция Ozon без входа продавца цену не блокирует', () => {
    expect(
      ozonSellerPromotionActive({
        marketing_actions: { ozon_actions_exist: true, actions: [] },
        price: { price: '1305', marketing_seller_price: '1305' },
      })
    ).toBe(false);
  });

  test('скидка продавца видна по зазору цены, даже без списка акций', () => {
    expect(
      ozonSellerPromotionActive({
        price: { price: '1305', marketing_seller_price: '1204' },
      })
    ).toBe(true);
  });

  test('пустой ответ не блокирует отправку', () => {
    expect(ozonSellerPromotionActive(null)).toBe(false);
    expect(ozonSellerPromotionActive({})).toBe(false);
  });
});
