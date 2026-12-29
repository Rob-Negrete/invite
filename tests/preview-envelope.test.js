const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function toBase64Url(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64url');
}

async function createTestRsaKeyPair(kid = 'test-kid-1') {
  const keyPair = await webcrypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const publicJwk = await webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
  return {
    privateKey: keyPair.privateKey,
    publicJwk: { ...publicJwk, kid, use: 'sig', alg: 'RS256' }
  };
}

async function signJwt({ header, payload, privateKey }) {
  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await webcrypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    Buffer.from(signingInput, 'utf8')
  );
  return `${signingInput}.${toBase64Url(signature)}`;
}

async function loadWorker() {
  const workerUrl = pathToFileURL(
    path.resolve(__dirname, '..', 'frontend', 'cloudflare', 'worker.mjs')
  ).href;
  return import(workerUrl);
}

test('GET /api/preview-envelope returns 404 when PREVIEW_EMAIL_TOKENS is not configured', async () => {
  const { handlePreviewEnvelopeRequest } = await loadWorker();
  const req = new Request('https://los-xv-de-lory.online/api/preview-envelope');
  const res = await handlePreviewEnvelopeRequest(req, {});

  assert.equal(res.status, 404);
  assert.equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
});

test('GET /api/preview-envelope fails closed when Access AUD or issuer is missing', async () => {
  const { handlePreviewEnvelopeRequest } = await loadWorker();
  const req = new Request('https://preview.los-xv-de-lory.online/api/preview-envelope');
  const res = await handlePreviewEnvelopeRequest(req, {
    PREVIEW_EMAIL_TOKENS: '{"guest@example.com":"tok-1"}'
  });

  assert.equal(res.status, 503);
});

test('GET /api/preview-envelope verifies Cloudflare Access JWT and maps email to envelopeToken', async () => {
  const { handlePreviewEnvelopeRequest } = await loadWorker();
  const issuer = 'https://test-team.cloudflareaccess.com';
  const audience = 'aud-preview-123';
  const { privateKey, publicJwk } = await createTestRsaKeyPair('kid-valid-1');
  const nowSeconds = Math.floor(Date.now() / 1000);

  const jwt = await signJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-valid-1' },
    payload: {
      iss: issuer,
      aud: [audience],
      email: 'Invitada@Example.com',
      iat: nowSeconds,
      nbf: nowSeconds,
      exp: nowSeconds + 3600
    },
    privateKey
  });

  const mockFetch = async (url) => {
    assert.equal(url, `${issuer}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [publicJwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const env = {
    PREVIEW_ACCESS_ISSUER: issuer,
    PREVIEW_ACCESS_AUD: audience,
    PREVIEW_EMAIL_TOKENS: JSON.stringify({
      'invitada@example.com': 'envelope-token-abc'
    })
  };

  const resHeader = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt }
    }),
    env,
    { fetchFn: mockFetch, nowSeconds }
  );
  assert.equal(resHeader.status, 200);
  assert.equal(resHeader.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
  assert.deepEqual(await resHeader.json(), { envelopeToken: 'envelope-token-abc' });

  const resCookie = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope', {
      headers: { Cookie: `CF_AppSession=123; CF_Authorization=${jwt}` }
    }),
    env,
    { fetchFn: mockFetch, nowSeconds }
  );
  assert.equal(resCookie.status, 200);
  assert.deepEqual(await resCookie.json(), { envelopeToken: 'envelope-token-abc' });
});

test('GET /api/preview-envelope rejects invalid, expired, or unmapped Access JWTs', async () => {
  const { handlePreviewEnvelopeRequest } = await loadWorker();
  const issuer = 'https://test-team.cloudflareaccess.com';
  const audience = 'aud-preview-123';
  const { privateKey, publicJwk } = await createTestRsaKeyPair('kid-valid-2');
  const nowSeconds = Math.floor(Date.now() / 1000);

  const mockFetch = async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
  const env = {
    PREVIEW_ACCESS_ISSUER: issuer,
    PREVIEW_ACCESS_AUD: audience,
    PREVIEW_EMAIL_TOKENS: JSON.stringify({ 'allowed@example.com': 'envelope-token-1' })
  };

  const missingRes = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope'),
    env,
    { fetchFn: mockFetch, nowSeconds }
  );
  assert.equal(missingRes.status, 401);

  const expiredJwt = await signJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-valid-2' },
    payload: {
      iss: issuer,
      aud: [audience],
      email: 'allowed@example.com',
      exp: nowSeconds - 10
    },
    privateKey
  });
  const expiredRes = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope', {
      headers: { 'Cf-Access-Jwt-Assertion': expiredJwt }
    }),
    env,
    { fetchFn: mockFetch, nowSeconds }
  );
  assert.equal(expiredRes.status, 403);

  const wrongAudJwt = await signJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-valid-2' },
    payload: {
      iss: issuer,
      aud: ['other-aud'],
      email: 'allowed@example.com',
      exp: nowSeconds + 600
    },
    privateKey
  });
  const wrongAudRes = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope', {
      headers: { 'Cf-Access-Jwt-Assertion': wrongAudJwt }
    }),
    env,
    { fetchFn: mockFetch, nowSeconds }
  );
  assert.equal(wrongAudRes.status, 403);

  const unmappedJwt = await signJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-valid-2' },
    payload: {
      iss: issuer,
      aud: [audience],
      email: 'other@example.com',
      exp: nowSeconds + 600
    },
    privateKey
  });
  const unmappedRes = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope', {
      headers: { 'Cf-Access-Jwt-Assertion': unmappedJwt }
    }),
    env,
    { fetchFn: mockFetch, nowSeconds }
  );
  assert.equal(unmappedRes.status, 404);

  const postRes = await handlePreviewEnvelopeRequest(
    new Request('https://preview.los-xv-de-lory.online/api/preview-envelope', { method: 'POST' }),
    env
  );
  assert.equal(postRes.status, 405);
});
