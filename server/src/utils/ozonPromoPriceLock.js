/**
 * Товар уже в акции продавца по ответу Ozon POST /v5/product/info/prices.
 * ozon_actions_exist не учитываем: это акции самой площадки, не вход продавца.
 * Зазор price > marketing_seller_price — запасной признак скидки продавца,
 * если список actions ещё не пришёл.
 */
export function ozonSellerPromotionActive(item) {
  if (!item || typeof item !== 'object') return false;
  const blocks = [item.marketing_actions, item.price?.marketing_actions].filter(
    (block) => block && typeof block === 'object'
  );
  for (const block of blocks) {
    const actions = Array.isArray(block.actions) ? block.actions : [];
    if (actions.some((action) => String(action?.title || '').trim())) return true;
  }
  const price = item.price && typeof item.price === 'object' ? item.price : null;
  if (!price) return false;
  const seller = Number(price.price);
  const marketing = Number(price.marketing_seller_price);
  return (
    Number.isFinite(seller) &&
    seller > 0 &&
    Number.isFinite(marketing) &&
    marketing > 0 &&
    marketing + 0.5 < seller
  );
}
