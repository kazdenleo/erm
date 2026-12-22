import { PDFDocument } from 'pdf-lib';
import {
  YM_THERMAL_HEIGHT_PT,
  YM_THERMAL_WIDTH_PT,
  buildYmThermalCargoLabelPages,
} from '../src/services/ymCargoLabelsPrint.service.js';

async function makeA4Pdf(pageCount) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`box ${i + 1}`, { x: 80, y: 700, size: 18 });
  }
  return Buffer.from(await doc.save());
}

describe('ymCargoLabelsPrint', () => {
  test('splits Market A4 PDF into one upright 75x120 page per cargo label', async () => {
    const pages = await buildYmThermalCargoLabelPages(await makeA4Pdf(5));
    expect(pages).toHaveLength(5);
    for (const buf of pages) {
      const doc = await PDFDocument.load(buf);
      expect(doc.getPageCount()).toBe(1);
      const { width, height } = doc.getPage(0).getSize();
      expect(width).toBeCloseTo(YM_THERMAL_WIDTH_PT, 1);
      expect(height).toBeCloseTo(YM_THERMAL_HEIGHT_PT, 1);
    }
  });
});
