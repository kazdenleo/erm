import { isWbHumanOrderId, isWbInternalOrderKey, pickWbHumanOrderId } from '../src/utils/wbDisplayOrderId.js';

describe('wbDisplayOrderId', () => {
  test('mp.* srid is internal, assembly id is the order number', () => {
    expect(isWbInternalOrderKey('mp.f:2387f1012d46eead57c8bdb53d7b4a4r')).toBe(true);
    expect(isWbInternalOrderKey('mp.f7cece99b1bc4d8185a8cb7001af838e.r')).toBe(true);
    expect(isWbHumanOrderId('3812345678')).toBe(true);
    expect(isWbHumanOrderId('0')).toBe(false);
    expect(
      pickWbHumanOrderId({
        srid: 'mp.d1b56a7293b4ef0930843f56d22940e.r',
        assembly_id: '3812345678',
        gNumber: 'mp.something',
      })
    ).toBe('3812345678');
    expect(pickWbHumanOrderId({ srid: 'mp.abc.r', orderId: 0, assembly_id: '' })).toBe(null);
  });
});
