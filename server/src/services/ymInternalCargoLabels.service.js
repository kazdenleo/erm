/**
 * Внутренние этикетки грузомест Яндекс.Маркета: номер поставки, город, номер короба
 * и ШК грузоместа. Печатаются на стикер 57×40.
 */

import bwipjs from 'bwip-js';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import fboSuppliesService from './fboSupplies.service.js';
import fboSuppliesPackingService from './fboSuppliesPacking.service.js';
import { getLabelSvgFontFaceCss, LABEL_FONT_FAMILY } from '../utils/labelFonts.js';
import {
  formatYmInternalCargoLabel,
  isYmInternalCargoBarcode,
  parseYmInternalCargoBoxNo,
  ymSupplyCity,
  ymSupplyNumber,
} from '../utils/ymInternalCargo.js';

const PX_PER_MM = 12;
export const YM_INTERNAL_LABEL_WIDTH_MM = 57;
export const YM_INTERNAL_LABEL_HEIGHT_MM = 40;
const MM_TO_PT = 72 / 25.4;
export const YM_INTERNAL_LABEL_WIDTH_PT = YM_INTERNAL_LABEL_WIDTH_MM * MM_TO_PT;
export const YM_INTERNAL_LABEL_HEIGHT_PT = YM_INTERNAL_LABEL_HEIGHT_MM * MM_TO_PT;

function escXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapLabelLine(text, maxChars) {
  const value = String(text || '').trim();
  if (!value) return [''];
  if (value.length <= maxChars) return [value];
  const words = value.split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    current = word;
  }
  if (current) lines.push(current);
  return lines.slice(0, 2);
}

function isYmSupply(supply) {
  const mp = String(supply?.marketplace || '').trim().toLowerCase();
  return mp === 'ym' || mp === 'yandex' || mp.includes('yandex');
}

async function renderYmInternalCargoLabelPng(supply, cargo) {
  const barcode = String(cargo?.barcode || '').trim();
  const boxNo = parseYmInternalCargoBoxNo(barcode, supply.id);
  if (!boxNo) {
    const err = new Error('Внутренняя этикетка есть только у грузоместа, созданного в программе');
    err.statusCode = 400;
    throw err;
  }

  const W = Math.round(YM_INTERNAL_LABEL_WIDTH_MM * PX_PER_MM);
  const H = Math.round(YM_INTERNAL_LABEL_HEIGHT_MM * PX_PER_MM);
  const pad = Math.round(1.6 * PX_PER_MM);
  const supplyNo = ymSupplyNumber(supply);
  const city = ymSupplyCity(supply) || 'Город не указан';
  const cityLines = wrapLabelLine(city, 28);
  const fontCss = getLabelSvgFontFaceCss();

  const barcodeBuf = await bwipjs.toBuffer({
    bcid: 'code128',
    text: barcode,
    scale: 3,
    height: 10,
    includetext: false,
    paddingwidth: 0,
    paddingheight: 0,
  });
  const barcodeW = W - pad * 2;
  const barcodeH = Math.round(11 * PX_PER_MM);
  const barcodeTop = H - pad - barcodeH - 28;
  const barcodeFitted = await sharp(barcodeBuf)
    .resize({ width: barcodeW, height: barcodeH, fit: 'fill', kernel: sharp.kernel.nearest })
    .png()
    .toBuffer();
  const citySvg = cityLines
    .map(
      (line, index) =>
        `<text x="${W / 2}" y="${pad + 52 + index * 16}" font-family="${LABEL_FONT_FAMILY}" font-size="13"
        font-weight="700" text-anchor="middle" fill="#000">${escXml(line)}</text>`
    )
    .join('\n  ');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <defs><style type="text/css"><![CDATA[
${fontCss}
  ]]></style></defs>
  <rect width="100%" height="100%" fill="#fff"/>
  <text x="${pad}" y="${pad + 16}" font-family="${LABEL_FONT_FAMILY}" font-size="13"
        font-weight="700" text-anchor="start" fill="#000">№ ${escXml(supplyNo)}</text>
  <text x="${W - pad}" y="${pad + 16}" font-family="${LABEL_FONT_FAMILY}" font-size="16"
        font-weight="700" text-anchor="end" fill="#000">Короб ${boxNo}</text>
  ${citySvg}
  <text x="${W / 2}" y="${barcodeTop - 6}" font-family="${LABEL_FONT_FAMILY}" font-size="11"
        text-anchor="middle" fill="#000">ШК грузоместа</text>
  <text x="${W / 2}" y="${H - pad + 2}" font-family="${LABEL_FONT_FAMILY}" font-size="12"
        font-weight="700" text-anchor="middle" fill="#000">${escXml(barcode)}</text>
</svg>`;

  return sharp(Buffer.from(svg))
    .composite([{ input: barcodeFitted, left: pad, top: barcodeTop }])
    .png()
    .toBuffer();
}

export async function buildYmInternalCargoLabelPdfBuffer(supply, cargos) {
  const pdf = await PDFDocument.create();
  for (const cargo of cargos || []) {
    const png = await renderYmInternalCargoLabelPng(supply, cargo);
    const img = await pdf.embedPng(png);
    const page = pdf.addPage([YM_INTERNAL_LABEL_WIDTH_PT, YM_INTERNAL_LABEL_HEIGHT_PT]);
    page.drawImage(img, {
      x: 0,
      y: 0,
      width: YM_INTERNAL_LABEL_WIDTH_PT,
      height: YM_INTERNAL_LABEL_HEIGHT_PT,
    });
  }
  return Buffer.from(await pdf.save());
}

class YmInternalCargoLabelsService {
  async buildCargoLabelsPdf(supplyId, cargoBarcodes, { profileId } = {}) {
    const supply = await fboSuppliesService.getById(supplyId, {
      profileId,
      skipReserveEnrichment: true,
      skipPackingEval: true,
    });
    if (!supply) {
      const err = new Error('Поставка не найдена');
      err.statusCode = 404;
      throw err;
    }
    if (!isYmSupply(supply)) {
      const err = new Error('Внутренние этикетки доступны только для поставок Яндекс.Маркета');
      err.statusCode = 400;
      throw err;
    }

    const packing = await fboSuppliesPackingService.getPackingState(supplyId, { profileId });
    const byBarcode = new Map(
      (packing?.cargoUnits || [])
        .filter((unit) => unit?.barcode)
        .map((unit) => [String(unit.barcode).trim(), unit])
    );
    const requested = [...new Set((cargoBarcodes || []).map((code) => String(code).trim()).filter(Boolean))];
    if (!requested.length) {
      const err = new Error('Укажите грузоместо для внутренней этикетки');
      err.statusCode = 400;
      throw err;
    }

    const cargos = [];
    for (const barcode of requested) {
      const cargo = byBarcode.get(barcode);
      if (!cargo || !isYmInternalCargoBarcode(cargo.barcode, supply.id)) {
        const err = new Error(`Внутреннее грузоместо не найдено: ${barcode}`);
        err.statusCode = 404;
        throw err;
      }
      cargos.push(cargo);
    }

    return {
      buffer: await buildYmInternalCargoLabelPdfBuffer(supply, cargos),
      cargoIds: requested,
      label: formatYmInternalCargoLabel(supply, requested[0]),
    };
  }
}

export default new YmInternalCargoLabelsService();
