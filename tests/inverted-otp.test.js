const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {encryptPhone} = require('../api/crypto/phoneCrypto');
const {createChallengeStore} = require('../api/auth/challenge-store');
const {
  normalizeMxPhone10,
  verifyMetaSignature,
  verifyWebhookHandshake
} = require('../api/auth/meta-webhook');
const {createInvertedOtpService} = require('../api/auth/inverted-otp-service');

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'test-jwt-secret-at-least-32-chars-long';

test('Given a webhook handshake, When verify_token matches, Then it returns the challenge', () => {
  const params = new URLSearchParams({
    'hub.mode': 'subscribe',
    'hub.verify_token': 'my-secret-token',
    'hub.challenge': 'challenge-123'
  });
  const result = verifyWebhookHandshake(params, 'my-secret-token');
  assert.equal(result.ok, true);
  assert.equal(result.challenge, 'challenge-123');
});

test('Given a POST /webhook payload, When X-Hub-Signature-256 is invalid, Then it rejects', () => {
  const rawBody = Buffer.from('{"object":"whatsapp_business_account"}');
  const valid = verifyMetaSignature(rawBody, 'sha256=deadbeef', 'app-secret');
  assert.equal(valid, false);

  const expected = crypto.createHmac('sha256', 'app-secret').update(rawBody).digest('hex');
  assert.equal(verifyMetaSignature(rawBody, `sha256=${expected}`, 'app-secret'), true);
});

test('Given Mexican phone numbers with 521 or 52 prefix, When normalized, Then both match 10 digits', () => {
  assert.equal(normalizeMxPhone10('5215512345678'), '5512345678');
  assert.equal(normalizeMxPhone10('525512345678'), '5512345678');
  assert.equal(normalizeMxPhone10('+5215512345678'), '5512345678');
});

test('Given an anonymous session, When guest sends challenge via WhatsApp and verifies OTP, Then it issues JWT and prevents reuse', async () => {
  process.env.PHONE_ENCRYPTION_KEY = TEST_KEY;
  const guests = [
    {
      token: 'guest-token-1',
      guest: 'Sofía Martínez',
      max_companions: 2,
      relationship: 'FRIEND',
      table: '5',
      last4_phone: '5678',
      type: 'SHARED',
      encrypted_phone: encryptPhone('+5215512345678'),
      token_version: 1
    }
  ];

  const sentMessages = [];
  const service = createInvertedOtpService({
    guests,
    jwtSecret: JWT_SECRET,
    displayPhone: '5213319107462',
    sendText: async (to, text) => {
      sentMessages.push({to, text});
    }
  });

  // Given: anonymous session created
  const session = service.createSession();
  assert.match(session.challengeId, /^LORY-[A-Z2-9]{4}$/);
  assert.ok(session.whatsappUrl.includes('https://wa.me/5213319107462?text='));

  // When: guest sends WhatsApp message with challengeId (52 prefix without 1)
  const webhookRes = await service.handleIncomingMessage({
    id: 'wamid.1',
    from: '525512345678',
    body: `Acceso ${session.challengeId}`
  });
  assert.equal(webhookRes.ok, true);
  assert.equal(sentMessages.length, 1);

  const otpMatch = sentMessages[0].text.match(/\b(\d{6})\b/);
  assert.ok(otpMatch);
  const otp = otpMatch[1];

  // Duplicate webhook delivery is ignored
  const dupRes = await service.handleIncomingMessage({
    id: 'wamid.1',
    from: '525512345678',
    body: `Acceso ${session.challengeId}`
  });
  assert.equal(dupRes.ignored, true);

  // Then: verifyOtp succeeds and prevents reuse
  const verified = service.verifyOtp(session.challengeId, otp);
  assert.equal(verified.ok, true);
  assert.ok(verified.accessToken);

  const reuse = service.verifyOtp(session.challengeId, otp);
  assert.equal(reuse.ok, false);
  assert.equal(reuse.status, 401);
});

test('Given an OTP challenge, When 5 wrong attempts occur, Then it invalidates the challenge', async () => {
  process.env.PHONE_ENCRYPTION_KEY = TEST_KEY;
  const guests = [
    {
      token: 'guest-token-2',
      guest: 'Carlos Ruiz',
      encrypted_phone: encryptPhone('+5215598765432'),
      token_version: 1
    }
  ];
  const service = createInvertedOtpService({
    guests,
    jwtSecret: JWT_SECRET,
    displayPhone: '5213319107462',
    sendText: async () => {}
  });

  const session = service.createSession();
  await service.handleIncomingMessage({
    id: 'wamid.2',
    from: '5215598765432',
    body: `Acceso ${session.challengeId}`
  });

  for (let i = 0; i < 4; i += 1) {
    const res = service.verifyOtp(session.challengeId, '000000');
    assert.equal(res.status, 401);
  }
  const fifth = service.verifyOtp(session.challengeId, '000000');
  assert.equal(fifth.status, 429);
});

test('Given an expired challenge, When verifyOtp is called, Then it rejects', () => {
  const store = createChallengeStore({ttlMs: -1});
  const service = createInvertedOtpService({
    guests: [],
    jwtSecret: JWT_SECRET,
    challengeStore: store
  });
  const session = service.createSession();
  const res = service.verifyOtp(session.challengeId, '123456');
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
});
