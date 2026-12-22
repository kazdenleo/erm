/**
 * Ярлыки грузомест Маркета приходят листом A4, по одному грузоместу на страницу.
 * Термопринтер коробов печатает ленту 75×120 и из многостраничного PDF берёт только первый лист.
 * Готовим каждую страницу отдельно: обрезаем поля A4, кладём ярлык на 75×120
 * и поворачиваем так же, как этикетки коробов Ozon — иначе Print Helper печатает лист боком.
 */

import { PDFDocument, degrees } from 'pdf-lib';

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
 * Одна страница ярлыка Маркета → PDF 75×120 для термопринтера коробов.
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

  // Поворот на 90° по часовой: высота ярлыка ложится поперёк ленты 75 мм.
  const scale = Math.min(
    (YM_THERMAL_WIDTH_PT - 2 * PAGE_MARGIN_PT) / srcH,
    (YM_THERMAL_HEIGHT_PT - 2 * PAGE_MARGIN_PT) / srcW
  );
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const boxW = drawH;
  const boxH = drawW;
  const left = (YM_THERMAL_WIDTH_PT - boxW) / 2;
  const bottom = (YM_THERMAL_HEIGHT_PT - boxH) / 2;

  page.drawPage(embedded, {
    x: left,
    y: bottom + boxH,
    width: drawW,
    height: drawH,
    rotate: degrees(-90),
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
