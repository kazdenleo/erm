import {
  isExpressBlockedByPackedAhead,
  isPackingBlockedByCollect,
  packingNotCollectedMessage,
} from '../src/utils/fboPackingCollectGate.js';

describe('fbo packing requires collect', () => {
  test('blocks packing when nothing is collected', () => {
    expect(isPackingBlockedByCollect(0, 0)).toBe(true);
  });

  test('blocks packing when cargo already holds every collected unit', () => {
    expect(isPackingBlockedByCollect(2, 2)).toBe(true);
  });

  test('blocks packing when cargo is already ahead of collect', () => {
    expect(isPackingBlockedByCollect(6, 0)).toBe(true);
  });

  test('allows packing while collected units are still outside cargo', () => {
    expect(isPackingBlockedByCollect(1, 2)).toBe(false);
  });

  test('express stops only when cargo is already ahead of collect', () => {
    expect(isExpressBlockedByPackedAhead(6, 0)).toBe(true);
    expect(isExpressBlockedByPackedAhead(2, 2)).toBe(false);
    expect(isExpressBlockedByPackedAhead(0, 0)).toBe(false);
  });

  test('message asks to collect before the next box scan', () => {
    expect(packingNotCollectedMessage('DTSN2214RL', 0, 0)).toContain('собрано 0');
    expect(packingNotCollectedMessage('DTSN2214RL', 6, 0)).toContain('Сборка');
  });
});
