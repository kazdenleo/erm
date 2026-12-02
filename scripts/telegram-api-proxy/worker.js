/**
 * Cloudflare Worker: релей Telegram Bot API.
 * VPS в РФ → Worker → api.telegram.org
 *
 * TELEGRAM_API_BASE=https://<name>.<subdomain>.workers.dev
 * (без слэша в конце)
 */
export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return new Response(JSON.stringify({ ok: true, service: 'mysell-telegram-api-proxy' }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // Только Bot API: /bot<token>/<method>
    if (!/^\/bot\d+:[^/]+\//.test(url.pathname)) {
      return new Response(JSON.stringify({ ok: false, description: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }

    const upstream = `https://api.telegram.org${url.pathname}${url.search}`;
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.delete('cf-connecting-ip');
    headers.delete('cf-ipcountry');
    headers.delete('cf-ray');
    headers.delete('cf-visitor');
    headers.delete('x-forwarded-proto');
    headers.delete('x-forwarded-for');

    const init = {
      method: request.method,
      headers,
      redirect: 'follow',
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = await request.arrayBuffer();
    }

    try {
      const res = await fetch(upstream, init);
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch (e) {
      return new Response(
        JSON.stringify({
          ok: false,
          description: 'Upstream telegram unreachable',
          error: String(e && e.message ? e.message : e),
        }),
        { status: 502, headers: { 'content-type': 'application/json' } }
      );
    }
  },
};
