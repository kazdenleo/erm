import { PDFDocument } from 'pdf-lib';
import {
  formatYmInternalCargoLabel,
  isYmInternalCargoBarcode,
  nextYmInternalCargoBoxNo,
  parseYmInternalCargoBoxNo,
  ymInternalCargoBarcode,
} from '../src/utils/ymInternalCargo.js';
import {
  YM_INTERNAL_LABEL_HEIGHT_PT,
  YM_INTERNAL_LABEL_WIDTH_PT,
  buildYmInternalCargoLabelPdfBuffer,
} from '../src/services/ymInternalCargoLabels.service.js';

describe('ymInternalCargo', () => {
  test('builds and reads internal box barcodes', () => {
    expect(ymInternalCargoBarcode(226, 3)).toBe('YM226-3');
    expect(parseYmInternalCargoBoxNo('YM226-3', 226)).toBe(3);
    expect(isYmInternalCargoBarcode('B0255348D1E003B52DA4', 226)).toBe(false);
    expect(nextYmInternalCargoBoxNo(['YM226-1', 'B0255', 'YM226-4'], 226)).toBe(5);
  });

  test('shows supply number, city and box number', () => {
    expect(
      formatYmInternalCargoLabel(
        {
          id: 226,
          externalShipmentNumber: '123456789',
          placementCluster: 'Казань',
        },
        'YM226-2'
      )
    ).toBe('№ 123456789 · Казань · короб 2');
  });
});

describe('ymInternalCargoLabels page size', () => {
  test('prints internal cargo barcode on a 57x40 sticker', async () => {
    const pdf = await buildYmInternalCargoLabelPdfBuffer(
      {
        id: 226,
        marketplace: 'ym',
        externalShipmentNumber: '123456789',
        placementCluster: 'Казань',
      },
      [{ barcode: 'YM226-2' }]
    );
    const loaded = await PDFDocument.load(pdf);
    expect(loaded.getPageCount()).toBe(1);
    const { width, height } = loaded.getPage(0).getSize();
    expect(width).toBeCloseTo(YM_INTERNAL_LABEL_WIDTH_PT, 1);
    expect(height).toBeCloseTo(YM_INTERNAL_LABEL_HEIGHT_PT, 1);
  });
});
