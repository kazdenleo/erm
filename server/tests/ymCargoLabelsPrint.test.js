import { PDFDocument } from 'pdf-lib';
import {
  YM_THERMAL_HEIGHT_PT,
  YM_THERMAL_WIDTH_PT,
  buildYmThermalCargoLabelPages,
  extractYmCargoLabelBarcodes,
  findYmCargoLabelPageIndex,
} from '../src/services/ymCargoLabelsPrint.service.js';

function encodeIdentityH(text) {
  return [...text]
    .map((ch) => {
      const code = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
      return String.fromCharCode(parseInt(code.slice(0, 2), 16), parseInt(code.slice(2), 16));
    })
    .join('');
}

function buildYmBarcodePdf(barcodes) {
  const uniqueChars = barcodes
    .join('')
    .split('')
    .filter((ch, index, all) => all.indexOf(ch) === index);
  const cmap = ` /CIDInit /ProcSet findresource begin
12 dict begin
begincmap
1 begincodespacerange
<0000><FFFF>
endcodespacerange
${uniqueChars.length} beginbfchar
${uniqueChars
  .map((ch) => {
    const src = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    return `<${src}><${src}>`;
  })
  .join('\n')}
endbfchar
endcmap
`;
  const objects = [];
  const add = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = add('<< /Type /Catalog /Pages 2 0 R >>');
  const pagesId = add('');
  const pageIds = [];
  const contentIds = [];
  for (const barcode of barcodes) {
    const content = `BT /F2 22 Tf (${encodeIdentityH(barcode)}) Tj ET`;
    contentIds.push(add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
    pageIds.push(0);
  }
  const fontId = add('<< /Type /Font /Subtype /Type0 /BaseFont /Dummy /ToUnicode 0 0 R >>');
  const cmapId = add(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
  objects[fontId - 1] = `<< /Type /Font /Subtype /Type0 /BaseFont /Dummy /ToUnicode ${cmapId} 0 R >>`;
  for (let i = 0; i < barcodes.length; i += 1) {
    pageIds[i] = add(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Contents ${contentIds[i]} 0 R /Resources << /Font << /F2 ${fontId} 0 R >> >> >>`
    );
  }
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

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

  test('reads Market cargo barcodes in PDF page order', () => {
    const barcodes = ['B0255348D1E003B52DA4', 'B0255348D1E003B52DB3', 'B0255348D1E003B52E29'];
    const pdf = buildYmBarcodePdf(barcodes);
    expect(extractYmCargoLabelBarcodes(pdf)).toEqual(barcodes);
    expect(findYmCargoLabelPageIndex(pdf, 'b0255348d1e003b52db3')).toBe(1);
  });
});
