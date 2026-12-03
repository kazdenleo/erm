import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function ensureDirSync(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function safeExt(originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  // allow common image extensions only
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return ext;
  return '';
}

function certificateFileExt(originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf'].includes(ext)) return ext;
  return '';
}

export function createProductImageUpload() {
  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      const productId = String(req.params.id || '').trim();
      const uploadsRoot = path.resolve(__dirname, '../../uploads/products');
      const dir = path.join(uploadsRoot, productId);
      ensureDirSync(dir);
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const ext = safeExt(file?.originalname || '');
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      cb(null, `${id}${ext}`);
    }
  });

  const upload = multer({
    storage,
    limits: { fileSize: 10 * 1024 * 1024, files: 10 },
    fileFilter: (_req, file, cb) => {
      const mime = String(file?.mimetype || '').toLowerCase();
      const ext = safeExt(file?.originalname || '');
      const ok = mime.startsWith('image/') && !!ext;
      cb(ok ? null : new Error('Разрешены только изображения (jpg/png/webp/gif).'), ok);
    }
  });

  return upload;
}

/** Загрузка .xlsx для импорта товаров (в память) */
export function createProductExcelImportUpload() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const n = String(file?.originalname || '').toLowerCase();
      const mime = String(file?.mimetype || '').toLowerCase();
      const ok =
        n.endsWith('.xlsx') ||
        mime.includes('spreadsheetml') ||
        mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      cb(ok ? null : new Error('Нужен файл Excel .xlsx'), ok);
    }
  });
}

/** ZIP пачки парсера (Excel + папки фото) для раздела Обогащение */
export function createCatalogBundleZipUpload() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 512 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const n = String(file?.originalname || '').toLowerCase();
      const mime = String(file?.mimetype || '').toLowerCase();
      const ok =
        n.endsWith('.zip') ||
        mime === 'application/zip' ||
        mime === 'application/x-zip-compressed' ||
        mime === 'application/octet-stream';
      cb(ok ? null : new Error('Нужен ZIP-архив (.zip)'), ok);
    },
  });
}

/** Файлы выбранной папки парсера (xlsx + фото) — на диск, без ZIP в браузере */
export function createCatalogBundleFolderUpload() {
  const stagingRoot = path.resolve(__dirname, '../../uploads/tmp/catalog-import-incoming');
  ensureDirSync(stagingRoot);
  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      if (!req._catalogIncomingDir) {
        const id = crypto.randomUUID
          ? crypto.randomUUID()
          : crypto.randomBytes(8).toString('hex');
        req._catalogIncomingDir = path.join(stagingRoot, id);
        ensureDirSync(req._catalogIncomingDir);
      }
      cb(null, req._catalogIncomingDir);
    },
    filename: (req, _file, cb) => {
      const idx = Number(req._catalogFileCount || 0);
      req._catalogFileCount = idx + 1;
      cb(null, String(idx));
    },
  });
  return multer({
    storage,
    // paths[] идут отдельными полями — без fields лимит busboy рвёт большой multipart
    limits: { fileSize: 40 * 1024 * 1024, files: 20000, fields: 50000, parts: 50000 },
  });
}

/**
 * Чанк папки парсера: uploadId уже создан (init), файлы пишем в его staging-директорию.
 * uploadId в URL — иначе multer ещё не видит body.uploadId при destination.
 */
export function createCatalogBundleFolderChunkUpload() {
  const stagingRoot = path.resolve(__dirname, '../../uploads/tmp/catalog-import-incoming');
  ensureDirSync(stagingRoot);
  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      const uploadId = String(req.params?.uploadId || '')
        .trim()
        .replace(/[^a-f0-9-]/gi, '');
      if (!uploadId || uploadId.length < 8) {
        return cb(new Error('Некорректный uploadId'));
      }
      const dir = path.join(stagingRoot, uploadId);
      if (!fs.existsSync(dir)) {
        return cb(new Error('Сессия загрузки папки не найдена. Начните заново.'));
      }
      req._catalogIncomingDir = dir;
      cb(null, dir);
    },
    filename: (_req, _file, cb) => {
      const id = crypto.randomUUID
        ? crypto.randomUUID()
        : crypto.randomBytes(12).toString('hex');
      cb(null, id);
    },
  });
  return multer({
    storage,
    limits: { fileSize: 40 * 1024 * 1024, files: 300, fields: 1000, parts: 1500 },
  });
}

export function createCategoryImageUpload() {
  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      const categoryId = String(req.params.id || '').trim();
      const uploadsRoot = path.resolve(__dirname, '../../uploads/categories');
      const dir = path.join(uploadsRoot, categoryId);
      ensureDirSync(dir);
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = safeExt(file?.originalname || '');
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      cb(null, `${id}${ext}`);
    },
  });

  return multer({
    storage,
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const mime = String(file?.mimetype || '').toLowerCase();
      const ext = safeExt(file?.originalname || '');
      const ok = mime.startsWith('image/') && !!ext;
      cb(ok ? null : new Error('Разрешены только изображения (jpg/png/webp/gif).'), ok);
    },
  });
}

export function createCertificatePhotoUpload() {
  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      const certificateId = String(req.params.id || '').trim();
      const uploadsRoot = path.resolve(__dirname, '../../uploads/certificates');
      const dir = path.join(uploadsRoot, certificateId);
      ensureDirSync(dir);
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = certificateFileExt(file?.originalname || '');
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      cb(null, `${id}${ext}`);
    }
  });

  return multer({
    storage,
    limits: { fileSize: 20 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const mime = String(file?.mimetype || '').toLowerCase();
      const ext = certificateFileExt(file?.originalname || '');
      const isImage = mime.startsWith('image/') && !!ext && ext !== '.pdf';
      const isPdf = (mime === 'application/pdf' || ext === '.pdf') && ext === '.pdf';
      const ok = isImage || isPdf;
      cb(ok ? null : new Error('Разрешены изображения (jpg/png/webp/gif) или PDF.'), ok);
    }
  });
}

function inquiryMediaExt(originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.webm', '.mov'].includes(ext)) return ext;
  return '';
}

/** Временная папка для файлов обращения; после INSERT строки файлы переносятся в uploads/inquiries/{id}/ */
export function createInquiryFilesUpload() {
  const uploadsRoot = path.resolve(__dirname, '../../uploads/inquiries');
  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      if (!req.inquiryPendingDir) {
        req.inquiryPendingDir = crypto.randomUUID();
      }
      const dir = path.join(uploadsRoot, '_pending', req.inquiryPendingDir);
      ensureDirSync(dir);
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = inquiryMediaExt(file?.originalname || '');
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      cb(null, `${id}${ext}`);
    }
  });

  return multer({
    storage,
    limits: { fileSize: 80 * 1024 * 1024, files: 20 },
    fileFilter: (_req, file, cb) => {
      const mime = String(file?.mimetype || '').toLowerCase();
      const ext = inquiryMediaExt(file?.originalname || '');
      const ok =
        !!ext &&
        (mime.startsWith('image/') ||
          mime === 'video/mp4' ||
          mime === 'video/webm' ||
          mime === 'video/quicktime');
      cb(ok ? null : new Error('Разрешены фото и видео: jpg, png, webp, gif, mp4, webm, mov.'), ok);
    }
  });
}

/** Фото профиля пользователя: jpg/png/webp/gif, до 5 МБ. */
export function createUserAvatarUpload() {
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.resolve(__dirname, '../../uploads/avatars');
      ensureDirSync(dir);
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const ext = safeExt(file?.originalname || '') || '.jpg';
      const uid = req.user?.id != null ? String(req.user.id) : 'user';
      cb(null, `${uid}-${Date.now()}${ext}`);
    },
  });
  return multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const mime = String(file?.mimetype || '').toLowerCase();
      const ext = safeExt(file?.originalname || '');
      const ok = mime.startsWith('image/') && !!ext;
      cb(ok ? null : new Error('Разрешены только изображения: jpg, png, webp, gif.'), ok);
    },
  });
}

export function createRichContentBackgroundUpload() {
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.resolve(__dirname, '../../uploads/rich-content');
      ensureDirSync(dir);
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = safeExt(file?.originalname || '');
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      cb(null, `${id}${ext}`);
    },
  });

  return multer({
    storage,
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const mime = String(file?.mimetype || '').toLowerCase();
      const ext = safeExt(file?.originalname || '');
      const ok = mime.startsWith('image/') && !!ext;
      cb(ok ? null : new Error('Разрешены только изображения (jpg/png/webp/gif).'), ok);
    },
  });
}

