import {
  isImmediateScanQuery,
  isIncompleteProductSearchQuery,
  isLikelyLocationScan,
  normalizeProductSearchQuery,
} from './productSearch.js';

describe('живой поиск товара', () => {
  test('normalizeProductSearchQuery снимает перевод строки', () => {
    expect(normalizeProductSearchQuery(' 501-24 \n')).toBe('501-24');
  });

  test('не ищет по обрыву вроде 501-', () => {
    expect(isIncompleteProductSearchQuery('')).toBe(true);
    expect(isIncompleteProductSearchQuery('5')).toBe(true);
    expect(isIncompleteProductSearchQuery('501-')).toBe(true);
    expect(isIncompleteProductSearchQuery('DT.')).toBe(true);
    expect(isIncompleteProductSearchQuery('501-24')).toBe(false);
    expect(isIncompleteProductSearchQuery('501')).toBe(false);
  });

  test('артикул 501-24 не считается адресом ячейки', () => {
    expect(isLikelyLocationScan('501-24')).toBe(false);
    expect(isLikelyLocationScan('501-2')).toBe(false);
    expect(isLikelyLocationScan('7-3-5')).toBe(true);
    expect(isLikelyLocationScan('A-01-02')).toBe(true);
    expect(isLikelyLocationScan('L12')).toBe(true);
  });

  test('ручной набор 501-24 не уходит в автоскан', () => {
    expect(isImmediateScanQuery('501-', { manualTypingMode: true })).toBe(false);
    expect(isImmediateScanQuery('501-24', { manualTypingMode: true })).toBe(false);
    expect(isImmediateScanQuery('501-2', { manualTypingMode: true })).toBe(false);
    expect(isImmediateScanQuery('4601234567890', { manualTypingMode: true })).toBe(true);
    expect(isImmediateScanQuery('DT-353', { manualTypingMode: true })).toBe(true);
    expect(isImmediateScanQuery('7-3-5', { manualTypingMode: true })).toBe(true);
  });
});
