/**
 * Desktop catalog scraper installer for Settings → Application.
 * Files: data/catalog-parser/SborshikKatalogov-setup.exe + meta.json
 * Access: profile name «Автолюбитель» only.
 */

import crypto from 'crypto';
import fs from 'fs';
import { join } from 'path';
import { query } from '../config/database.js';
import { DATA_DIR } from '../utils/storage.js';

const APP_DIR = join(DATA_DIR, 'catalog-parser');
const SETUP_PATH = join(APP_DIR, 'SborshikKatalogov-setup.exe');
const META_PATH = join(APP_DIR, 'meta.json');
/** Через env можно расширить список; по умолчанию — исторический тенант. */
const ALLOWED_PROFILE_NAMES = new Set(
  String(process.env.CATALOG_PARSER_ALLOWED_PROFILES || 'автолюбитель')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

/** Кэш md5 файла установщика (инвалидируется по size+mtime). */
let _setupHashCache = { key: '', md5: null };

function readMetaFile() {
  try {
    if (!fs.existsSync(META_PATH)) return null;
    const text = fs.readFileSync(META_PATH, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

export function computeSetupMd5(filePath = SETUP_PATH) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    const key = `${st.size}:${st.mtimeMs}`;
    if (_setupHashCache.key === key && _setupHashCache.md5) return _setupHashCache.md5;
    const hash = crypto.createHash('md5');
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
    fs.closeSync(fd);
    const md5 = hash.digest('hex');
    _setupHashCache = { key, md5 };
    return md5;
  } catch {
    return null;
  }
}

export function ensureAppDir() {
  if (!fs.existsSync(APP_DIR)) fs.mkdirSync(APP_DIR, { recursive: true });
  return APP_DIR;
}

export function getSetupPath() {
  return SETUP_PATH;
}

export function setupAvailable() {
  try {
    return fs.existsSync(SETUP_PATH) && fs.statSync(SETUP_PATH).isFile() && fs.statSync(SETUP_PATH).size > 0;
  } catch {
    return false;
  }
}

export async function isCatalogParserAllowed(user) {
  if (!user) return false;
  const profileId = user.profileId ?? user.profile_id ?? null;
  if (profileId == null || profileId === '') return false;
  try {
    const result = await query(`SELECT name FROM profiles WHERE id = $1`, [profileId]);
    const name = String(result.rows[0]?.name || '')
      .trim()
      .toLowerCase();
    return ALLOWED_PROFILE_NAMES.has(name);
  } catch {
    return false;
  }
}

export function getReleaseInfo() {
  const available = setupAvailable();
  const meta = readMetaFile() || {};
  let sizeBytes = null;
  if (available) {
    try {
      sizeBytes = fs.statSync(SETUP_PATH).size;
    } catch {
      sizeBytes = null;
    }
  }
  const md5 =
    (meta.md5 && String(meta.md5).trim()) ||
    (available ? computeSetupMd5(SETUP_PATH) : null);
  return {
    available,
    name: 'Сборщик каталогов',
    fileName: meta.fileName || 'SborshikKatalogov-setup.exe',
    version: meta.version != null ? String(meta.version) : null,
    updatedAt: meta.updatedAt || null,
    sizeBytes,
    md5: md5 || null,
  };
}

/** Write meta after placing the setup exe (publish script / deploy). */
export function writeMeta({
  version,
  updatedAt = new Date().toISOString(),
  md5 = null,
  sizeBytes = null,
} = {}) {
  ensureAppDir();
  const payload = {
    version: version != null ? String(version) : null,
    updatedAt,
    fileName: 'SborshikKatalogov-setup.exe',
  };
  if (md5) payload.md5 = String(md5);
  if (sizeBytes != null) payload.sizeBytes = Number(sizeBytes);
  fs.writeFileSync(META_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

export default {
  ensureAppDir,
  getSetupPath,
  setupAvailable,
  isCatalogParserAllowed,
  getReleaseInfo,
  writeMeta,
  computeSetupMd5,
};
