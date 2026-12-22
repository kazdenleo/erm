/**
 * Ярлыки грузомест Маркета приходят листом A4, по одному грузоместу на страницу.
 * Термопринтер печатает ленту 120×75 (в программе это 75×120) и из многостраничного PDF
 * берёт только первый лист. Готовим каждую страницу отдельно: обрезаем поля A4
 * и кладём ярлык вдоль этикетки, без поворота — так же, как остальные этикетки 120×75.
 */

import { PDFDocument } from 'pdf-lib';

const MM_TO_PT = 72 / 25.4;

export const YM_THERMAL_WIDTH_MM = 75;
export const YM_THERMAL_HEIGHT_MM = 120;
export const YM_THERMAL_WIDTH_PT = YM_THERMAL_WIDTH_MM * MM_TO_PT;
export const YM_THERMAL_HEIGHT_PT = YM_THERMAL_HEIGHT_MM * MM_TO_PT;

/** Рамка ярлыка на листе A4 Маркета, в пунктах PDF. */
const YM_A4_LABEL_CROP = {
  left: 50,
  right: 550,
  bottom: 112,
  top: 782,
};

const PAGE_MARGIN_PT = 2 * MM_TO_PT;

function isA4Page(width, height) {
  return Math.abs(width - 595) < 3 && Math.abs(height - 842) < 3;
}

function cropForPage(page) {
  const { width, height } = page.getSize();
  if (!isA4Page(width, height)) {
    return { left: 0, right: width, bottom: 0, top: height };
  }
  return YM_A4_LABEL_CROP;
}

/**
 * Одна страница ярлыка Маркета → PDF 75×120, текст вдоль этикетки 120×75.
 * @param {import('pdf-lib').PDFDocument} src
 * @param {number} pageIndex
 * @returns {Promise<Buffer>}
 */
async function buildThermalPage(src, pageIndex) {
  const srcPage = src.getPage(pageIndex);
  const crop = cropForPage(srcPage);
  const srcW = crop.right - crop.left;
  const srcH = crop.top - crop.bottom;

  const out = await PDFDocument.create();
  const embedded = await out.embedPage(srcPage, crop);
  const page = out.addPage([YM_THERMAL_WIDTH_PT, YM_THERMAL_HEIGHT_PT]);

  // Без поворота: этикетка 120×75 в программе — страница 75 мм шириной и 120 мм высотой.
  const scale = Math.min(
    (YM_THERMAL_WIDTH_PT - 2 * PAGE_MARGIN_PT) / srcW,
    (YM_THERMAL_HEIGHT_PT - 2 * PAGE_MARGIN_PT) / srcH
  );
  const drawW = srcW * scale;
  const drawH = srcH * scale;

  page.drawPage(embedded, {
    x: (YM_THERMAL_WIDTH_PT - drawW) / 2,
    y: (YM_THERMAL_HEIGHT_PT - drawH) / 2,
    width: drawW,
    height: drawH,
  });

  return Buffer.from(await out.save());
}

/**
 * @param {Buffer|Uint8Array} pdfBuffer
 * @returns {Promise<Buffer[]>}
 */
export async function buildYmThermalCargoLabelPages(pdfBuffer) {
  const src = await PDFDocument.load(pdfBuffer);
  const count = src.getPageCount();
  if (!count) {
    const err = new Error('В PDF ярлыков Маркета нет страниц');
    err.statusCode = 502;
    throw err;
  }
  const pages = [];
  for (let i = 0; i < count; i++) {
    pages.push(await buildThermalPage(src, i));
  }
  return pages;
}

/**
 * @param {Buffer[]} pages
 * @returns {Promise<Buffer>}
 */
export async function mergeYmThermalCargoLabelPages(pages) {
  const merged = await PDFDocument.create();
  for (const pageBuf of pages || []) {
    const doc = await PDFDocument.load(pageBuf);
    const copied = await merged.copyPages(doc, doc.getPageIndices());
    for (const page of copied) merged.addPage(page);
  }
  return Buffer.from(await merged.save());
}
