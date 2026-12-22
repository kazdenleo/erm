import { clearDevicePushToken, getUserSettings, saveDevice } from '../services/mobilePush.service.js';

class MobilePushController {
  async getSettings(req, res, next) {
    try {
      const settings = await getUserSettings(req.user.id);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ok: true, data: { settings } });
    } catch (error) {
      next(error);
    }
  }

  async saveDevice(req, res, next) {
    try {
      const body = req.body || {};
      const data = await saveDevice({
        userId: req.user.id,
        profileId: req.user.profileId,
        installationId: body.installationId,
        pushToken: body.pushToken,
        platform: body.platform,
        settings: body.settings,
        restore: body.restore === true,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ ok: false, message: error.message });
      }
      next(error);
    }
  }

  async clearDevice(req, res, next) {
    try {
      const body = req.body || {};
      await clearDevicePushToken({
        userId: req.user.id,
        installationId: body.installationId,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ok: true, data: { cleared: true } });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ ok: false, message: error.message });
      }
      next(error);
    }
  }
}

export default new MobilePushController();
