const crypto = require('node:crypto');

const AUTH_ERROR = 'Parece que tenemos un problema con la plataforma, por favor comunícate con los organizadores para ayudarte a resolverlo.';
const RELATIONSHIPS = new Set(['FRIEND', 'FAMILY_FRIEND', 'RELATIVES', 'CORE_FAMILY']);
const INVITATION_TYPES = new Set(['SHARED', 'INDIVIDUAL']);
const MAX_COMPANIONS = 50;
const MAX_FAILED_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const SESSION_COOKIE = 'xv_invitation_session';

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeEqual(value, expected) {
  const actualBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(actualBytes, expectedBytes);
}

function validateGuests(guests) {
  if (!Array.isArray(guests)) throw new Error('El padrón debe contener un arreglo.');

  const tokens = new Set();
  for (const [index, guest] of guests.entries()) {
    const invalid = (field) => {
      throw new Error(`Padrón: registro ${index + 1}, ${field} inválido.`);
    };

    if (!guest || typeof guest !== 'object') invalid('formato');
    if (typeof guest.token !== 'string' || !guest.token.trim() || guest.token.length > 128) {
      invalid('token');
    }
    if (tokens.has(guest.token)) {
      throw new Error(`Padrón: registro ${index + 1}, invitación duplicada (token).`);
    }
    if (typeof guest.guest !== 'string' || !guest.guest.trim()) invalid('guest');
    if (!Number.isSafeInteger(guest.max_companions) ||
        guest.max_companions < 0 || guest.max_companions > MAX_COMPANIONS) invalid('max_companions');
    if (!RELATIONSHIPS.has(guest.relationship)) invalid('relationship');
    if (typeof guest.table !== 'string') invalid('table');
    if (typeof guest.last4_phone !== 'string' || !/^\d{4}$/.test(guest.last4_phone)) invalid('last4_phone');
    if (!INVITATION_TYPES.has(guest.type)) invalid('type');
    if (guest.encrypted_phone !== undefined && typeof guest.encrypted_phone !== 'string') invalid('encrypted_phone');
    if (guest.active_devices !== undefined && (!Number.isSafeInteger(guest.active_devices) || guest.active_devices < 0)) {
      invalid('active_devices');
    }
    if (guest.token_version !== undefined && (!Number.isSafeInteger(guest.token_version) || guest.token_version < 1)) {
      invalid('token_version');
    }

    tokens.add(guest.token);
  }
  return guests;
}

function readCookie(header, cookieName) {
  for (const part of (header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === cookieName) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function createAuthService(guests, sessionSecret) {
  let guestByToken;
  let guestByTokenHash;
  const attempts = new Map();

  function replaceGuests(roster) {
    validateGuests(roster);
    guestByToken = new Map(roster.map((guest) => [guest.token, guest]));
    guestByTokenHash = new Map(roster.map((guest) => [hashToken(guest.token), guest]));
  }

  replaceGuests(guests);

  function registerFailedAttempt(key) {
    const now = Date.now();
    for (const [attemptKey, attempt] of attempts) {
      if (attempt.resetAt <= now) attempts.delete(attemptKey);
    }
    let attempt = attempts.get(key);
    if (!attempt || attempt.resetAt <= now) {
      attempt = {count: 0, resetAt: now + ATTEMPT_WINDOW_MS};
      attempts.set(key, attempt);
    }
    attempt.count += 1;
    return attempt.count > MAX_FAILED_ATTEMPTS;
  }

  function signSession(tokenHash, expiresAt) {
    const payload = Buffer.from(JSON.stringify({tokenHash, expiresAt})).toString('base64url');
    const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
    return `${payload}.${signature}`;
  }

  function verifySession(value) {
    if (typeof value !== 'string' || value.length > 512) return null;
    const [payload, signature, extra] = value.split('.');
    if (!payload || !signature || extra) return null;

    const expectedSignature = crypto.createHmac('sha256', sessionSecret)
      .update(payload)
      .digest('base64url');
    if (!safeEqual(signature, expectedSignature)) return null;

    let session;
    try {
      session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!session || typeof session.tokenHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(session.tokenHash) ||
        !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now() ||
        !guestByTokenHash.has(session.tokenHash)) {
      return null;
    }
    return session;
  }

  return {
    replaceGuests,
    authenticate(req, token, pin) {
      const key = hashToken(`${req.socket.remoteAddress || 'unknown'}\0${token}`);
      const limited = attempts.get(key)?.count >= MAX_FAILED_ATTEMPTS;
      const guest = token.length <= 128 ? guestByToken.get(token) : null;
      const authenticated = !limited && guest && /^\d{4}$/.test(pin) &&
        safeEqual(pin, guest.last4_phone);

      if (!authenticated) {
        return {authenticated: false, rateLimited: limited || registerFailedAttempt(key)};
      }

      attempts.delete(key);
      return {authenticated: true, guest, tokenHash: hashToken(token)};
    },
    createSessionCookie(tokenHash, expiresAt) {
      return signSession(tokenHash, expiresAt);
    },
    getGuestByToken(token) {
      return guestByToken.get(token);
    },
    getGuestByTokenHash(tokenHash) {
      return guestByTokenHash.get(tokenHash);
    },
    hashToken,
    readSession(cookieHeader, cookieName = SESSION_COOKIE) {
      return verifySession(readCookie(cookieHeader, cookieName));
    }
  };
}

module.exports = {
  AUTH_ERROR,
  RELATIONSHIPS: [...RELATIONSHIPS],
  SESSION_COOKIE,
  SESSION_TTL_MS,
  createAuthService,
  validateGuests
};
