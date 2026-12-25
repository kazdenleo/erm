/**
 * Видимость разделов меню для пользователя.
 * В БД nav_sections: { "products": false } — скрыть; по умолчанию всё видно.
 */

/** Ключи отчётов аналитики (раньше часть из них жила под analytics_sales). */
export const ANALYTICS_REPORT_SECTION_KEYS = [
  'analytics_sales',
  'analytics_assortment',
  'analytics_losses',
  'analytics_unit_economics',
  'analytics_finance',
  'analytics_employees',
];

export const NAV_SECTION_KEYS = [
  'analytics',
  'analytics_sales',
  'analytics_assortment',
  'analytics_losses',
  'analytics_unit_economics',
  'analytics_finance',
  'analytics_employees',
  'card_work',
  'products',
  'orders',
  'customers',
  'assembly',
  'shipments',
  'transport',
  'fbo',
  'questions',
  'reviews',
  'wb_returns',
  'warehouse_stock',
  'warehouse_purchases',
  'warehouse_production',
  'warehouse_receipts',
  'warehouse_transfer',
  'warehouse_return_supplier',
  'warehouse_return_customer',
  'warehouse_inventory',
  'warehouse_writeoff',
  'prices',
  'ads',
  'settings_general',
  'settings_attributes',
  'settings_certificates',
  'settings_labels',
  'settings_app',
  'settings_video_cover',
  'settings_users',
  'settings_roles',
  'organizations',
  'warehouses',
  'suppliers',
  'categories',
  'brands',
  'integrations',
  'tasks',
];

export const NAV_SECTION_LABELS = {
  analytics: 'Главная',
  analytics_sales: 'Продажи',
  analytics_assortment: 'Ассортимент',
  analytics_losses: 'Потери',
  analytics_unit_economics: 'Юнит-экономика',
  analytics_finance: 'Финансы',
  analytics_employees: 'Сотрудники',
  card_work: 'Работа с карточками',
  products: 'Товары',
  orders: 'Заказы',
  customers: 'Клиенты (частные заказы)',
  assembly: 'Сборка',
  shipments: 'Отгрузки',
  transport: 'Перевозки',
  fbo: 'Поставки FBO',
  questions: 'Вопросы',
  reviews: 'Отзывы',
  wb_returns: 'Возвраты (устар.)',
  warehouse_stock: 'Склад — остатки',
  warehouse_purchases: 'Склад — закупка',
  warehouse_production: 'Склад — производство',
  warehouse_receipts: 'Склад — приёмка',
  warehouse_transfer: 'Склад — перемещение',
  warehouse_return_supplier: 'Склад — возврат поставщику',
  warehouse_return_customer: 'Склад — возвраты от клиентов',
  warehouse_inventory: 'Склад — инвентаризация',
  warehouse_writeoff: 'Склад — списание',
  prices: 'Цены',
  ads: 'Продвижение',
  settings_general: 'Настройки — общие',
  settings_attributes: 'Настройки — атрибуты',
  settings_certificates: 'Настройки — сертификаты',
  settings_labels: 'Настройки — этикетки',
  settings_app: 'Настройки — приложение',
  settings_video_cover: 'Настройки — контент',
  settings_users: 'Настройки — пользователи',
  settings_roles: 'Настройки — роли',
  organizations: 'Организации',
  warehouses: 'Склады',
  suppliers: 'Поставщики',
  categories: 'Категории',
  brands: 'Бренды',
  integrations: 'Интеграции',
  tasks: 'Задачи (оставлять и выполнять)',
};

/** Подписи отчётов под переключателем в настройках ролей. */
export const NAV_SECTION_REPORTS = {
  analytics_sales: [
    'Продажи FBS',
    'Продажи FBO',
    'По категориям',
    'ABC',
    'Динамика',
    'РНП',
  ],
  analytics_assortment: ['Оборачиваемость', 'Неликвиды', 'Упущенная выручка'],
  analytics_losses: ['Возвраты', 'Штрафы'],
  analytics_unit_economics: ['Юнит-экономика'],
  analytics_finance: ['ОПиУ', 'Сверка'],
  analytics_employees: ['Сотрудники', 'Зарплата'],
};

export const NAV_SECTION_GROUPS = [
  {
    title: 'Основное',
    keys: [
      'analytics',
      'card_work',
      'products',
      'orders',
      'customers',
      'assembly',
      'shipments',
      'transport',
      'prices',
      'ads',
      'tasks',
    ],
  },
  {
    title: 'Аналитика',
    keys: [...ANALYTICS_REPORT_SECTION_KEYS],
  },
  {
    title: 'Маркетплейс',
    keys: ['fbo', 'questions', 'reviews'],
  },
  {
    title: 'Склад',
    keys: [
      'warehouse_stock',
      'warehouse_purchases',
      'warehouse_production',
      'warehouse_receipts',
      'warehouse_transfer',
      'warehouse_return_supplier',
      'warehouse_return_customer',
      'warehouse_inventory',
      'warehouse_writeoff',
    ],
  },
  {
    title: 'Справочники и настройки',
    keys: [
      'settings_general',
      'settings_attributes',
      'settings_certificates',
      'settings_labels',
      'settings_app',
      'settings_video_cover',
      'settings_users',
      'settings_roles',
      'organizations',
      'warehouses',
      'suppliers',
      'categories',
      'brands',
      'integrations',
    ],
  },
];

/** Пресеты при смене роли (только для подсказки в UI; админ может переопределить). */
export const ROLE_NAV_PRESETS = {
  picker: {
    customers: false,
    analytics: false,
    analytics_sales: false,
    analytics_assortment: false,
    analytics_losses: false,
    analytics_unit_economics: false,
    analytics_finance: false,
    analytics_employees: false,
    card_work: false,
    products: false,
    prices: false,
    ads: false,
    fbo: false,
    questions: false,
    reviews: false,
    wb_returns: false,
    settings_general: false,
    settings_attributes: false,
    settings_certificates: false,
    settings_labels: false,
    settings_app: false,
    settings_video_cover: false,
    settings_users: false,
    settings_roles: false,
    organizations: false,
    warehouses: false,
    suppliers: false,
    categories: false,
    brands: false,
    integrations: false,
    warehouse_purchases: false,
    warehouse_production: false,
    warehouse_return_supplier: false,
    warehouse_return_customer: false,
    warehouse_inventory: false,
    warehouse_writeoff: false,
  },
  warehouse_manager: {
    analytics: false,
    analytics_sales: false,
    analytics_assortment: false,
    analytics_losses: false,
    analytics_unit_economics: false,
    analytics_finance: false,
    analytics_employees: false,
    card_work: false,
    products: false,
    prices: false,
    ads: false,
    fbo: false,
    questions: false,
    reviews: false,
    wb_returns: false,
    // Заказы/сборка/отгрузки — рабочие разделы склада; скрывать только явно в настройках роли
    settings_users: false,
    settings_roles: false,
    integrations: false,
  },
  editor: {
    warehouse_stock: false,
    warehouse_purchases: false,
    warehouse_production: false,
    warehouse_receipts: false,
    warehouse_transfer: false,
    warehouse_return_supplier: false,
    warehouse_return_customer: false,
    warehouse_inventory: false,
    warehouse_writeoff: false,
    settings_users: false,
    settings_roles: false,
    tasks: false,
    analytics_finance: false,
    analytics_employees: false,
  },
  admin: {},
};

export const CONFIGURABLE_ACCOUNT_ROLES = ['picker', 'warehouse_manager', 'editor'];

export const ACCOUNT_ROLE_LABELS = {
  admin: 'Администратор',
  picker: 'Сборщик',
  warehouse_manager: 'Руководитель склада',
  editor: 'Редактор',
};

const ROLE_META_KEYS = new Set(['roleflags', 'customroles']);

export function isSystemAccountRole(key) {
  const s = String(key || '')
    .trim()
    .toLowerCase();
  return s === 'admin' || CONFIGURABLE_ACCOUNT_ROLES.includes(s);
}

export function isValidCustomRoleKey(key) {
  const s = String(key || '')
    .trim()
    .toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,47}$/.test(s)) return false;
  if (isSystemAccountRole(s) || ROLE_META_KEYS.has(s)) return false;
  return true;
}

export function parseCustomRoles(raw) {
  const src = parseNavSections(raw);
  const list = Array.isArray(src.customRoles) ? src.customRoles : [];
  const out = [];
  const seen = new Set();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const key = String(row.key || '')
      .trim()
      .toLowerCase();
    const label = String(row.label || '').trim().slice(0, 80);
    let base = String(row.base || 'editor')
      .trim()
      .toLowerCase();
    if (!CONFIGURABLE_ACCOUNT_ROLES.includes(base)) base = 'editor';
    if (!isValidCustomRoleKey(key) || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label, base });
  }
  return out;
}

export function accountRoleLabel(roleKey, roleNavSections = null) {
  const s = String(roleKey || '')
    .trim()
    .toLowerCase();
  if (!s) return 'Редактор';
  if (ACCOUNT_ROLE_LABELS[s]) return ACCOUNT_ROLE_LABELS[s];
  const custom = parseCustomRoles(roleNavSections).find((r) => r.key === s);
  return custom?.label || s;
}

export function listAssignableAccountRoles(roleNavSections = null) {
  const custom = parseCustomRoles(roleNavSections);
  return [
    { key: 'admin', label: ACCOUNT_ROLE_LABELS.admin, system: true, base: 'admin' },
    ...CONFIGURABLE_ACCOUNT_ROLES.map((key) => ({
      key,
      label: ACCOUNT_ROLE_LABELS[key],
      system: true,
      base: key,
    })),
    ...custom.map((r) => ({ key: r.key, label: r.label, system: false, base: r.base })),
  ];
}

export function getAccountRoleBase(roleKey, roleNavSections = null) {
  const s = String(roleKey || '')
    .trim()
    .toLowerCase();
  if (!s || s === 'admin') return s || 'editor';
  if (CONFIGURABLE_ACCOUNT_ROLES.includes(s)) return s;
  const custom = parseCustomRoles(roleNavSections).find((r) => r.key === s);
  return custom?.base || 'editor';
}

export function normalizeAccountRoleKey(v, roleNavSections = null) {
  const s = v == null ? '' : String(v).trim().toLowerCase();
  if (!s) return null;
  if (s === 'admin' || CONFIGURABLE_ACCOUNT_ROLES.includes(s)) return s;
  if (roleNavSections != null) {
    if (parseCustomRoles(roleNavSections).some((r) => r.key === s)) return s;
    return null;
  }
  return isValidCustomRoleKey(s) ? s : null;
}

export function parseRoleNavSections(raw) {
  const src = parseNavSections(raw);
  const out = {};
  const customKeys = parseCustomRoles(src).map((r) => r.key);
  for (const role of [...CONFIGURABLE_ACCOUNT_ROLES, 'admin', ...customKeys]) {
    if (src[role] != null && typeof src[role] === 'object' && !Array.isArray(src[role])) {
      out[role] = normalizeNavSections(src[role]);
    }
  }
  return out;
}

/** Поведенческие флаги ролей (рядом с nav в role_nav_sections.roleFlags). */
export function parseRoleFlags(raw) {
  const src = parseNavSections(raw);
  const flagsRaw =
    src.roleFlags != null && typeof src.roleFlags === 'object' && !Array.isArray(src.roleFlags)
      ? src.roleFlags
      : {};
  const out = {};
  const keys = [...CONFIGURABLE_ACCOUNT_ROLES, ...parseCustomRoles(src).map((r) => r.key)];
  for (const role of keys) {
    const row = flagsRaw[role];
    out[role] = {
      dailyLogout: !!(row && typeof row === 'object' && row.dailyLogout === true),
    };
  }
  return out;
}

export function setRoleFlag(rawRoleNavSections, role, flagKey, value) {
  const src = parseNavSections(rawRoleNavSections);
  const navOnly = parseRoleNavSections(src);
  const flags = parseRoleFlags(src);
  const custom = parseCustomRoles(src);
  const r = normalizeAccountRoleKey(role, src);
  if (!r || r === 'admin') return { ...navOnly, customRoles: custom, roleFlags: flags };
  flags[r] = { ...flags[r], [flagKey]: value === true };
  return { ...navOnly, customRoles: custom, roleFlags: flags };
}

/** Нужен ли ежедневный принудительный выход для пользователя. */
export function resolveDailyLogoutForUser(user, profile) {
  if (!user) return false;
  if (user.role === 'admin') return false;
  if (user.is_profile_admin === true || user.isProfileAdmin === true) return false;
  const roleNav = profile?.role_nav_sections ?? profile?.roleNavSections ?? {};
  const ar = normalizeAccountRoleKey(user.account_role ?? user.accountRole, roleNav);
  if (!ar || ar === 'admin') return false;
  const flags = parseRoleFlags(roleNav);
  return flags[ar]?.dailyLogout === true;
}

/** Эффективные скрытые разделы для роли: сохранённые в профиле или пресет по умолчанию. */
export function resolveNavSectionsForAccountRole(roleNavSections, accountRole) {
  const role = normalizeAccountRoleKey(accountRole, roleNavSections) || 'editor';
  if (role === 'admin') return {};
  const all = parseRoleNavSections(roleNavSections);
  const base = getAccountRoleBase(role, roleNavSections);
  let sections = Object.prototype.hasOwnProperty.call(all, role)
    ? all[role]
    : ROLE_NAV_PRESETS[base] || ROLE_NAV_PRESETS.editor || {};
  // card_work раньше был подпунктом аналитики (analytics_sales)
  if (
    !Object.prototype.hasOwnProperty.call(sections, 'card_work') &&
    sections.analytics_sales === false
  ) {
    sections = { ...sections, card_work: false };
  }
  // Новые группы аналитики раньше входили в analytics_sales
  if (sections.analytics_sales === false) {
    const legacy = {};
    for (const key of ['analytics_assortment', 'analytics_losses']) {
      if (!Object.prototype.hasOwnProperty.call(sections, key)) legacy[key] = false;
    }
    if (Object.keys(legacy).length) sections = { ...sections, ...legacy };
  }
  return sections;
}

export function roleNavSectionsToFormState(roleNavSections, accountRole) {
  return navSectionsToFormState(resolveNavSectionsForAccountRole(roleNavSections, accountRole));
}

export function resolveNavSectionsForUser(user, profile) {
  if (!user) return {};
  if (user.role === 'admin') return {};
  if (user.is_profile_admin === true || user.isProfileAdmin === true) return {};
  const roleNav = profile?.role_nav_sections ?? profile?.roleNavSections ?? {};
  const ar = normalizeAccountRoleKey(user.account_role ?? user.accountRole, roleNav);
  if (ar === 'admin') return {};
  return resolveNavSectionsForAccountRole(roleNav, ar || 'editor');
}

export function buildRoleNavPayload(src, navByRole, flags, customRoles) {
  return {
    ...navByRole,
    customRoles: customRoles || parseCustomRoles(src),
    roleFlags: flags || parseRoleFlags(src),
  };
}

export function slugifyCustomRoleKey(label, existingKeys = []) {
  const map = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
    к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
    х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  };
  let base = String(label || '')
    .trim()
    .toLowerCase()
    .split('')
    .map((ch) => map[ch] ?? ch)
    .join('')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  if (!base || !/^[a-z]/.test(base)) base = `role_${base || 'custom'}`.replace(/_+/g, '_');
  base = base.slice(0, 40);
  let key = base;
  let i = 2;
  const taken = new Set(
    [...CONFIGURABLE_ACCOUNT_ROLES, 'admin', ...existingKeys].map((k) => String(k).toLowerCase())
  );
  while (taken.has(key) || !isValidCustomRoleKey(key)) {
    key = `${base}_${i}`.slice(0, 48);
    i += 1;
    if (i > 99) {
      key = `role_${Date.now().toString(36)}`;
      break;
    }
  }
  return key;
}

export function parseNavSections(raw) {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

export function isNavSectionEnabled(navSections, key) {
  if (!key) return true;
  const map = parseNavSections(navSections);
  return map[key] !== false;
}

/** Нормализует вход: только известные ключи, значения boolean. */
export function normalizeNavSections(input) {
  const src = parseNavSections(input);
  const out = {};
  for (const key of NAV_SECTION_KEYS) {
    if (src[key] === false) out[key] = false;
    else if (src[key] === true) out[key] = true;
  }
  return out;
}

export function defaultNavSectionsAllEnabled() {
  const out = {};
  for (const key of NAV_SECTION_KEYS) out[key] = true;
  return out;
}

export function navSectionsToFormState(raw) {
  const map = parseNavSections(raw);
  const out = defaultNavSectionsAllEnabled();
  for (const key of NAV_SECTION_KEYS) {
    if (map[key] === false) out[key] = false;
  }
  return out;
}

export function formStateToNavSections(formState) {
  const out = {};
  for (const key of NAV_SECTION_KEYS) {
    if (formState?.[key] === false) out[key] = false;
  }
  // card_work явно true: иначе при analytics_sales: false legacy-ветка
  // в resolveNavSectionsForAccountRole снова скроет раздел (ключ отсутствовал).
  if (formState?.card_work === true) {
    out.card_work = true;
  }
  return out;
}

/** Для /auth/me → features.nav_* */
export function buildUserNavFeatures(navSections) {
  const map = parseNavSections(navSections);
  const features = {};
  for (const key of NAV_SECTION_KEYS) {
    features[`nav_${key}`] = map[key] !== false;
  }
  return features;
}

export function navSectionKeyForPath(pathname, search = '') {
  const path = String(pathname || '');
  const sp = new URLSearchParams(search || '');
  if (path === '/' || path === '') return 'analytics';
  if (path.startsWith('/card-work') || path.startsWith('/analytics/card-work')) return 'card_work';
  // Гипотезы — часть «Работы с карточками», не общей аналитики продаж.
  if (path.startsWith('/analytics/hypotheses')) return 'card_work';
  if (path.startsWith('/analytics/unit-economics')) return 'analytics_unit_economics';
  if (
    path.startsWith('/analytics/mp-stocks') ||
    path.startsWith('/analytics/turnover') ||
    path.startsWith('/analytics/dead-stock') ||
    path.startsWith('/analytics/lost-revenue')
  ) {
    return 'analytics_assortment';
  }
  if (path.startsWith('/analytics/returns') || path.startsWith('/analytics/penalties')) {
    return 'analytics_losses';
  }
  if (path.startsWith('/analytics/pnl') || path.startsWith('/analytics/reconciliation')) {
    return 'analytics_finance';
  }
  if (path.startsWith('/analytics/employees')) return 'analytics_employees';
  if (path.startsWith('/analytics')) return 'analytics_sales';
  if (path.startsWith('/products')) return 'products';
  if (path.startsWith('/orders')) return 'orders';
  if (path.startsWith('/customers')) return 'customers';
  if (path.startsWith('/shipments')) return 'shipments';
  if (path.startsWith('/transport')) return 'transport';
  if (path.startsWith('/stock-levels/fbo-supplies') || path.startsWith('/fbo-supplies')) return 'fbo';
  if (path.startsWith('/questions')) return 'questions';
  if (path.startsWith('/reviews')) return 'reviews';
  if (path.startsWith('/returns') || path.startsWith('/wb-returns')) return 'warehouse_return_customer';
  if (path.startsWith('/prices')) return 'prices';
  if (path.startsWith('/ads')) return 'ads';
  if (path.startsWith('/production')) return 'warehouse_production';
  if (path.startsWith('/stock-levels/purchases')) return 'warehouse_purchases';
  if (path.startsWith('/stock-levels/edo')) return 'warehouse_purchases';
  if (path.startsWith('/stock-levels/marking')) return 'warehouse_stock';
  if (path.startsWith('/stock-levels/address-storage')) return 'warehouse_stock';
  if (path.startsWith('/stock-levels/warehouse')) {
    const op = sp.get('op') || 'table';
    const opMap = {
      table: 'warehouse_stock',
      receipts_list: 'warehouse_receipts',
      transfer: 'warehouse_transfer',
      return_supplier: 'warehouse_return_supplier',
      return_customer: 'warehouse_return_customer',
      inventory: 'warehouse_inventory',
      writeoff: 'warehouse_writeoff',
    };
    return opMap[op] || 'warehouse_stock';
  }
  if (path.startsWith('/settings/users')) return 'settings_users';
  if (path.startsWith('/settings/roles')) return 'settings_users';
  if (path.startsWith('/settings/attributes')) return 'settings_attributes';
  if (path.startsWith('/settings/certificates')) return 'settings_certificates';
  if (path.startsWith('/settings/labels')) return 'settings_labels';
  if (path.startsWith('/settings/app')) return 'settings_app';
  if (path.startsWith('/settings/video-cover') || path.startsWith('/products/video-cover')) {
    return 'settings_video_cover';
  }
  if (
    path.startsWith('/settings/content') ||
    path.startsWith('/settings/rich-content') ||
    path.startsWith('/products/rich-content')
  ) {
    return 'settings_video_cover';
  }
  if (path.startsWith('/settings')) return 'settings_general';
  if (path.startsWith('/organizations')) return 'organizations';
  if (path.startsWith('/warehouses')) return 'warehouses';
  if (path.startsWith('/suppliers')) return 'suppliers';
  if (path.startsWith('/categories')) return 'categories';
  if (path.startsWith('/brands')) return 'brands';
  if (path.startsWith('/integrations')) return 'integrations';
  if (path.startsWith('/assembly')) return 'assembly';
  if (path.startsWith('/tasks')) return 'tasks';
  return null;
}
