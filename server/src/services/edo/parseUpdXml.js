/**
 * Разбор УПД / УКД формата ФНС (ON_NSCHFDOPPR, ON_NKORSCHFDOPPR).
 * Не полный XML-парсер: документы ФНС — атрибуты и вложенные КИЗ.
 */

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function attrIn(xml, name) {
  const re = new RegExp(`(?:^|[\\s<])${name}\\s*=\\s*"([^"]*)"`, 'i');
  const m = String(xml || '').match(re);
  return m ? decodeEntities(m[1]).trim() : '';
}

function tagRe(tag, flags = '') {
  return new RegExp(`<${tag}(?=[\\s>/])[\\s\\S]*?</${tag}>`, flags);
}

function sliceTag(xml, tag) {
  const m = String(xml || '').match(tagRe(tag, 'i'));
  return m ? m[0] : '';
}

function texts(xml, tag) {
  const re = new RegExp(`<${tag}(?=[\\s>/])[^>]*>([^<]*)</${tag}>`, 'gi');
  const out = [];
  let m;
  const src = String(xml || '');
  while ((m = re.exec(src))) {
    const t = decodeEntities(m[1]).trim();
    if (t) out.push(t);
  }
  return out;
}

function blocks(xml, tag) {
  const re = tagRe(tag, 'gi');
  const out = [];
  let m;
  const src = String(xml || '');
  while ((m = re.exec(src))) out.push(m[0]);
  return out;
}

function toNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function ruDateToIso(value) {
  const s = String(value || '').trim();
  const ru = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return null;
}

function gtinDigits(value) {
  const d = String(value || '').replace(/\D/g, '');
  if (d.length < 8 || d.length > 14) return '';
  return d.padStart(14, '0').slice(-14);
}

export function decodeXmlBuffer(buf) {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const head = buffer.slice(0, 240).toString('latin1');
  const m = head.match(/encoding\s*=\s*["']([^"']+)["']/i);
  const enc = String(m?.[1] || 'utf-8').toLowerCase();
  if (enc.includes('1251') || enc.includes('windows')) {
    try {
      return new TextDecoder('windows-1251').decode(buffer);
    } catch {
      return buffer.toString('utf8');
    }
  }
  return buffer.toString('utf8');
}

function detectDocType(xml) {
  const fileId = attrIn(xml.slice(0, 1500), 'ИдФайл').toUpperCase();
  if (fileId.includes('NKORSCHFDOPPR') || fileId.includes('KORSCHFDOPPR')) return 'ukd';
  if (fileId.includes('NSCHFDOPPR') || fileId.includes('SCHFDOPPR')) return 'upd';
  if (/<СвКСчФ\b/i.test(xml)) return 'ukd';
  if (/<СвСчФакт\b/i.test(xml) || /<СведТов\b/i.test(xml)) return 'upd';
  return '';
}

function sellerSlice(xml) {
  return sliceTag(xml, 'СвПрод') || sliceTag(xml, 'СвПродПер') || '';
}

/**
 * @param {string} xml
 * @returns {{ parsed: boolean, docType?: string, docNumber?: string|null, docDate?: string|null, totalSum?: number|null, vatSum?: number|null, counterpartyName?: string|null, counterpartyInn?: string|null, counterpartyKpp?: string|null, lines?: object[], cisCodes?: string[] }}
 */
export function parseUpdXml(xml) {
  const src = String(xml || '').replace(/^\uFEFF/, '');
  if (!src.includes('<')) return { parsed: false };
  const docType = detectDocType(src);
  if (!docType) return { parsed: false };

  const seller = sellerSlice(src);
  const header = sliceTag(src, 'СвСчФакт') || sliceTag(src, 'СвКСчФ') || sliceTag(src, 'Документ');
  const docNumber = attrIn(header, 'НомерДок')
    || attrIn(header, 'НомерСчФ')
    || attrIn(header, 'НомерКСчФ')
    || null;
  const docDate = ruDateToIso(
    attrIn(header, 'ДатаДок') || attrIn(header, 'ДатаСчФ') || attrIn(header, 'ДатаКСчФ')
  );

  const inn = (attrIn(seller, 'ИННЮЛ') || attrIn(seller, 'ИННФЛ') || attrIn(seller, 'ИНН') || '')
    .replace(/\D/g, '')
    .slice(0, 12);
  const kpp = (attrIn(seller, 'КПП') || '').replace(/\D/g, '').slice(0, 9);
  const person = [attrIn(seller, 'Фамилия'), attrIn(seller, 'Имя'), attrIn(seller, 'Отчество')]
    .filter(Boolean)
    .join(' ');
  const name = attrIn(seller, 'НаимОрг') || attrIn(seller, 'НаимИП') || person || null;

  const lineBlocks = blocks(src, 'СведТов');
  const lines = lineBlocks.map((block, index) => {
    const extra = sliceTag(block, 'ДопСведТов') || block;
    const article = attrIn(extra, 'КодТов') || attrIn(block, 'КодТов') || attrIn(block, 'АртикулТов') || '';
    const qtyRaw = attrIn(block, 'КолТовПосле') || attrIn(block, 'КолТов') || attrIn(block, 'КолТовДо');
    const cis = [...texts(block, 'КИЗ'), ...texts(block, 'НомУпак')];
    const gtin = gtinDigits(attrIn(extra, 'ГТИН') || attrIn(block, 'ГТИН') || attrIn(extra, 'GTIN'));
    return {
      lineNo: index + 1,
      name: attrIn(block, 'НаимТов') || null,
      article: article || null,
      quantity: toNumber(qtyRaw),
      price: toNumber(attrIn(block, 'ЦенаТов')),
      vatRate: attrIn(block, 'НалСт') || null,
      gtin: gtin || null,
      cisCodes: cis,
    };
  });

  const totalSlice = sliceTag(src, 'ВсегоОпл') || sliceTag(src, 'ВсегоУвел') || '';
  let totalSum = toNumber(attrIn(totalSlice, 'СтТовУчНалВсего'));
  const vatSlice = sliceTag(totalSlice, 'СумНалВсего') || totalSlice;
  const vatSum = toNumber(attrIn(vatSlice, 'СумНал')) || toNumber(texts(vatSlice, 'СумНал')[0]);
  if (totalSum == null) {
    const fromLines = lineBlocks.reduce(
      (acc, block) => acc + (toNumber(attrIn(block, 'СтТовУчНал')) || 0),
      0
    );
    totalSum = fromLines || null;
  }

  const cisCodes = [];
  const seen = new Set();
  for (const line of lines) {
    for (const code of line.cisCodes) {
      if (seen.has(code)) continue;
      seen.add(code);
      cisCodes.push(code);
    }
  }

  return {
    parsed: true,
    docType,
    docNumber: docNumber || null,
    docDate,
    totalSum,
    vatSum,
    counterpartyName: name,
    counterpartyInn: inn || null,
    counterpartyKpp: kpp || null,
    lines,
    cisCodes,
  };
}
