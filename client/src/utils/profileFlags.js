import { parseClientNotificationSettings } from './notificationSettings.js';

/** Булевы флаги профиля из API (PostgreSQL / JSON могут отдавать разные типы). */
export function isProfileBoolFlag(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

export function accountSettingsFromProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  return {
    name: profile.name ?? '',
    contact_email: profile.contact_email ?? '',
    contact_phone: profile.contact_phone ?? '',
    allow_private_orders: isProfileBoolFlag(profile.allow_private_orders),
    manual_orders_warehouse_id:
      profile.manual_orders_warehouse_id != null && profile.manual_orders_warehouse_id !== ''
        ? String(profile.manual_orders_warehouse_id)
        : profile.manualOrdersWarehouseId != null && profile.manualOrdersWarehouseId !== ''
          ? String(profile.manualOrdersWarehouseId)
          : '',
    fbs_enabled:
      profile.fbs_enabled === undefined && profile.fbsEnabled === undefined
        ? true
        : isProfileBoolFlag(profile.fbs_enabled ?? profile.fbsEnabled),
    fbo_enabled: isProfileBoolFlag(profile.fbo_enabled ?? profile.fboEnabled),
    dbs_enabled: isProfileBoolFlag(profile.dbs_enabled ?? profile.dbsEnabled),
    edbs_enabled: isProfileBoolFlag(profile.edbs_enabled ?? profile.edbsEnabled),
    cnc_enabled: isProfileBoolFlag(profile.cnc_enabled ?? profile.cncEnabled),
    rfbs_enabled: isProfileBoolFlag(profile.rfbs_enabled ?? profile.rfbsEnabled),
    booking_enabled: isProfileBoolFlag(profile.booking_enabled ?? profile.bookingEnabled),
    jit_fbs_enabled: isProfileBoolFlag(profile.jit_fbs_enabled ?? profile.jitFbsEnabled),
    fbo_deduction_warehouse_id:
      profile.fbo_deduction_warehouse_id != null && profile.fbo_deduction_warehouse_id !== ''
        ? String(profile.fbo_deduction_warehouse_id)
        : profile.fboDeductionWarehouseId != null && profile.fboDeductionWarehouseId !== ''
          ? String(profile.fboDeductionWarehouseId)
          : '',
    require_reserved_stock_for_assembly: isProfileBoolFlag(profile.require_reserved_stock_for_assembly),
    auto_send_to_assembly_on_reserve: isProfileBoolFlag(profile.auto_send_to_assembly_on_reserve),
    allow_manual_warehouse_stock_edit: isProfileBoolFlag(profile.allow_manual_warehouse_stock_edit),
    allow_stock_history_reset: isProfileBoolFlag(profile.allow_stock_history_reset),
    procurement_status_enabled: profile.procurement_status_enabled !== false,
    kits_enabled: profile.kits_enabled !== false,
    production_enabled: profile.production_enabled !== false,
    allow_product_supplier_binding: isProfileBoolFlag(
      profile.allow_product_supplier_binding ?? profile.allowProductSupplierBinding
    ),
    display_length_unit:
      String(profile.display_length_unit ?? profile.displayLengthUnit ?? 'mm')
        .trim()
        .toLowerCase() === 'cm'
        ? 'cm'
        : 'mm',
    display_weight_unit:
      String(profile.display_weight_unit ?? profile.displayWeightUnit ?? 'g')
        .trim()
        .toLowerCase() === 'kg'
        ? 'kg'
        : 'g',
    packing_display_attribute_id:
      profile.packing_display_attribute_id != null && profile.packing_display_attribute_id !== ''
        ? String(profile.packing_display_attribute_id)
        : profile.packingDisplayAttributeId != null && profile.packingDisplayAttributeId !== ''
          ? String(profile.packingDisplayAttributeId)
          : '',
    purchase_receipt_mode:
      String(profile.purchase_receipt_mode ?? profile.purchaseReceiptMode ?? 'scanner')
        .trim()
        .toLowerCase() === 'manual'
        ? 'manual'
        : 'scanner',
    timezone: String(profile.timezone ?? profile.timeZone ?? 'Europe/Moscow').trim() || 'Europe/Moscow',
    card_quality_settings: parseClientCardQualitySettings(
      profile.card_quality_settings ?? profile.cardQualitySettings
    ),
    notification_settings: parseClientNotificationSettings(
      profile.notification_settings ?? profile.notificationSettings
    ),
    employee_metrics_settings: parseClientEmployeeMetricsSettings(
      profile.employee_metrics_settings ?? profile.employeeMetricsSettings
    ),
  };
}

export const EMPLOYEE_IDLE_DEFAULTS_SEC = { fbs: 180, fboCollect: 60, packing: 180, receipts: 180 };

export const FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK = 'receipt_collect_pack';
export const FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK = 'collect_pack';

export function parseClientFboSupplyProgressMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK || v === 'assembly_pack') {
    return FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK;
  }
  return FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK;
}

export function parseClientEmployeeMetricsSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const idle = src.idleSec && typeof src.idleSec === 'object' ? src.idleSec : {};
  return {
    idleSec: Object.fromEntries(
      Object.entries(EMPLOYEE_IDLE_DEFAULTS_SEC).map(([k, def]) => {
        const n = Number(idle[k]);
        return [k, Number.isFinite(n) && n > 0 ? n : def];
      })
    ),
    fboSupplyProgressMode: parseClientFboSupplyProgressMode(
      src.fboSupplyProgressMode ?? src.fbo_supply_progress_mode
    ),
  };
}

function parseClientCardQualitySettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const th = src.thresholds && typeof src.thresholds === 'object' ? src.thresholds : {};
  const clamp = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 70;
    return Math.min(100, Math.max(0, Math.round(n)));
  };
  return {
    showInCardWork: isProfileBoolFlag(src.showInCardWork ?? src.show_in_card_work),
    thresholds: {
      ozon: clamp(th.ozon),
      wb: clamp(th.wb),
      ym: clamp(th.ym),
    },
  };
}

/** Частные (ручные) заказы включены в настройках аккаунта. */
export function isProfilePrivateOrdersEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.allow_private_orders ?? profile.allowPrivateOrders);
}

/** Интеграция с поставщиками включена (по умолчанию да; выключает администратор системы). */
export function isProfileSupplierSyncEnabled(profile) {
  if (profile == null) return true;
  return profile.supplier_sync_enabled !== false && profile.supplierSyncEnabled !== false;
}

/** Кандидаты «с FBS на склад FBO»: только аккаунт «Автолюбитель» и только если суперадмин включил флаг. */
export function isProfileFbsToFboEnabled(profile) {
  if (profile == null) return false;
  const name = String(profile.name || '').trim().toLowerCase();
  if (name !== 'автолюбитель') return false;
  return profile.fbs_to_fbo_enabled === true || profile.fbsToFboEnabled === true;
}

export function isProfileProcurementStatusEnabled(profile) {
  if (profile == null) return true;
  return profile.procurement_status_enabled !== false;
}

/** Комплекты включены (по умолчанию да). */
export function isProfileKitsEnabled(profile) {
  if (profile == null) return true;
  return profile.kits_enabled !== false;
}

/** Раздел «Производство» включён (по умолчанию да). */
export function isProfileProductionEnabled(profile) {
  if (profile == null) return true;
  return profile.production_enabled !== false;
}

/** FBS включён в настройках аккаунта (по умолчанию да). */
export function isProfileFbsEnabled(profile) {
  if (profile == null) return true;
  if (profile.fbs_enabled === undefined && profile.fbsEnabled === undefined) return true;
  return isProfileBoolFlag(profile.fbs_enabled ?? profile.fbsEnabled);
}

/** Поставки / мин. цены FBO включены в настройках аккаунта. */
export function isProfileFboEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.fbo_enabled ?? profile.fboEnabled);
}

export function isProfileDbsEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.dbs_enabled ?? profile.dbsEnabled);
}

export function isProfileEdbsEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.edbs_enabled ?? profile.edbsEnabled);
}

export function isProfileCncEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.cnc_enabled ?? profile.cncEnabled);
}

export function isProfileRfbsEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.rfbs_enabled ?? profile.rfbsEnabled);
}

export function isProfileBookingEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.booking_enabled ?? profile.bookingEnabled);
}

export function isProfileJitFbsEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(profile.jit_fbs_enabled ?? profile.jitFbsEnabled);
}

/** Флаги схем продаж для комиссий / UI. */
export function getProfileSalesSchemeFlags(profile) {
  return {
    fbs: isProfileFbsEnabled(profile),
    fbo: isProfileFboEnabled(profile),
    dbs: isProfileDbsEnabled(profile),
    edbs: isProfileEdbsEnabled(profile),
    cnc: isProfileCncEnabled(profile),
    rfbs: isProfileRfbsEnabled(profile),
    booking: isProfileBookingEnabled(profile),
    jitFbs: isProfileJitFbsEnabled(profile),
  };
}

/** Привязка товаров к поставщику включена (по умолчанию нет). */
export function isProfileProductSupplierBindingEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(
    profile.allow_product_supplier_binding ?? profile.allowProductSupplierBinding
  );
}

/** Модуль обогащения карточек (системный админ включает на аккаунте). */
export function isProfileProductEnrichmentEnabled(profile) {
  if (profile == null) return false;
  return isProfileBoolFlag(
    profile.product_enrichment_enabled ?? profile.productEnrichmentEnabled
  );
}

/** Единица длины в UI: mm (по умолчанию) или cm. */
export function getProfileDisplayLengthUnit(profile) {
  const v = String(profile?.display_length_unit ?? profile?.displayLengthUnit ?? 'mm')
    .trim()
    .toLowerCase();
  return v === 'cm' ? 'cm' : 'mm';
}

/** Единица веса в UI: g (по умолчанию) или kg. */
export function getProfileDisplayWeightUnit(profile) {
  const v = String(profile?.display_weight_unit ?? profile?.displayWeightUnit ?? 'g')
    .trim()
    .toLowerCase();
  return v === 'kg' ? 'kg' : 'g';
}
