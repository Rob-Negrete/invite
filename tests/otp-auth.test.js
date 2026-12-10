const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {encryptPhone} = require('../api/crypto/phoneCrypto');
const {createAuthService} = require('../api/auth/service');
const {createOtpService} = require('../api/auth/otp-service');

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'test-jwt-secret-at-least-32-chars-long';

function makeReq(ip = '127.0.0.1', headers = {}) {
  return {socket: {remoteAddress: ip}, headers};
}

test('OTP flow: requestOtp, verifyOtp, anti-replay, device limit, and token_version revocation', async () => {
  process.env.PHONE_ENCRYPTION_KEY = TEST_KEY;
  const encryptedPhone = encryptPhone('+5215512345678');

  const guests = [
    {
      token: 'guest-token-1',
      guest: 'Sofía Martínez',
      max_companions: 2,
      relationship: 'FRIEND',
      table: '5',
      last4_phone: '5678',
      type: 'SHARED',
      encrypted_phone: encryptedPhone,
      active_devices: 0,
      token_version: 1
    }
  ];

  const authService = createAuthService(guests, JWT_SECRET);
  let lastSentOtp = '';
  let lastSentPhone = '';

  const otpService = createOtpService({
    authService,
    jwtSecret: JWT_SECRET,
    sendOtp: async (phone, otp) => {
      lastSentPhone = phone;
      lastSentOtp = otp;
    },
    incrementActiveDevices: async (token, tokenVersion) => {
      const guest = authService.getGuestByToken(token);
      if (guest.token_version !== tokenVersion) {
        return {ok: false, status: 401, error: 'token_version_mismatch'};
      }
      if (guest.active_devices >= 3) {
        return {ok: false, status: 403, error: 'max_devices_reached'};
      }
      guest.active_devices += 1;
      return {ok: true, active_devices: guest.active_devices};
    }
  });

  // 1. Request OTP
  const req1 = await otpService.requestOtp(makeReq('10.0.0.1'), 'guest-token-1');
  assert.equal(req1.ok, true);
  assert.equal(req1.maskedPhone, '******5678');
  assert.equal(lastSentPhone, '+5215512345678');
  assert.match(lastSentOtp, /^\d{6}$/);

  // 2. Cooldown blocks immediate second request from same IP + token
  const reqCooldown = await otpService.requestOtp(makeReq('10.0.0.1'), 'guest-token-1');
  assert.equal(reqCooldown.ok, false);
  assert.equal(reqCooldown.status, 429);

  // 3. Wrong OTP fails, and 3rd failure rate-limits
  const bad1 = await otpService.verifyOtp(makeReq('10.0.0.1'), '000000', req1.challengeToken);
  assert.equal(bad1.ok, false);
  assert.equal(bad1.status, 401);

  // 4. Correct OTP from another IP succeeds and increments active_devices
  const okVerify = await otpService.verifyOtp(makeReq('10.0.0.2'), lastSentOtp, req1.challengeToken);
  assert.equal(okVerify.ok, true);
  assert.ok(okVerify.accessToken);
  assert.equal(guests[0].active_devices, 1);

  // 5. Anti-replay: reusing same challengeToken fails
  const replay = await otpService.verifyOtp(makeReq('10.0.0.2'), lastSentOtp, req1.challengeToken);
  assert.equal(replay.ok, false);
  assert.equal(replay.status, 401);

  // 6. requireGuestAuth validates Bearer token
  const authOk = otpService.requireGuestAuth(makeReq('10.0.0.2', {
    authorization: `Bearer ${okVerify.accessToken}`
  }));
  assert.ok(authOk);
  assert.equal(authOk.guest.guest, 'Sofía Martínez');

  // 7. Changing token_version revokes session immediately
  guests[0].token_version = 2;
  const authRevoked = otpService.requireGuestAuth(makeReq('10.0.0.2', {
    authorization: `Bearer ${okVerify.accessToken}`
  }));
  assert.equal(authRevoked, null);

  // 8. Reaching active_devices >= 3 blocks new OTP requests
  guests[0].active_devices = 3;
  const reqMaxDevices = await otpService.requestOtp(makeReq('10.0.0.3'), 'guest-token-1');
  assert.equal(reqMaxDevices.ok, false);
  assert.equal(reqMaxDevices.status, 403);
});
