const VISUAL_STATIC_EXT_RE = /\.(css|woff2?|ttf|svg|png|webp|jpg|ico)$/i;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const jwksCache = new Map();

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  Pragma: 'no-cache'
};

function jsonNoStore(body, status = 200) {
  return Response.json(body, {status, headers: NO_STORE_HEADERS});
}

function decodeBase64UrlBytes(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson(input) {
  const bytes = decodeBase64UrlBytes(input);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function extractAccessJwt(request) {
  const headerToken = (request.headers.get('Cf-Access-Jwt-Assertion') || '').trim();
  if (headerToken) return headerToken;
  const cookieHeader = request.headers.get('Cookie') || '';
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    if (name === 'CF_Authorization') {
      return part.slice(eqIndex + 1).trim();
    }
  }
  return '';
}

export function parsePreviewEmailTokens(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
  const parsed = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PREVIEW_EMAIL_TOKENS must be a JSON object');
  }
  const map = new Map();
  for (const [email, token] of Object.entries(parsed)) {
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedToken = typeof token === 'string' ? token.trim() : '';
    if (normalizedEmail && normalizedToken) {
      map.set(normalizedEmail, normalizedToken);
    }
  }
  return map;
}

async function fetchJwksKeys(issuer, {forceRefresh = false, fetchFn = fetch} = {}) {
  const now = Date.now();
  const cached = jwksCache.get(issuer);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.keys;
  }
  const response = await fetchFn(`${issuer}/cdn-cgi/access/certs`);
  if (!response.ok) {
    throw new Error(`Unable to fetch Access certs (${response.status})`);
  }
  const data = await response.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  jwksCache.set(issuer, {keys, expiresAt: now + JWKS_CACHE_TTL_MS});
  return keys;
}

export async function verifyCloudflareAccessJwt(token, {
  issuer,
  audience,
  nowSeconds = Math.floor(Date.now() / 1000),
  fetchFn = fetch
} = {}) {
  const normalizedIssuer = String(issuer || '').trim().replace(/\/+$/, '');
  const normalizedAudience = String(audience || '').trim();
  if (!normalizedIssuer || !normalizedAudience) {
    throw new Error('Missing Access verifier configuration');
  }
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new Error('Malformed JWT');
  }
  const header = decodeBase64UrlJson(parts[0]);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported JWT header');
  }
  const payload = decodeBase64UrlJson(parts[1]);
  if (!payload || typeof payload !== 'object') {
    throw new Error('Malformed JWT payload');
  }
  if (String(payload.iss || '').replace(/\/+$/, '') !== normalizedIssuer) {
    throw new Error('Unexpected JWT issuer');
  }
  const audValid = Array.isArray(payload.aud)
    ? payload.aud.includes(normalizedAudience)
    : payload.aud === normalizedAudience;
  if (!audValid) {
    throw new Error('Unexpected JWT audience');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
    throw new Error('Expired JWT');
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || nowSeconds + 30 < payload.nbf)) {
    throw new Error('JWT not yet valid');
  }
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email) {
    throw new Error('JWT missing email claim');
  }

  let keys = await fetchJwksKeys(normalizedIssuer, {fetchFn});
  let jwk = keys.find((candidate) => candidate && candidate.kid === header.kid && candidate.kty === 'RSA');
  if (!jwk) {
    keys = await fetchJwksKeys(normalizedIssuer, {forceRefresh: true, fetchFn});
    jwk = keys.find((candidate) => candidate && candidate.kid === header.kid && candidate.kty === 'RSA');
  }
  if (!jwk) {
    throw new Error('Signing key not found');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'},
    false,
    ['verify']
  );
  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = decodeBase64UrlBytes(parts[2]);
  const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signingInput);
  if (!verified) {
    throw new Error('Invalid JWT signature');
  }
  return {email};
}

export async function handlePreviewEnvelopeRequest(request, env, options = {}) {
  if (request.method !== 'GET') {
    return jsonNoStore({error: 'Método no permitido.'}, 405);
  }
  if (typeof env.PREVIEW_EMAIL_TOKENS !== 'string' || !env.PREVIEW_EMAIL_TOKENS.trim()) {
    return jsonNoStore({error: 'No disponible.'}, 404);
  }
  if (!env.PREVIEW_ACCESS_AUD || !env.PREVIEW_ACCESS_ISSUER) {
    return jsonNoStore({error: 'Access de preview no está configurado.'}, 503);
  }

  let tokenMap;
  try {
    tokenMap = parsePreviewEmailTokens(env.PREVIEW_EMAIL_TOKENS);
  } catch {
    return jsonNoStore({error: 'Configuración de preview inválida.'}, 500);
  }

  const jwt = extractAccessJwt(request);
  if (!jwt) {
    return jsonNoStore({error: 'No autenticado.'}, 401);
  }

  let identity;
  try {
    identity = await verifyCloudflareAccessJwt(jwt, {
      issuer: env.PREVIEW_ACCESS_ISSUER,
      audience: env.PREVIEW_ACCESS_AUD,
      nowSeconds: options.nowSeconds,
      fetchFn: options.fetchFn
    });
  } catch {
    return jsonNoStore({error: 'Token de acceso inválido.'}, 403);
  }

  const envelopeToken = tokenMap.get(identity.email);
  if (!envelopeToken) {
    return jsonNoStore({error: 'Sin sobre asignado para este correo.'}, 404);
  }
  return jsonNoStore({envelopeToken}, 200);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (env.COMING_SOON === 'true' && !VISUAL_STATIC_EXT_RE.test(url.pathname)) {
      const assetResponse = await env.ASSETS.fetch(new URL('/coming-soon.html', url));
      const headers = new Headers(assetResponse.headers);
      headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      headers.set('X-Robots-Tag', 'noindex, nofollow');

      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }

    if (url.pathname === '/api/preview-envelope') {
      return handlePreviewEnvelopeRequest(request, env);
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) {
        return Response.json({error: 'Origen no permitido.'}, {status: 403});
      }

      let upstream;
      try {
        upstream = new URL(env.API_ORIGIN);
        const isLocalUpstream = ['localhost', '127.0.0.1'].includes(upstream.hostname);
        const validProtocol = upstream.protocol === 'https:' || (isLocalUpstream && upstream.protocol === 'http:');
        if (!validProtocol || upstream.origin === url.origin) {
          throw new Error('Invalid API origin');
        }
      } catch {
        return Response.json({error: 'La API no está configurada.'}, {status: 503});
      }

      upstream.pathname = url.pathname;
      upstream.search = url.search;
      const forwarded = new Request(upstream, request);
      forwarded.headers.delete('Host');
      forwarded.headers.delete('X-Worker-Origin-Token');
      forwarded.headers.delete('x-api-key');
      if (env.WORKER_ORIGIN_TOKEN) {
        forwarded.headers.set('X-Worker-Origin-Token', env.WORKER_ORIGIN_TOKEN);
      }
      if (env.API_KEY) {
        forwarded.headers.set('x-api-key', env.API_KEY);
      }
      if (origin !== null) {
        // Render validates Origin against the host receiving the request.
        forwarded.headers.set('Origin', upstream.origin);
      }

      try {
        return await fetch(forwarded, {redirect: 'manual', cache: 'no-store'});
      } catch {
        return Response.json({error: 'La API no está disponible.'}, {status: 502});
      }
    }

    if (url.pathname === '/') url.pathname = '/index-canva.html';
    if (url.pathname === '/host/check-in') url.pathname = '/host/check-in.html';
    if (url.pathname === '/admin') url.pathname = '/admin.html';
    return env.ASSETS.fetch(new Request(url, request));
  }
};
