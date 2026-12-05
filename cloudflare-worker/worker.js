/**
 * FISI-Organizer · Privater Cloudflare Worker für dauerhafte Google-Anmeldung (0 Popups)
 *
 * Hält dein Google OAuth Refresh-Token sicher auf Cloudflare (Secrets / optional KV)
 * und liefert dem FISI-Organizer bei Bedarf lautlos ein frisches 60-Minuten-Access-Token.
 *
 * Benötigte Secrets in Cloudflare Workers → Settings → Variables and Secrets:
 *   - GOOGLE_CLIENT_ID      (OAuth Web-Client-ID aus der Google Cloud Console)
 *   - GOOGLE_CLIENT_SECRET  (OAuth Client-Secret aus der Google Cloud Console)
 *   - APP_SECRET            (Dein selbst gewähltes Passwort / langer Zufallsschlüssel)
 *   - GOOGLE_REFRESH_TOKEN  (Bekommst du einmalig über /auth/start?key=<APP_SECRET>)
 *
 * Optional:
 *   - TOKEN_KV              (Cloudflare KV Namespace-Binding – speichert das Refresh-Token vollautomatisch)
 *   - ALLOWED_ORIGINS       (Kommagetrennte erlaubte Origins, Standard: https://levoids.github.io,http://127.0.0.1:8765,http://localhost:8765)
 */

const DEFAULT_ALLOWED_ORIGINS = [
  'https://levoids.github.io',
  'http://127.0.0.1:8765',
  'http://localhost:8765'
];

const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events'
].join(' ');

const KV_REFRESH_KEY = 'google_refresh_token';

function getAllowedOrigins(env) {
  if (!env?.ALLOWED_ORIGINS) return DEFAULT_ALLOWED_ORIGINS;
  return String(env.ALLOWED_ORIGINS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = getAllowedOrigins(env);
  const headers = new Headers({
    'Vary': 'Origin',
    'Cache-Control': 'no-store'
  });

  if (origin && allowed.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, X-Fisi-Secret');
    headers.set('Access-Control-Max-Age', '86400');
  }
  return headers;
}

function jsonResponse(data, status, request, env) {
  const headers = buildCorsHeaders(request, env);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

function htmlResponse(bodyHtml, status = 200) {
  return new Response(
    `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>FISI-Organizer · Google-Auth</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #16181d; color: #e8ecf4; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 1.5rem; }
    .card { max-width: 580px; width: 100%; background: #1f2229; border: 1px solid #2c313c; border-radius: 16px; padding: 1.6rem; box-shadow: 0 12px 32px rgba(10,12,16,.4); }
    h1 { margin: 0 0 .5rem; font-size: 1.25rem; color: #b5e3fa; }
    p { margin: .5rem 0; color: #9ba5b7; line-height: 1.55; font-size: .92rem; }
    .token-box { margin: 1rem 0; padding: .85rem; border-radius: 10px; background: #16181d; border: 1px solid #3a4150; word-break: break-all; font-family: ui-monospace, Consolas, monospace; font-size: .84rem; color: #70cf9b; user-select: all; }
    button { border: 1px solid rgba(137,207,240,.45); background: radial-gradient(circle, #256499, #4e9fd6); color: #fff; font-weight: 600; padding: .58rem 1.05rem; border-radius: 10px; cursor: pointer; font-size: .9rem; }
    code { color: #b5e3fa; }
  </style>
</head>
<body>
  <main class="card">${bodyHtml}</main>
</body>
</html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    }
  );
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a || ''));
  const bb = enc.encode(String(b || ''));
  if (ab.length === 0 || ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

async function signState(payload, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  const sigHex = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${payload}.${sigHex}`;
}

async function verifyState(stateToken, secret) {
  const parts = String(stateToken || '').split('.');
  if (parts.length !== 2) return false;
  const [payload, sigHex] = parts;
  const expected = await signState(payload, secret);
  if (!timingSafeEqual(stateToken, expected)) return false;
  const ts = Number(payload);
  return Number.isFinite(ts) && Math.abs(Date.now() - ts) < 10 * 60 * 1000;
}

async function getStoredRefreshToken(env) {
  if (env?.TOKEN_KV) {
    const fromKv = await env.TOKEN_KV.get(KV_REFRESH_KEY);
    if (fromKv) return fromKv.trim();
  }
  if (env?.GOOGLE_REFRESH_TOKEN) {
    return String(env.GOOGLE_REFRESH_TOKEN).trim();
  }
  return '';
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: buildCorsHeaders(request, env) });
    }

    if (url.pathname === '/' || url.pathname === '/health') {
      const refreshToken = await getStoredRefreshToken(env);
      return jsonResponse(
        {
          ok: true,
          service: 'fisi-organizer-google-auth',
          configured: Boolean(env?.GOOGLE_CLIENT_ID && env?.GOOGLE_CLIENT_SECRET && env?.APP_SECRET),
          hasRefreshToken: Boolean(refreshToken)
        },
        200,
        request,
        env
      );
    }

    // 1. Einmalige Autorisierung starten: /auth/start?key=<APP_SECRET>
    if (url.pathname === '/auth/start' && request.method === 'GET') {
      if (!env?.GOOGLE_CLIENT_ID || !env?.GOOGLE_CLIENT_SECRET || !env?.APP_SECRET) {
        return htmlResponse(
          '<h1>Secrets fehlen noch</h1><p>Bitte hinterlege zuerst <code>GOOGLE_CLIENT_ID</code>, <code>GOOGLE_CLIENT_SECRET</code> und <code>APP_SECRET</code> in den Cloudflare Worker Secrets.</p>',
          500
        );
      }

      const providedKey = url.searchParams.get('key') || '';
      if (!timingSafeEqual(providedKey, env.APP_SECRET)) {
        return htmlResponse('<h1>Zugriff verweigert</h1><p>Ungültiger Zugangsschlüssel (<code>key</code>).</p>', 401);
      }

      const state = await signState(String(Date.now()), env.APP_SECRET);
      const redirectUri = `${url.origin}/auth/callback`;
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', GOOGLE_SCOPES);
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('include_granted_scopes', 'true');
      authUrl.searchParams.set('state', state);

      return Response.redirect(authUrl.toString(), 302);
    }

    // 2. Google OAuth Callback: Code gegen Refresh-Token tauschen
    if (url.pathname === '/auth/callback' && request.method === 'GET') {
      const error = url.searchParams.get('error');
      if (error) {
        return htmlResponse(`<h1>Google-Anmeldung abgebrochen</h1><p>Fehler: <code>${escapeHtml(error)}</code></p>`, 400);
      }

      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      if (!code || !(await verifyState(state, env.APP_SECRET))) {
        return htmlResponse('<h1>Ungültige Anfrage</h1><p>Der OAuth-State ist abgelaufen oder ungültig. Bitte starte <code>/auth/start</code> erneut.</p>', 400);
      }

      const redirectUri = `${url.origin}/auth/callback`;
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code'
        })
      });

      const tokenJson = await tokenRes.json();
      if (!tokenRes.ok || !tokenJson.refresh_token) {
        return htmlResponse(
          `<h1>Kein Refresh-Token erhalten</h1><p>Antwort von Google: <code>${escapeHtml(tokenJson.error_description || tokenJson.error || 'Unbekannt')}</code></p><p>Tipp: Starte <code>/auth/start</code> erneut und bestätige alle Berechtigungen.</p>`,
          400
        );
      }

      if (env?.TOKEN_KV) {
        await env.TOKEN_KV.put(KV_REFRESH_KEY, tokenJson.refresh_token);
        return htmlResponse(
          '<h1>Fertig! Dauerhafte Anmeldung aktiv</h1><p>Dein Google Refresh-Token wurde automatisch sicher in Cloudflare KV gespeichert. Du kannst dieses Fenster jetzt schließen – der FISI-Organizer erneuert ab sofort alle Tokens im Hintergrund ohne Popup.</p>'
        );
      }

      const safeToken = escapeHtml(tokenJson.refresh_token);
      return htmlResponse(
        `<h1>Fast fertig – 1 letzter Schritt</h1>
        <p>Kopiere dieses <strong>Refresh-Token</strong> und füge es in deinem Cloudflare Worker unter <strong>Settings → Variables and Secrets</strong> als verschlüsseltes Secret namens <code>GOOGLE_REFRESH_TOKEN</code> ein:</p>
        <div class="token-box" id="rt">${safeToken}</div>
        <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('rt').textContent).then(() => this.textContent = 'Kopiert!')">Token kopieren</button>
        <p style="margin-top:1rem;">Danach auf <strong>Deploy</strong> klicken und im FISI-Organizer unter <em>Einstellungen → Google Drive</em> deine Worker-URL &amp; deinen Zugangsschlüssel speichern.</p>`
      );
    }

    // 3. Stiller Token-Abruf durch FISI-Organizer: POST /token
    if (url.pathname === '/token' && (request.method === 'POST' || request.method === 'GET')) {
      const providedSecret = request.headers.get('X-Fisi-Secret') || '';
      if (!env?.APP_SECRET || !timingSafeEqual(providedSecret, env.APP_SECRET)) {
        return jsonResponse({ error: 'unauthorized', message: 'Ungültiger Zugangsschlüssel.' }, 401, request, env);
      }

      const refreshToken = await getStoredRefreshToken(env);
      if (!refreshToken) {
        return jsonResponse(
          {
            error: 'refresh_token_missing',
            message: 'Noch kein Refresh-Token hinterlegt. Bitte einmalig /auth/start?key=... im Browser öffnen.'
          },
          503,
          request,
          env
        );
      }

      const refreshRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          refresh_token: refreshToken,
          grant_type: 'refresh_token'
        })
      });

      const refreshJson = await refreshRes.json();
      if (!refreshRes.ok || !refreshJson.access_token) {
        return jsonResponse(
          {
            error: refreshJson.error || 'refresh_failed',
            message: refreshJson.error_description || 'Google hat das Refresh-Token abgelehnt.'
          },
          401,
          request,
          env
        );
      }

      return jsonResponse(
        {
          access_token: refreshJson.access_token,
          expires_in: Number(refreshJson.expires_in) || 3599,
          token_type: refreshJson.token_type || 'Bearer'
        },
        200,
        request,
        env
      );
    }

    return jsonResponse({ error: 'not_found' }, 404, request, env);
  }
};
