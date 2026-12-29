const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');

const {
  encryptPhone,
  encryptEnvelopePayload,
  decryptEnvelopePayload
} = require('../api/utils/phoneCrypto');
const { createInvitationServer } = require('../api/server');

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.PHONE_ENCRYPTION_KEY = TEST_KEY;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

test('encryptEnvelopePayload and decryptEnvelopePayload unit tests', () => {
  const payload = { t: 'guest-token-123', n: 'María García' };
  const envelopeToken = encryptEnvelopePayload(payload);

  assert.equal(typeof envelopeToken, 'string');
  assert.ok(envelopeToken.length > 0);

  const decrypted = decryptEnvelopePayload(envelopeToken);
  assert.deepEqual(decrypted, payload);

  // Invalid payload inputs
  assert.throws(() => encryptEnvelopePayload({ t: '', n: 'María' }));
  assert.throws(() => encryptEnvelopePayload({ t: 'guest-1', n: '  ' }));

  // Decrypt invalid formats / tampered tokens
  assert.throws(() => decryptEnvelopePayload('short'));
  assert.throws(() => decryptEnvelopePayload(''));
  
  // Tampered payload
  const buf = Buffer.from(envelopeToken, 'base64url');
  buf[buf.length - 1] ^= 0xff; // flip last byte
  const tamperedToken = buf.toString('base64url');
  assert.throws(() => decryptEnvelopePayload(tamperedToken));
});

test('POST /api/envelope and POST /api/auth/request-otp integration', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xv-envelope-test-'));
  const dataFile = path.join(directory, 'data.json');
  const rsvpFile = path.join(directory, 'rsvps.json');
  const checkinEventsFile = path.join(directory, 'checkin-events.json');

  const guestToken = 'guest-token-abc';
  const displayName = 'Carlos López';
  const encryptedPhone = encryptPhone('+5215598765432');

  const guests = [
    {
      token: guestToken,
      guest: displayName,
      max_companions: 1,
      relationship: 'FRIEND',
      table: '1',
      last4_phone: '5432',
      type: 'SHARED',
      encrypted_phone: encryptedPhone,
      active_devices: 0,
      token_version: 1
    }
  ];

  await fs.writeFile(dataFile, JSON.stringify(guests));
  await fs.writeFile(rsvpFile, '{}');
  await fs.writeFile(checkinEventsFile, '[]');

  const server = createInvitationServer({
    dataFile,
    rsvpFile,
    checkinEventsFile,
    hostAccessCode: 'test-host-access-code',
    sessionSecret: 'test-session-secret-at-least-32-chars-long'
  });
  await listen(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const envelopeToken = encryptEnvelopePayload({ t: guestToken, n: displayName });

  // 1. POST /api/envelope returns displayName with no-store headers
  const envelopeRes = await fetch(`${baseUrl}/api/envelope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelopeToken })
  });

  assert.equal(envelopeRes.status, 200);
  assert.equal(envelopeRes.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
  assert.equal(envelopeRes.headers.get('pragma'), 'no-cache');
  const envelopeBody = await envelopeRes.json();
  assert.deepEqual(envelopeBody, { displayName: 'Carlos López' });

  // 2. Invalid envelopeToken returns 400 generic error
  const invalidRes = await fetch(`${baseUrl}/api/envelope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelopeToken: 'invalid-token-string' })
  });
  assert.equal(invalidRes.status, 400);
  assert.deepEqual(await invalidRes.json(), { error: 'Solicitud inválida.' });

  // 3. POST /api/auth/request-otp with envelopeToken
  const reqOtpRes = await fetch(`${baseUrl}/api/auth/request-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelopeToken })
  });

  assert.equal(reqOtpRes.status, 200);
  const reqOtpBody = await reqOtpRes.json();
  assert.equal(reqOtpBody.maskedPhone, '******5432');
  assert.ok(reqOtpBody.challengeToken);

  server.close();
  await fs.rm(directory, { recursive: true, force: true });
});

test('POST /api/envelope enforces x-api-key when configured and rate limits by IP', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xv-envelope-apikey-'));
  const dataFile = path.join(directory, 'data.json');
  const rsvpFile = path.join(directory, 'rsvps.json');
  const checkinEventsFile = path.join(directory, 'checkin-events.json');
  await fs.writeFile(dataFile, '[]');
  await fs.writeFile(rsvpFile, '{}');
  await fs.writeFile(checkinEventsFile, '[]');

  const server = createInvitationServer({
    dataFile,
    rsvpFile,
    checkinEventsFile,
    apiKey: 'secret-envelope-api-key',
    hostAccessCode: 'test-host-access-code',
    sessionSecret: 'test-session-secret-at-least-32-chars-long'
  });
  await listen(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const envelopeToken = encryptEnvelopePayload({ t: 'guest-xyz', n: 'Ana' });

  const unauthorized = await fetch(`${baseUrl}/api/envelope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelopeToken })
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');

  const authorized = await fetch(`${baseUrl}/api/envelope`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': 'secret-envelope-api-key'
    },
    body: JSON.stringify({ envelopeToken })
  });
  assert.equal(authorized.status, 200);
  assert.deepEqual(await authorized.json(), { displayName: 'Ana' });

  // Exhaust remaining requests up to limit (15 total in window across this IP)
  let hit429 = false;
  for (let i = 0; i < 16; i += 1) {
    const res = await fetch(`${baseUrl}/api/envelope`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'secret-envelope-api-key'
      },
      body: JSON.stringify({ envelopeToken })
    });
    if (res.status === 429) {
      hit429 = true;
      assert.equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
      assert.equal(res.headers.get('pragma'), 'no-cache');
      break;
    }
  }
  assert.equal(hit429, true);

  server.close();
  await fs.rm(directory, { recursive: true, force: true });
});

test('Direct OTP end-to-end flow: request-otp, verify-otp, /api/invitation, and /api/rsvp', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xv-direct-otp-e2e-'));
  const dataFile = path.join(directory, 'data.json');
  const rsvpFile = path.join(directory, 'rsvps.json');
  const checkinEventsFile = path.join(directory, 'checkin-events.json');

  const guestToken = 'guest-direct-e2e';
  const displayName = 'Elena Ramírez';
  const encryptedPhone = encryptPhone('+5215511223344');

  await fs.writeFile(dataFile, JSON.stringify([
    {
      token: guestToken,
      guest: displayName,
      max_companions: 2,
      relationship: 'FRIEND',
      table: '3',
      last4_phone: '3344',
      type: 'SHARED',
      encrypted_phone: encryptedPhone,
      active_devices: 0,
      token_version: 1
    }
  ]));
  await fs.writeFile(rsvpFile, '{}');
  await fs.writeFile(checkinEventsFile, '[]');

  let sentOtp = '';
  const server = createInvitationServer({
    dataFile,
    rsvpFile,
    checkinEventsFile,
    hostAccessCode: 'test-host-access-code',
    sessionSecret: 'test-session-secret-at-least-32-chars-long',
    sendOtp: async (_phone, otp) => {
      sentOtp = otp;
    }
  });
  await listen(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const envelopeToken = encryptEnvelopePayload({ t: guestToken, n: displayName });

  try {
    const reqOtpRes = await fetch(`${baseUrl}/api/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelopeToken })
    });
    assert.equal(reqOtpRes.status, 200);
    const { challengeToken, maskedPhone } = await reqOtpRes.json();
    assert.equal(maskedPhone, '******3344');
    assert.match(sentOtp, /^\d{6}$/);

    const verifyRes = await fetch(`${baseUrl}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: sentOtp, challengeToken })
    });
    assert.equal(verifyRes.status, 200);
    const verifyBody = await verifyRes.json();
    assert.ok(verifyBody.sessionToken);
    assert.deepEqual(verifyBody.guest, {
      guest: displayName,
      max_companions: 2,
      type: 'SHARED'
    });
    assert.equal(verifyBody.confirmed, false);

    const invitationRes = await fetch(`${baseUrl}/api/invitation`, {
      headers: { Authorization: `Bearer ${verifyBody.sessionToken}` }
    });
    assert.equal(invitationRes.status, 200);
    const invitationBody = await invitationRes.json();
    assert.equal(invitationBody.guest.guest, displayName);
    assert.equal(invitationBody.confirmed, false);

    const rsvpRes = await fetch(`${baseUrl}/api/rsvp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${verifyBody.sessionToken}`
      },
      body: JSON.stringify({ attendance: 'Sí, asistiré', companions: 1 })
    });
    assert.equal(rsvpRes.status, 201);
    const rsvpBody = await rsvpRes.json();
    assert.equal(rsvpBody.ok, true);
    assert.equal(rsvpBody.party_size, 2);
  } finally {
    server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('GET /api/auth/mode reflects configured OTP_MODE and rejects invalid values', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xv-otp-mode-test-'));
  const dataFile = path.join(directory, 'data.json');
  const rsvpFile = path.join(directory, 'rsvps.json');
  const checkinEventsFile = path.join(directory, 'checkin-events.json');
  await fs.writeFile(dataFile, '[]');
  await fs.writeFile(rsvpFile, '{}');
  await fs.writeFile(checkinEventsFile, '[]');

  assert.throws(() => createInvitationServer({
    dataFile,
    rsvpFile,
    checkinEventsFile,
    otpMode: 'invalid-mode',
    sessionSecret: 'test-session-secret-at-least-32-chars-long'
  }));

  const defaultServer = createInvitationServer({
    dataFile,
    rsvpFile,
    checkinEventsFile,
    otpMode: '',
    sessionSecret: 'test-session-secret-at-least-32-chars-long'
  });
  await listen(defaultServer);
  const invertedServer = createInvitationServer({
    dataFile,
    rsvpFile,
    checkinEventsFile,
    otpMode: 'inverted',
    sessionSecret: 'test-session-secret-at-least-32-chars-long'
  });
  await listen(invertedServer);

  try {
    const defaultRes = await fetch(`http://127.0.0.1:${defaultServer.address().port}/api/auth/mode`);
    assert.equal(defaultRes.status, 200);
    assert.deepEqual(await defaultRes.json(), { mode: null });

    const invertedRes = await fetch(`http://127.0.0.1:${invertedServer.address().port}/api/auth/mode`);
    assert.equal(invertedRes.status, 200);
    assert.deepEqual(await invertedRes.json(), { mode: 'inverted' });
  } finally {
    defaultServer.close();
    invertedServer.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
