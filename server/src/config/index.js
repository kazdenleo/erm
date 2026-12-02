/**
 * Configuration Module
 * Централизованная конфигурация с валидацией через Zod
 */

import '../load-env.js';
import { z } from 'zod';
import { envFlag } from '../load-env.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// На Windows в пути обратные слэши — нельзя искать только 'server/src/config'.
const projectRoot = /server[/\\]src[/\\]config/.test(__dirname)
  ? join(__dirname, '../../../')
  : process.cwd();

// Схема валидации конфигурации
const configSchema = z.object({
  // Server
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  PORT: z.string().regex(/^\d+$/).transform(Number).default('3001'),
  CLIENT_URL: z.string().url().default('http://localhost:3000'),
  
  // Database
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.string().regex(/^\d+$/).transform(Number).default('5432'),
  DB_NAME: z.string().min(1).default('erp_system'),
  DB_USER: z.string().default('admin'),
  DB_PASSWORD: z.string().default(''),
  /** Макс. соединений пула Node → PostgreSQL.
   *  На VPS без увеличения max_connections Postgres: 20–30; 40+ при тяжёлых SUM по stock_movements
   *  усиливает конкуренцию (пул исчерпан, load avg растёт). RESERVE_DB_CONCURRENCY_MAX — лимит rebalance. */
  DB_POOL_MAX: z.string().regex(/^\d+$/).transform(Number).optional(),
  /** Ожидание свободного соединения из пула, мс */
  DB_CONNECTION_TIMEOUT_MS: z.string().regex(/^\d+$/).transform(Number).optional(),
  USE_POSTGRESQL: z
    .string()
    .optional()
    .transform((val) => {
      if (val == null || String(val).trim() === '') return true;
      const s = String(val).trim().toLowerCase();
      return s === 'true' || s === '1' || s === 'yes';
    }),
  
  // Redis (optional)
  REDIS_HOST: z.string().optional().default('localhost'),
  REDIS_PORT: z.string().regex(/^\d+$/).transform(Number).optional().default('6379'),
  REDIS_PASSWORD: z.string().optional(),
  
  // API Configuration
  API_TIMEOUT: z.string().regex(/^\d+$/).transform(Number).default('30000'),
  /** Макс. запросов с одного IP за окно (массовый пересчёт цен даёт сотни запросов подряд) */
  API_RATE_LIMIT_MAX: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .optional(),
  /** Окно rate limit в минутах */
  API_RATE_LIMIT_WINDOW_MINUTES: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .optional(),
  /** 1/true — отключить общий rate limit */
  API_RATE_LIMIT_DISABLED: z.string().optional(),
  /** 1/true — включить лимит в production (по умолчанию в production лимит выключен) */
  API_RATE_LIMIT_ENABLED: z.string().optional(),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  
  // JWT
  JWT_SECRET: z.string().min(32).optional(),
  JWT_EXPIRES_IN: z.string().default('24h'),

  /** AES-256 ключ для секретов интеграций (64 hex или base64 на 32 байта). Без него — scrypt(JWT_SECRET). В production обязателен. */
  SECRETS_ENCRYPTION_KEY: z.string().optional(),

  // Auth
  DISABLE_AUTH: z.string().optional(),
  /**
   * Публичная регистрация аккаунтов (POST /auth/register-account и /register).
   * Закрытая бета: по умолчанию выключена. Включить: PUBLIC_SIGNUP_ENABLED=1
   */
  PUBLIC_SIGNUP_ENABLED: z.string().optional(),
  /**
   * Автовыдача демо с лендинга (POST /demo/request).
   * По умолчанию включена. Выключить: DEMO_REQUEST_ENABLED=0
   */
  DEMO_REQUEST_ENABLED: z.string().optional(),
  /** Дней демо-доступа (по умолчанию 7). */
  DEMO_TRIAL_DAYS: z.string().optional(),
  /** Cloudflare Turnstile secret (опционально; при PUBLIC_SIGNUP_ENABLED проверяет captcha) */
  TURNSTILE_SECRET_KEY: z.string().optional().default(''),
  /** Cloudflare Turnstile site key для фронта (отдаётся в GET /api/config) */
  TURNSTILE_SITE_KEY: z.string().optional().default(''),
  /** Sentry DSN (опциональный мониторинг ошибок) */
  SENTRY_DSN: z.string().optional().default(''),
  /** Яндекс.Метрика: номер счётчика для лендинга / воронки */
  YANDEX_METRIKA_ID: z.string().optional().default(''),
  /**
   * role=admin без profile_id: отдавать все строки в мультитенантных списках (старое поведение).
   * В production по умолчанию выключено (безопасно). Явно: GLOBAL_ADMIN_UNFILTERED_LISTS=1
   */
  GLOBAL_ADMIN_UNFILTERED_LISTS: z.string().optional(),
  
  // API Keys (marketplaces and suppliers)
  OZON_CLIENT_ID: z.string().optional(),
  OZON_API_KEY: z.string().optional(),
  WB_API_KEY: z.string().optional(),
  YANDEX_API_KEY: z.string().optional(),
  YANDEX_CAMPAIGN_ID: z.string().optional(),
  MIKADO_USER_ID: z.string().optional(),
  MIKADO_PASSWORD: z.string().optional(),
  MOSKVORECHIE_USER_ID: z.string().optional(),
  MOSKVORECHIE_API_KEY: z.string().optional(),

  // Тихая печать: URL локального Print Helper для клиентов (обычно http://127.0.0.1:9100)
  PRINT_HELPER_URL: z.string().optional().default(''),

  // SMTP (регистрация аккаунтов: пароль на почту)
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: z
    .string()
    .optional()
    .transform((v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 587;
    }),
  SMTP_SECURE: z.string().optional().default('false'),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  /** From: "Имя <email@domain.com>" или просто email */
  MAIL_FROM: z.string().optional().default(''),

  /** ЮKassa (онлайн-оплата тарифов) */
  YOOKASSA_SHOP_ID: z.string().optional().default(''),
  YOOKASSA_SECRET_KEY: z.string().optional().default(''),
  YOOKASSA_RETURN_URL: z.string().optional().default(''),
});

// Валидация и парсинг конфигурации
let config;

try {
  const parsed = configSchema.parse(process.env);

  const isProduction = parsed.NODE_ENV === 'production';
  const disableAuthRaw = String(parsed.DISABLE_AUTH || '').toLowerCase();
  const authDisabled = disableAuthRaw === '1' || disableAuthRaw === 'true';

  if (isProduction && authDisabled) {
    console.error('❌ DISABLE_AUTH запрещён при NODE_ENV=production');
    process.exit(1);
  }
  if (isProduction) {
    const jwt = String(parsed.JWT_SECRET || '').trim();
    if (!jwt || jwt === 'change-this-secret-in-production' || jwt.length < 32) {
      console.error('❌ В production обязателен JWT_SECRET (минимум 32 символа, не дефолтный)');
      process.exit(1);
    }
    const secretsKey = String(parsed.SECRETS_ENCRYPTION_KEY || '').trim();
    if (!secretsKey) {
      console.error('❌ В production обязателен SECRETS_ENCRYPTION_KEY (64 hex или base64 на 32 байта)');
      process.exit(1);
    }
  }

  const publicSignupFlag = String(parsed.PUBLIC_SIGNUP_ENABLED ?? '').trim().toLowerCase();
  // Закрытая бета: signup выключен, пока явно не включён PUBLIC_SIGNUP_ENABLED=1
  const publicSignupEnabled =
    publicSignupFlag === '1' || publicSignupFlag === 'true';
  const demoFlag = String(parsed.DEMO_REQUEST_ENABLED ?? '1').trim().toLowerCase();
  const demoRequestEnabled = !(demoFlag === '0' || demoFlag === 'false' || demoFlag === 'off');
  const demoTrialDaysParsed = Number.parseInt(String(parsed.DEMO_TRIAL_DAYS || '').trim(), 10);
  const demoTrialDays =
    Number.isFinite(demoTrialDaysParsed) && demoTrialDaysParsed > 0
      ? Math.min(90, demoTrialDaysParsed)
      : 14;
  
  config = {
    // Server
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    clientUrl: parsed.CLIENT_URL,
    isDevelopment: parsed.NODE_ENV === 'development',
    isProduction: parsed.NODE_ENV === 'production',
    isTest: parsed.NODE_ENV === 'test',
    
    // Database
    database: {
      host: parsed.DB_HOST,
      port: parsed.DB_PORT,
      name: parsed.DB_NAME,
      user: parsed.DB_USER,
      password: parsed.DB_PASSWORD || undefined,
      usePostgreSQL: parsed.USE_POSTGRESQL,
      // Connection string (если пароль пустой, не указываем его в URL)
      connectionString: parsed.DB_PASSWORD 
        ? `postgresql://${parsed.DB_USER}:${parsed.DB_PASSWORD}@${parsed.DB_HOST}:${parsed.DB_PORT}/${parsed.DB_NAME}`
        : `postgresql://${parsed.DB_USER}@${parsed.DB_HOST}:${parsed.DB_PORT}/${parsed.DB_NAME}`,
      // Pool configuration
      pool: {
        min: 2,
        max: parsed.DB_POOL_MAX ?? 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: parsed.DB_CONNECTION_TIMEOUT_MS ?? 30000,
      }
    },
    
    // Redis
    redis: {
      host: parsed.REDIS_HOST,
      port: parsed.REDIS_PORT,
      password: parsed.REDIS_PASSWORD || undefined,
    },
    
    // API
    api: {
      timeout: parsed.API_TIMEOUT,
      rateLimit: {
        disabled: (() => {
          const off = String(parsed.API_RATE_LIMIT_DISABLED || '').toLowerCase();
          if (off === '1' || off === 'true') return true;
          if (off === '0' || off === 'false') return false;
          const on = String(parsed.API_RATE_LIMIT_ENABLED || '').toLowerCase();
          if (parsed.NODE_ENV === 'production') {
            return on !== '1' && on !== 'true';
          }
          // Локальная разработка: лимит выключен, пока явно не включён (SPA легко упирается в 429).
          if (parsed.NODE_ENV === 'development' || parsed.NODE_ENV === 'test') {
            return on !== '1' && on !== 'true';
          }
          return false;
        })(),
        max:
          parsed.API_RATE_LIMIT_MAX ??
          (parsed.NODE_ENV === 'development' ? 50000 : 100000),
        windowMs:
          (parsed.API_RATE_LIMIT_WINDOW_MINUTES ?? 15) * 60 * 1000,
      },
    },
    
    // Logging
    logging: {
      level: parsed.LOG_LEVEL,
    },
    
    // JWT
    jwt: {
      secret: parsed.JWT_SECRET || (isProduction ? '' : 'change-this-secret-in-production'),
      expiresIn: parsed.JWT_EXPIRES_IN,
    },

    // Auth
    auth: {
      disabled: authDisabled,
      publicSignupEnabled,
      demoRequestEnabled,
      demoTrialDays,
      turnstileSecretKey: String(parsed.TURNSTILE_SECRET_KEY || '').trim(),
      turnstileSiteKey: String(parsed.TURNSTILE_SITE_KEY || '').trim(),
      /**
       * Супер-админ без привязки к профилю видит все заказы/склады/…
       * По умолчанию: true только в development; в production — false, пока не задано GLOBAL_ADMIN_UNFILTERED_LISTS=1
       */
      globalAdminUnfilteredLists:
        String(parsed.GLOBAL_ADMIN_UNFILTERED_LISTS ?? '').trim() === ''
          ? false
          : String(parsed.GLOBAL_ADMIN_UNFILTERED_LISTS).toLowerCase() === '1' ||
            String(parsed.GLOBAL_ADMIN_UNFILTERED_LISTS).toLowerCase() === 'true',
    },

    sentryDsn: String(parsed.SENTRY_DSN || '').trim(),
    
    // API Keys
    apiKeys: {
      ozon: {
        clientId: parsed.OZON_CLIENT_ID,
        apiKey: parsed.OZON_API_KEY,
      },
      wildberries: {
        apiKey: parsed.WB_API_KEY,
      },
      yandex: {
        apiKey: parsed.YANDEX_API_KEY,
        campaignId: parsed.YANDEX_CAMPAIGN_ID,
      },
      mikado: {
        userId: parsed.MIKADO_USER_ID,
        password: parsed.MIKADO_PASSWORD,
      },
      moskvorechie: {
        userId: parsed.MOSKVORECHIE_USER_ID,
        apiKey: parsed.MOSKVORECHIE_API_KEY,
      },
    },
    
    // Paths (относительно корня проекта)
    paths: {
      dataDir: join(projectRoot, 'data'),
      logsDir: join(projectRoot, 'logs'),
    },

    // Тихая печать: один билд для всех — клиент запрашивает GET /api/config и использует этот URL
    printHelperUrl: (parsed.PRINT_HELPER_URL || '').trim(),

    mail: {
      enabled:
        !!(String(parsed.SMTP_HOST || '').trim() && String(parsed.MAIL_FROM || '').trim()),
      host: String(parsed.SMTP_HOST || '').trim(),
      port: parsed.SMTP_PORT,
      secure: String(parsed.SMTP_SECURE || '').toLowerCase() === 'true',
      user: String(parsed.SMTP_USER || '').trim(),
      pass: String(parsed.SMTP_PASS || '').trim(),
      from: String(parsed.MAIL_FROM || '').trim(),
    },

    yookassa: {
      shopId: String(parsed.YOOKASSA_SHOP_ID || '').trim(),
      secretKey: String(parsed.YOOKASSA_SECRET_KEY || '').trim(),
      returnUrl: String(parsed.YOOKASSA_RETURN_URL || '').trim(),
    },

    analytics: {
      yandexMetrikaId: String(parsed.YANDEX_METRIKA_ID || '').trim(),
    },

    secretsEncryptionKey: String(parsed.SECRETS_ENCRYPTION_KEY || '').trim(),
  };
} catch (error) {
  if (error instanceof z.ZodError) {
    console.error('❌ Configuration validation failed:');
    error.errors.forEach((err) => {
      console.error(`  - ${err.path.join('.')}: ${err.message}`);
    });
    process.exit(1);
  }
  throw error;
}

export default config;

