import {
  etrnRequirement,
  etrnStatusLabel,
  normalizeDeliveryMethod,
} from '../src/utils/etrnRequirement.js';

describe('etrnRequirement', () => {
  test('hired carrier and forwarder need a waybill', () => {
    expect(etrnRequirement('hired_carrier').required).toBe(true);
    expect(etrnRequirement('forwarder').required).toBe(true);
  });

  test('own transport, self delivery and marketplace pickup do not', () => {
    expect(etrnRequirement('own_transport').required).toBe(false);
    expect(etrnRequirement('self_delivery').required).toBe(false);
    expect(etrnRequirement('marketplace_pickup').required).toBe(false);
  });

  test('unknown method stays cautious', () => {
    const decision = etrnRequirement('teleport');
    expect(decision.required).toBe(true);
    expect(decision.reason).toBe('unknown_method');
    expect(normalizeDeliveryMethod('teleport')).toBe('');
  });
});

describe('etrnStatusLabel', () => {
  test('own transport is marked as not required', () => {
    expect(etrnStatusLabel({ method: 'own_transport', status: 'draft', uid: '' })).toBe('ЭТрН не нужна');
  });

  test('uid wins over draft status', () => {
    expect(etrnStatusLabel({ method: 'hired_carrier', status: 'draft', uid: 'UID-1' })).toBe('УИД внесён');
  });

  test('prepared hired trip still needs a waybill', () => {
    expect(etrnStatusLabel({ method: 'hired_carrier', status: 'prepared', uid: '' })).toBe('Нужна ЭТрН');
  });
});
