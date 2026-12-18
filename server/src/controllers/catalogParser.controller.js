/**
 * Auth-gated catalog scraper installer download (Автолюбитель only).
 */

import fs from 'fs';
import {
  computeSetupMd5,
  getReleaseInfo,
  getSetupPath,
  isCatalogParserAllowed,
  setupAvailable,
} from '../services/catalogParser.service.js';

class CatalogParserController {
  async getInfo(req, res, next) {
    try {
      const allowed = await isCatalogParserAllowed(req.user);
      if (!allowed) {
        return res.status(200).json({
          ok: true,
          data: { allowed: false, available: false },
        });
      }
      return res.status(200).json({
        ok: true,
        data: { allowed: true, ...getReleaseInfo() },
      });
    } catch (error) {
      next(error);
    }
  }

  async download(req, res, next) {
    try {
      const allowed = await isCatalogParserAllowed(req.user);
      if (!allowed) {
        return res.status(403).json({
          ok: false,
          message: 'Установщик доступен только аккаунту «Автолюбитель»',
        });
      }
      if (!setupAvailable()) {
        return res.status(404).json({ ok: false, message: 'Установщик ещё не загружен на сервер' });
      }
      const info = getReleaseInfo();
      const filePath = getSetupPath();
      const fileName = info.fileName || 'SborshikKatalogov-setup.exe';
      const size = fs.statSync(filePath).size;
      const md5 = info.md5 || computeSetupMd5(filePath) || '';
      // Не принимать Range — иначе клиент может сохранить урезанный кусок как «полный» exe.
      res.setHeader('Accept-Ranges', 'none');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Content-Length', String(size));
      res.setHeader('X-File-Size', String(size));
      if (md5) {
        res.setHeader('X-File-MD5', md5);
        res.setHeader('Content-MD5', Buffer.from(md5, 'hex').toString('base64'));
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // createReadStream надёжнее sendFile+Range для больших бинарников через nginx proxy
      const stream = fs.createReadStream(filePath);
      stream.on('error', (err) => {
        if (!res.headersSent) next(err);
        else res.destroy(err);
      });
      return stream.pipe(res);
    } catch (error) {
      next(error);
    }
  }
}

export default new CatalogParserController();
