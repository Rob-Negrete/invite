const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const {decryptPhone, decryptEnvelopePayload} = require('../crypto/phoneCrypto');
const {sendOtpWhatsApp} = require('./whatsapp');

const REQUEST_COOLDOWN_MS = 60 * 1000;
const VERIFY_WINDOW_MS = 10 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 3;
const MAX_ACTIVE_DEVICES = 3;
const CHALLENGE_TTL = '10m';
const SESSION_TTL = '30d';

function hashKey(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function computeOtpHash(token, otp, secret) {
  return crypto.createHmac('sha256', secret).update(`${token}:${otp}`).digest('hex');
}

function createOtpService({
  authService,
  jwtSecret,
  incrementActiveDevices,
  sendOtp = sendOtpWhatsApp
}) {
  const requestCooldowns = new Map();
  const verifyAttempts = new Map();
  const usedJtis = new Map();

  function pruneExpired(map, now) {
    for (const [key, expiresAt] of map) {
      if (expiresAt <= now) map.delete(key);
    }
  }

  function getClientIp(req) {
    return req.socket?.remoteAddress || 'unknown';
  }

  function isVerifyRateLimited(key, now) {
    const entry = verifyAttempts.get(key);
    if (!entry || entry.resetAt <= now) return false;
    return entry.count >= MAX_VERIFY_ATTEMPTS;
  }

  function recordFailedVerify(key, now) {
    for (const [k, v] of verifyAttempts) {
      if (v.resetAt <= now) verifyAttempts.delete(k);
    }
    let entry = verifyAttempts.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = {count: 0, resetAt: now + VERIFY_WINDOW_MS};
      verifyAttempts.set(key, entry);
    }
    entry.count += 1;
    return entry.count >= MAX_VERIFY_ATTEMPTS;
  }

  return {
    async requestOtp(req, tokenInput) {
      let guestToken = '';
      if (typeof tokenInput === 'object' && tokenInput !== null) {
        if (tokenInput.envelopeToken) {
          try {
            const payload = decryptEnvelopePayload(tokenInput.envelopeToken);
            guestToken = payload.t;
          } catch {
            return {ok: false, status: 400, error: 'Token de sobre inválido.'};
          }
        } else if (tokenInput.token) {
          guestToken = tokenInput.token;
        }
      } else if (typeof tokenInput === 'string') {
        try {
          const payload = decryptEnvelopePayload(tokenInput);
          guestToken = payload.t;
        } catch {
          guestToken = tokenInput;
        }
      }

      if (typeof guestToken !== 'string' || !guestToken.trim() || guestToken.length > 128) {
        return {ok: false, status: 400, error: 'Token de invitación inválido.'};
      }

      const token = guestToken;
      const now = Date.now();
      pruneExpired(requestCooldowns, now);
      const cooldownKey = hashKey(`${getClientIp(req)}\0${token}`);
      if (requestCooldowns.has(cooldownKey)) {
        return {
          ok: false,
          status: 429,
          error: 'Espera 60 segundos antes de solicitar otro código.'
        };
      }

      const guest = authService.getGuestByToken(token);
      if (!guest) {
        return {ok: false, status: 401, error: 'Invitación no encontrada.'};
      }

      const activeDevices = Number.isSafeInteger(guest.active_devices) ? guest.active_devices : 0;
      if (activeDevices >= MAX_ACTIVE_DEVICES) {
        return {
          ok: false,
          status: 403,
          error: 'Se alcanzó el límite máximo de dispositivos activos para esta invitación.'
        };
      }

      if (!guest.encrypted_phone) {
        return {
          ok: false,
          status: 500,
          error: 'La invitación no tiene un teléfono configurado.'
        };
      }

      const plainPhone = decryptPhone(guest.encrypted_phone);
      const otp = String(crypto.randomInt(100000, 1000000));
      await sendOtp(plainPhone, otp);

      requestCooldowns.set(cooldownKey, now + REQUEST_COOLDOWN_MS);

      const tokenVersion = Number.isSafeInteger(guest.token_version) ? guest.token_version : 1;
      const otpHash = computeOtpHash(token, otp, jwtSecret);
      const challengeToken = jwt.sign(
        {
          jti: crypto.randomUUID(),
          invitationId: token,
          token_version: tokenVersion,
          otpHash
        },
        jwtSecret,
        {expiresIn: CHALLENGE_TTL}
      );

      return {
        ok: true,
        challengeToken,
        maskedPhone: `******${guest.last4_phone}`
      };
    },

    async verifyOtp(req, code, challengeToken) {
      if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof challengeToken !== 'string') {
        return {ok: false, status: 400, error: 'Código o token de desafío inválido.'};
      }

      let payload;
      try {
        payload = jwt.verify(challengeToken, jwtSecret);
      } catch {
        return {ok: false, status: 401, error: 'El código ha expirado o es inválido.'};
      }

      const {jti, invitationId, token_version: tokenVersion, otpHash} = payload || {};
      if (!jti || !invitationId || !otpHash) {
        return {ok: false, status: 401, error: 'Token de desafío inválido.'};
      }

      const now = Date.now();
      pruneExpired(usedJtis, now);
      if (usedJtis.has(jti)) {
        return {ok: false, status: 401, error: 'Este código ya fue utilizado.'};
      }

      const attemptKey = hashKey(`${getClientIp(req)}\0${invitationId}`);
      if (isVerifyRateLimited(attemptKey, now)) {
        return {
          ok: false,
          status: 429,
          error: 'Demasiados intentos fallidos. Solicita un nuevo código más tarde.'
        };
      }

      const expectedHash = computeOtpHash(invitationId, code, jwtSecret);
      if (!safeEqualHex(expectedHash, otpHash)) {
        const limited = recordFailedVerify(attemptKey, now);
        return {
          ok: false,
          status: limited ? 429 : 401,
          error: limited
            ? 'Demasiados intentos fallidos. Solicita un nuevo código más tarde.'
            : 'Código incorrecto.'
        };
      }

      usedJtis.set(jti, now + VERIFY_WINDOW_MS);
      verifyAttempts.delete(attemptKey);

      const updated = await incrementActiveDevices(invitationId, tokenVersion);
      if (!updated.ok) {
        return {
          ok: false,
          status: updated.status || 403,
          error: updated.error || 'No se pudo activar el dispositivo.'
        };
      }

      const guest = authService.getGuestByToken(invitationId);
      const accessToken = jwt.sign(
        {
          token: invitationId,
          token_version: tokenVersion,
          role: 'guest'
        },
        jwtSecret,
        {expiresIn: SESSION_TTL}
      );

      return {
        ok: true,
        sessionToken: accessToken,
        accessToken,
        guest,
        tokenHash: authService.hashToken(invitationId)
      };
    },

    requireGuestAuth(req) {
      const authHeader = req.headers.authorization || '';
      if (!authHeader.startsWith('Bearer ')) return null;
      const bearerToken = authHeader.slice(7).trim();
      if (!bearerToken) return null;

      let payload;
      try {
        payload = jwt.verify(bearerToken, jwtSecret);
      } catch {
        return null;
      }

      if (!payload || payload.role !== 'guest' || typeof payload.token !== 'string') {
        return null;
      }

      const guest = authService.getGuestByToken(payload.token);
      if (!guest) return null;

      const currentVersion = Number.isSafeInteger(guest.token_version) ? guest.token_version : 1;
      if (payload.token_version !== currentVersion) {
        return null;
      }

      return {
        token: guest.token,
        tokenHash: authService.hashToken(guest.token),
        guest
      };
    }
  };
}

module.exports = {createOtpService};
