/**
 * Ярлыки грузомест Маркета приходят листом A4, по одному грузоместу на страницу.
 * Термопринтер печатает ленту 120×75 (в программе это 75×120) и из многостраничного PDF
 * берёт только первый лист. Готовим каждую страницу отдельно: обрезаем поля A4
 * и кладём ярлык вдоль этикетки, без поворота — так же, как остальные этикетки 120×75.
 * Штрихкод грузоместа читаем из текста страницы: API Маркета отдаёт только PDF.
 */

import zlib from 'zlib';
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

const YM_CARGO_BARCODE_RE = /^B[0-9A-Z]{8,32}$/i;

function pdfError(message, statusCode = 502) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function readPdfObjects(latin) {
  const objects = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = re.exec(latin))) {
    if (Number(match[2]) !== 0) continue;
    const id = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const end = latin.indexOf('endobj', bodyStart);
    if (end < 0) continue;
    objects.set(id, { body: latin.slice(bodyStart, end), bodyStart });
    re.lastIndex = end + 6;
  }
  return objects;
}

function decodePdfStream(latin, obj) {
  const streamAt = obj.body.indexOf('stream');
  if (streamAt < 0) return null;
  let dataStart = obj.bodyStart + streamAt + 6;
  if (latin[dataStart] === '\r') dataStart += 1;
  if (latin[dataStart] === '\n') dataStart += 1;
  const lengthMatch = obj.body.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
  let dataEnd;
  if (lengthMatch) {
    dataEnd = dataStart + Number(lengthMatch[1]);
  } else {
    dataEnd = latin.indexOf('endstream', dataStart);
    if (dataEnd < 0) return null;
    if (latin[dataEnd - 1] === '\n') dataEnd -= 1;
    if (latin[dataEnd - 1] === '\r') dataEnd -= 1;
  }
  const raw = Buffer.from(latin.slice(dataStart, dataEnd), 'latin1');
  if (/\/FlateDecode\b/.test(obj.body)) {
    try {
      return zlib.inflateSync(raw).toString('latin1');
    } catch {
      throw pdfError('Не удалось прочитать ярлыки грузомест Маркета');
    }
  }
  return raw.toString('latin1');
}

function hexToUnicode(hex) {
  const clean = String(hex || '').replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i + 3 < clean.length; i += 4) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  }
  if (clean.length % 4 === 2) {
    out += String.fromCharCode(parseInt(clean.slice(-2), 16));
  }
  return out;
}

function parseToUnicodeMap(text) {
  const map = new Map();
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const item of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(parseInt(item[1], 16), hexToUnicode(item[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const rangeText = block[1];
    for (const item of rangeText.matchAll(
      /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g
    )) {
      const start = parseInt(item[1], 16);
      const end = parseInt(item[2], 16);
      let dest = parseInt(item[3], 16);
      for (let code = start; code <= end; code += 1, dest += 1) {
        map.set(code, String.fromCharCode(dest));
      }
    }
    for (const item of rangeText.matchAll(
      /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]*)\]/g
    )) {
      const start = parseInt(item[1], 16);
      const dests = [...item[3].matchAll(/<([0-9A-Fa-f]+)>/g)];
      dests.forEach((dest, index) => {
        map.set(start + index, hexToUnicode(dest[1]));
      });
    }
  }
  return map;
}

function readPdfLiteral(content, openIndex) {
  const bytes = [];
  let i = openIndex + 1;
  while (i < content.length) {
    const code = content.charCodeAt(i);
    if (code === 0x5c) {
      const next = content.charCodeAt(i + 1);
      if (next === 0x6e) bytes.push(0x0a);
      else if (next === 0x72) bytes.push(0x0d);
      else if (next === 0x74) bytes.push(0x09);
      else if (next === 0x62) bytes.push(0x08);
      else if (next === 0x66) bytes.push(0x0c);
      else if (next >= 0x30 && next <= 0x37) {
        let oct = content[i + 1];
        let consumed = 1;
        while (
          consumed < 3 &&
          content.charCodeAt(i + 1 + consumed) >= 0x30 &&
          content.charCodeAt(i + 1 + consumed) <= 0x37
        ) {
          oct += content[i + 1 + consumed];
          consumed += 1;
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i += 1 + consumed;
        continue;
      } else if (next === 0x0d || next === 0x0a) {
        i += next === 0x0d && content.charCodeAt(i + 2) === 0x0a ? 3 : 2;
        continue;
      } else {
        bytes.push(next);
      }
      i += 2;
      continue;
    }
    if (code === 0x29) return { bytes, end: i };
    bytes.push(code);
    i += 1;
  }
  return null;
}

function decodeIdentityH(bytes, cmap) {
  if (!bytes.length || bytes.length % 2 !== 0) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    const ch = cmap.get(code);
    if (ch == null) return '';
    out += ch;
  }
  return out;
}

function collectPdfLiterals(content) {
  const literals = [];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '(') continue;
    const parsed = readPdfLiteral(content, i);
    if (!parsed) break;
    literals.push({ index: i, bytes: parsed.bytes });
    i = parsed.end;
  }
  return literals;
}

function barcodeFromContent(content, maps) {
  const preferredAt = content.indexOf('/F2 22 Tf');
  const literals = collectPdfLiterals(content);
  const ordered =
    preferredAt >= 0
      ? [
          ...literals.filter((item) => item.index > preferredAt),
          ...literals.filter((item) => item.index <= preferredAt),
        ]
      : literals;
  for (const literal of ordered) {
    for (const cmap of maps) {
      const text = decodeIdentityH(literal.bytes, cmap).trim().toUpperCase();
      if (YM_CARGO_BARCODE_RE.test(text)) return text;
    }
  }
  return null;
}

function pageContentText(latin, objects, pageBody) {
  const single = pageBody.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
  const many = pageBody.match(/\/Contents\s*\[([^\]]*)\]/);
  const ids = single
    ? [Number(single[1])]
    : many
      ? [...many[1].matchAll(/(\d+)\s+\d+\s+R/g)].map((item) => Number(item[1]))
      : [];
  return ids
    .map((id) => {
      const obj = objects.get(id);
      return obj ? decodePdfStream(latin, obj) : '';
    })
    .filter(Boolean)
    .join('\n');
}

function collectPageIds(objects, nodeId, out, seen) {
  if (seen.has(nodeId)) return;
  seen.add(nodeId);
  const node = objects.get(nodeId);
  if (!node) return;
  if (/\/Type\s*\/Pages\b/.test(node.body)) {
    const kids = node.body.match(/\/Kids\s*\[([^\]]*)\]/);
    if (!kids) return;
    for (const kid of kids[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
      collectPageIds(objects, Number(kid[1]), out, seen);
    }
    return;
  }
  if (/\/Type\s*\/Page\b/.test(node.body)) out.push(nodeId);
}

/**
 * Штрихкоды грузомест Маркета в порядке страниц PDF.
 * @param {Buffer|Uint8Array} pdfBuffer
 * @returns {string[]}
 */
export function extractYmCargoLabelBarcodes(pdfBuffer) {
  const buf = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer || []);
  if (buf.subarray(0, 4).toString('latin1') !== '%PDF') {
    throw pdfError('Маркет вернул ярлыки грузомест не в формате PDF');
  }
  const latin = buf.toString('latin1');
  const objects = readPdfObjects(latin);
  const maps = [];
  for (const obj of objects.values()) {
    const stream = decodePdfStream(latin, obj);
    if (stream && (stream.includes('beginbfrange') || stream.includes('beginbfchar'))) {
      const map = parseToUnicodeMap(stream);
      if (map.size) maps.push(map);
    }
  }
  if (!maps.length) {
    throw pdfError('В ярлыках Маркета не удалось прочитать шрифт штрихкода');
  }

  let catalogId = null;
  for (const [id, obj] of objects) {
    if (/\/Type\s*\/Catalog\b/.test(obj.body)) {
      catalogId = id;
      break;
    }
  }
  const pagesRef = catalogId != null ? objects.get(catalogId)?.body.match(/\/Pages\s+(\d+)\s+\d+\s+R/) : null;
  const pageIds = [];
  if (pagesRef) collectPageIds(objects, Number(pagesRef[1]), pageIds, new Set());
  if (!pageIds.length) {
    throw pdfError('В PDF ярлыков Маркета нет страниц');
  }

  const barcodes = [];
  for (const pageId of pageIds) {
    const content = pageContentText(latin, objects, objects.get(pageId).body);
    const barcode = barcodeFromContent(content, maps);
    if (!barcode) {
      throw pdfError('В ярлыке Маркета не найден штрихкод грузоместа');
    }
    barcodes.push(barcode);
  }
  return barcodes;
}

/**
 * @param {Buffer|Uint8Array} pdfBuffer
 * @param {string} barcode
 * @returns {number}
 */
export function findYmCargoLabelPageIndex(pdfBuffer, barcode) {
  const code = String(barcode || '').trim().toUpperCase();
  const barcodes = extractYmCargoLabelBarcodes(pdfBuffer);
  const pageIndex = barcodes.findIndex((item) => item === code);
  if (pageIndex < 0) {
    throw pdfError('В ярлыках Маркета нет грузоместа с этим штрихкодом', 404);
  }
  return pageIndex;
}
