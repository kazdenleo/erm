/**
 * Чистая запись входящих: повтор того же внешнего id не создаёт второй документ.
 * Используется синком и юнит-тестом без базы.
 */

export function documentKey(doc) {
  const operator = String(doc?.operator || '').trim();
  const externalId = String(doc?.externalId ?? doc?.external_id ?? '').trim();
  if (!operator || !externalId) return '';
  return `${operator}:${externalId}`;
}

export function applyIncomingBatch(store, documents) {
  const keyList = Array.isArray(store?.keys) ? store.keys : [];
  const docs = Array.isArray(store?.docs) ? store.docs : [];
  const keys = new Set(keyList);
  let inserted = 0;
  let skipped = 0;
  for (const doc of documents || []) {
    const key = documentKey(doc);
    if (!key || keys.has(key)) {
      skipped += 1;
      continue;
    }
    keys.add(key);
    keyList.push(key);
    docs.push(doc);
    inserted += 1;
  }
  if (store && typeof store === 'object') {
    store.keys = keyList;
    store.docs = docs;
  }
  return { inserted, skipped };
}

export async function syncWithAdapter(store, adapter, cursor) {
  const batch = await adapter.fetchIncoming({}, cursor);
  const result = applyIncomingBatch(store, batch?.documents || []);
  return {
    ...result,
    nextCursor: batch?.nextCursor != null ? batch.nextCursor : (cursor ?? null),
  };
}
