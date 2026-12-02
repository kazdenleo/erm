# Telegram Bot API proxy (Cloudflare Worker)

Нужен, потому что с VPS в Москве `api.telegram.org` недоступен.

## Быстрый деплой в браузере (2 минуты)

1. Зарегистрируйтесь на https://dash.cloudflare.com (бесплатно).
2. **Workers & Pages** → **Create** → **Create Worker**.
3. Имя, например: `mysell-telegram-api-proxy` → Deploy.
4. **Edit code** → замените содержимое на файл `worker.js` из этой папки → **Deploy**.
5. Скопируйте URL вида `https://mysell-telegram-api-proxy.<ваш-subdomain>.workers.dev`
6. На сервере в `/opt/erm/server/.env`:

```
TELEGRAM_API_BASE=https://mysell-telegram-api-proxy.<ваш-subdomain>.workers.dev
```

7. `pm2 restart erm-api --update-env`
8. В админке MySell → Уведомления → **Проверить отправку**.

## Через CLI

```bash
cd scripts/telegram-api-proxy
npx wrangler login
npx wrangler deploy
```
