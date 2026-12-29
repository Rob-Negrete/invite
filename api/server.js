const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const QRCode = require('qrcode');
const {createTurnstileVerifier} = require('./auth/turnstile');
const {createEventDetails} = require('./event-details');
const {
  AUTH_ERROR,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  createAuthService
} = require('./auth/service');
const {createOtpService} = require('./auth/otp-service');
const {decryptEnvelopePayload, decryptPhone, encryptEnvelopePayload} = require('./crypto/phoneCrypto');
const {sendInvitationWhatsApp} = require('./auth/whatsapp');
const {createGuestRecord} = require('./guests/create-guest-record');
const {createInvertedOtpService} = require('./auth/inverted-otp-service');
const {
  extractIncomingMessages,
  extractMessageStatuses,
  verifyMetaSignature,
  verifyWebhookHandshake
} = require('./auth/meta-webhook');
const {createAppsScriptRsvpStore} = require('./rsvp/apps-script-rsvp');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const FRONTEND_ROOT = path.join(PROJECT_ROOT, 'frontend');
const DEFAULT_DATA_FILE = path.join(__dirname, 'data', 'guests.json');
const DEFAULT_RSVP_FILE = path.join(__dirname, 'data', 'rsvps.json');
const DEFAULT_AUTH_LOG = path.join(__dirname, 'data', 'auth-failures.jsonl');
const DEFAULT_CHECKIN_EVENTS_FILE = path.join(__dirname, 'data', 'checkin-events.json');
const ATTENDANCE_VALUES = new Set(['Sí, asistiré', 'No podré asistir']);
const MAX_BODY_BYTES = 4096;
const HOST_SESSION_COOKIE = 'xv_host_session';
const HOST_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const HOST_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_HOST_LOGIN_ATTEMPTS = 5;
const ADMIN_SESSION_COOKIE = 'xv_admin_session';
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_CHECKIN_PEOPLE = 51;

function isDeployedEnvironment() {
  return ['production', 'preview'].includes(process.env.NODE_ENV) ||
    Boolean(process.env.RENDER)
}

const ENVELOPE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  'Pragma': 'no-cache'
};
const envelopeRateLimits = new Map();

function isEnvelopeRateLimited(clientIp) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  let records = envelopeRateLimits.get(clientIp) || [];
  records = records.filter((timestamp) => now - timestamp < windowMs);
  if (records.length >= 15) {
    envelopeRateLimits.set(clientIp, records);
    return true;
  }
  records.push(now);
  envelopeRateLimits.set(clientIp, records);
  return false;
}
const STATIC_ALIASES = new Map([
  ['/', 'app/index-canva.html'],
  ['/index-canva.html', 'app/index-canva.html'],
  ['/host/check-in', 'app/host-check-in.html'],
  ['/host/check-in.html', 'app/host-check-in.html'],
  ['/admin', 'app/admin.html'],
  ['/admin.html', 'app/admin.html'],
  ['/index.html', 'archive/index.html'],
  ['/index2.html', 'archive/index2.html'],
  ['/index3.html', 'archive/index3.html'],
  ['/index4.html', 'archive/index4.html']
]);

async function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJsonFileAtomically(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), {recursive: true});
  const temporaryFile = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600});
  await fsp.rename(temporaryFile, filePath);
}

function getCookieValue(header, cookieName) {
  for (const part of (header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator >= 0 && part.slice(0, separator).trim() === cookieName) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function constantTimeStringEquals(value, expected) {
  const valueBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return valueBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(valueBytes, expectedBytes);
}

function createRoleSession(secret, role, expiresAt) {
  const payload = Buffer.from(JSON.stringify({role, expiresAt})).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function hasValidRoleSession(cookieHeader, secret, cookieName, role) {
  const sessionCookie = getCookieValue(cookieHeader, cookieName);
  if (typeof sessionCookie !== 'string' || sessionCookie.length > 512) return false;
  const [payload, signature, extra] = sessionCookie.split('.');
  if (!payload || !signature || extra) return false;

  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!constantTimeStringEquals(signature, expected)) return false;

  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session?.role === role &&
      Number.isSafeInteger(session.expiresAt) &&
      session.expiresAt > Date.now();
  } catch {
    return false;
  }
}

function createHostSession(secret, expiresAt) {
  return createRoleSession(secret, 'host', expiresAt);
}

function hasValidHostSession(cookieHeader, secret) {
  return hasValidRoleSession(cookieHeader, secret, HOST_SESSION_COOKIE, 'host');
}

function createAdminSession(secret, expiresAt) {
  return createRoleSession(secret, 'admin', expiresAt);
}

function hasValidAdminSession(cookieHeader, secret) {
  return hasValidRoleSession(cookieHeader, secret, ADMIN_SESSION_COOKIE, 'admin');
}

function isSameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function getAccessCounts(events) {
  return events.reduce((counts, event) => {
    if (event.action === 'scan') counts.scans += 1;
    if (event.action === 'entry') counts.checkedIn += event.people_count;
    if (event.action === 'reentry') counts.reentries += event.people_count;
    return counts;
  }, {scans: 0, checkedIn: 0, reentries: 0});
}

function createCheckinSummary(record, events) {
  const counts = getAccessCounts(events);
  const authorized = record.attendance === 'Sí, asistiré' ? record.companions + 1 : 0;
  return {
    guest: record.guest,
    attendance: record.attendance,
    companions: record.companions,
    authorized_count: authorized,
    checked_in_count: counts.checkedIn,
    remaining_count: Math.max(authorized - counts.checkedIn, 0),
    reentry_count: counts.reentries,
    scan_count: counts.scans,
    recent_events: events.slice(-10).reverse().map((event) => ({
      action: event.action,
      occurred_at: event.occurred_at,
      people_count: event.people_count
    }))
  };
}

async function readRequestJson(req) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    const error = new Error('Se requiere contenido JSON.');
    error.statusCode = 415;
    throw error;
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      const error = new Error('La solicitud es demasiado grande.');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('JSON inválido.');
    error.statusCode = 400;
    throw error;
  }
  if (!body || Array.isArray(body) || typeof body !== 'object') {
    const error = new Error('El cuerpo debe ser un objeto JSON.');
    error.statusCode = 400;
    throw error;
  }
  return body;
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  if (typeof rawProto !== 'string') return false;
  const clientProto = rawProto.split(',')[0].trim().toLowerCase();
  return clientProto === 'https';
}

function setSecurityHeaders(res, isHttps = false) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (isDeployedEnvironment() && isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function sendJson(res, statusCode, payload, headers = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(JSON.stringify(payload));
}

function mimeType(filePath) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.opus': 'audio/ogg',
    '.mp4': 'video/mp4'
  };
  return types[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function parseByteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value || '');
  if (!match || (!match[1] && !match[2])) return null;

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || start >= size || end < start) return null;
  return {start, end: Math.min(end, size - 1)};
}

async function serveStatic(req, res, pathname, staticRoot) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end('Solicitud inválida.');
    return;
  }

  const relativePath = STATIC_ALIASES.get(decodedPath) || decodedPath.replace(/^\/+/, '');
  const segments = relativePath.split(/[\\/]+/);
  const forbidden = segments.some((segment) =>
    !segment || segment.startsWith('.') ||
    ['api', 'test', 'tests', 'node_modules'].includes(segment.toLowerCase())
  ) || ['server.js', 'apps-script-rsvp.js', 'package.json', 'package-lock.json'].includes(relativePath.toLowerCase()) ||
    path.extname(relativePath).toLowerCase() === '.json';
  if (forbidden) {
    res.writeHead(404).end('No encontrado.');
    return;
  }

  const root = path.resolve(staticRoot);
  const filePath = path.resolve(root, relativePath);
  const relativeToRoot = path.relative(root, filePath);
  if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    res.writeHead(404).end('No encontrado.');
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    res.writeHead(404).end('No encontrado.');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404).end('No encontrado.');
    return;
  }

  const headers = {
    'Content-Type': mimeType(filePath),
    'Accept-Ranges': 'bytes',
    'Cache-Control': path.extname(filePath).toLowerCase() === '.html' ? 'no-cache' : 'public, max-age=3600'
  };
  let statusCode = 200;
  let start = 0;
  let end = stat.size - 1;
  if (req.headers.range) {
    const range = parseByteRange(req.headers.range, stat.size);
    if (!range) {
      res.writeHead(416, {'Content-Range': `bytes */${stat.size}`}).end();
      return;
    }
    ({start, end} = range);
    statusCode = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }

  headers['Content-Length'] = Math.max(0, end - start + 1);
  res.writeHead(statusCode, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath, {start, end}).pipe(res);
}

function createInvitationServer(options = {}) {
  const isDeployed = isDeployedEnvironment();
  const {event, calendar} = createEventDetails(options.eventEnvironment);
  const dataFile = options.dataFile || DEFAULT_DATA_FILE;
  const rsvpFile = options.rsvpFile || DEFAULT_RSVP_FILE;
  const authLog = options.authLog || DEFAULT_AUTH_LOG;
  const checkinEventsFile = options.checkinEventsFile || DEFAULT_CHECKIN_EVENTS_FILE;
  const staticRoot = options.staticRoot || FRONTEND_ROOT;
  const apiOnly = options.apiOnly ?? process.env.API_ONLY === 'true';
  const hostAccessCode = options.hostAccessCode ?? process.env.HOST_ACCESS_CODE ?? '';
  const adminAccessCode = options.adminAccessCode ?? process.env.ADMIN_ACCESS_CODE ?? '';
  const configuredPublicBaseUrl = options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? '';
  const invitationBaseUrl = options.invitationBaseUrl ??
    process.env.INVITATION_BASE_URL ??
    configuredPublicBaseUrl;
  if (typeof hostAccessCode !== 'string' ||
      (hostAccessCode && (hostAccessCode.length < 12 || hostAccessCode.length > 256))) {
    throw new Error('HOST_ACCESS_CODE must contain 12-256 characters.');
  }
  if (typeof adminAccessCode !== 'string' ||
      (adminAccessCode && (adminAccessCode.length < 12 || adminAccessCode.length > 256))) {
    throw new Error('ADMIN_ACCESS_CODE must contain 12-256 characters.');
  }
  if (configuredPublicBaseUrl) {
    let publicBaseUrl;
    try {
      publicBaseUrl = new URL(configuredPublicBaseUrl);
    } catch {
      throw new Error('PUBLIC_BASE_URL must be a valid URL.');
    }
    if (!['http:', 'https:'].includes(publicBaseUrl.protocol) ||
        (isDeployed && publicBaseUrl.protocol !== 'https:')) {
      throw new Error('PUBLIC_BASE_URL must use HTTPS in deployed environments.');
    }
  }
  const originToken = options.originToken ?? process.env.WORKER_ORIGIN_TOKEN ?? '';
  const turnstileSecret = options.turnstileSecret ?? process.env.TURNSTILE_SECRET ?? '';
  if (originToken && !/^[a-f0-9]{64}$/.test(originToken)) {
    throw new Error('WORKER_ORIGIN_TOKEN must contain 64 lowercase hexadecimal characters.');
  }
  if (turnstileSecret && !configuredPublicBaseUrl) {
    throw new Error('PUBLIC_BASE_URL is required when Turnstile is enabled.');
  }
  const verifyTurnstile = turnstileSecret
    ? createTurnstileVerifier(turnstileSecret, new URL(configuredPublicBaseUrl).hostname)
    : null;

  const gasRsvpUrl = options.gasRsvpUrl ?? process.env.GAS_RSVP_URL ?? '';
  const gasRsvpSecret = options.gasRsvpSecret ?? process.env.GAS_RSVP_SECRET ?? '';
  if (Boolean(gasRsvpUrl) !== Boolean(gasRsvpSecret)) {
    throw new Error('GAS_RSVP_URL and GAS_RSVP_SECRET must both be configured.');
  }
  const appsScriptRsvpStore = gasRsvpUrl
    ? createAppsScriptRsvpStore({url: gasRsvpUrl, secret: gasRsvpSecret})
    : null;
  const configuredSessionSecret = options.sessionSecret ?? process.env.SESSION_SECRET;
  const sessionSecret = configuredSessionSecret ??
    (isDeployed ? '' : crypto.randomBytes(32).toString('hex'));
  if (typeof sessionSecret !== 'string' || sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must contain at least 32 characters in deployed environments.');
  }
  const sendInvitation = options.sendInvitation || sendInvitationWhatsApp;
  const maxInvitationBatch = 50;
  const logger = options.logger || (appsScriptRsvpStore
    ? (event) => appsScriptRsvpStore.logEvent(event)
    : async (event) => {
      await fsp.mkdir(path.dirname(authLog), {recursive: true});
      await fsp.appendFile(authLog, `${JSON.stringify(event)}\n`, {encoding: 'utf8', mode: 0o600});
    });

  let currentGuests = [...(options.guests ?? JSON.parse(fs.readFileSync(dataFile, 'utf8')))];
  const authService = createAuthService(currentGuests, sessionSecret);
  const jwtSecret = process.env.JWT_SECRET || sessionSecret;
  const rawOtpMode = options.otpMode ?? process.env.OTP_MODE ?? '';
  const configuredOtpMode = typeof rawOtpMode === 'string' ? rawOtpMode.trim().toLowerCase() : '';
  if (configuredOtpMode && configuredOtpMode !== 'direct' && configuredOtpMode !== 'inverted') {
    throw new Error('OTP_MODE must be "direct" or "inverted".');
  }

  async function incrementActiveDevices(token, tokenVersion) {
    if (appsScriptRsvpStore) {
      const result = await appsScriptRsvpStore.incrementActiveDevices(token, tokenVersion);
      if (!result.ok) {
        return {
          ok: false,
          status: result.error === 'token_version_mismatch' ? 401 : 403,
          error: result.error === 'max_devices_reached'
            ? 'Se alcanzó el límite máximo de dispositivos activos.'
            : 'No se pudo validar el dispositivo.'
        };
      }
      const guest = authService.getGuestByToken(token);
      if (guest) guest.active_devices = result.active_devices;
      return {ok: true, active_devices: result.active_devices};
    }

    const guest = authService.getGuestByToken(token);
    if (!guest) return {ok: false, status: 404, error: 'Invitación no encontrada.'};
    const currentVersion = Number.isSafeInteger(guest.token_version) ? guest.token_version : 1;
    if (currentVersion !== Number(tokenVersion)) {
      return {ok: false, status: 401, error: 'La versión del token ya no es válida.'};
    }
    const currentDevices = Number.isSafeInteger(guest.active_devices) ? guest.active_devices : 0;
    if (currentDevices >= 3) {
      return {ok: false, status: 403, error: 'Se alcanzó el límite máximo de dispositivos activos.'};
    }
    guest.active_devices = currentDevices + 1;
    return {ok: true, active_devices: guest.active_devices};
  }

  const otpService = createOtpService({
    authService,
    jwtSecret,
    incrementActiveDevices,
    ...(options.sendOtp ? {sendOtp: options.sendOtp} : {})
  });
  const invertedOtpService = createInvertedOtpService({
    getGuests: () => currentGuests,
    jwtSecret
  });
  let rsvpWrites = Promise.resolve();
  let guestWrites = Promise.resolve();
  const hostLoginAttempts = new Map();
  const adminLoginAttempts = new Map();

  async function getRsvps() {
    const value = await readJsonFile(rsvpFile, {});
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      throw new Error('api/data/rsvps.json debe contener un objeto indexado por fingerprint.');
    }
    for (const [fingerprint, rsvp] of Object.entries(value)) {
      if (!/^[a-f0-9]{64}$/.test(fingerprint) ||
          !rsvp || typeof rsvp !== 'object' || Array.isArray(rsvp)) {
        throw new Error('api/data/rsvps.json contiene una confirmación inválida.');
      }
    }
    return value;
  }

  async function getRsvp(key) {
    if (appsScriptRsvpStore) return appsScriptRsvpStore.get(key);
    const rsvps = await getRsvps();
    return rsvps[key] || null;
  }

  async function getCheckinEvents() {
    const events = await readJsonFile(checkinEventsFile, []);
    if (!Array.isArray(events) || events.some((event) =>
      !event || typeof event !== 'object' || Array.isArray(event) ||
      typeof event.token_hash !== 'string' || !/^[a-f0-9]{64}$/.test(event.token_hash) ||
      !['scan', 'entry', 'reentry'].includes(event.action) ||
      typeof event.occurred_at !== 'string' ||
      !Number.isSafeInteger(event.people_count) || event.people_count < 0
    )) {
      throw new Error('api/data/checkin-events.json contains invalid check-in events.');
    }
    return events;
  }

  function saveRsvp(key, guestName, record) {
    const operation = rsvpWrites.then(async () => {
      if (appsScriptRsvpStore) {
        return appsScriptRsvpStore.save(key, guestName, record);
      }
      const rsvps = await getRsvps();
      if (Object.hasOwn(rsvps, key)) return false;
      rsvps[key] = {
        guest: guestName,
        ...record
      };
      await writeJsonFileAtomically(rsvpFile, rsvps);
      return true;
    });
    rsvpWrites = operation.catch(() => {});
    return operation;
  }

  function recordCheckinEvent(tokenHash, event) {
    const operation = rsvpWrites.then(async () => {
      if (appsScriptRsvpStore) {
        return appsScriptRsvpStore.recordCheckinEvent(tokenHash, event);
      }

      const rsvps = await getRsvps();
      const record = rsvps[tokenHash];
      if (!record) return {found: false};

      const events = await getCheckinEvents();
      const ticketEvents = events.filter((item) => item.token_hash === tokenHash);
      const current = createCheckinSummary(record, ticketEvents);
      if (event.action === 'entry') {
        if (record.attendance !== 'Sí, asistiré') {
          return {found: true, accepted: false, error: 'not_attending', ticket: current};
        }
        if (current.checked_in_count + event.people_count > current.authorized_count) {
          return {found: true, accepted: false, error: 'capacity_reached', ticket: current};
        }
      }
      if (event.action === 'reentry') {
        if (current.checked_in_count === 0) {
          return {found: true, accepted: false, error: 'no_previous_entry', ticket: current};
        }
        if (event.people_count > current.checked_in_count) {
          return {found: true, accepted: false, error: 'reentry_exceeds_entries', ticket: current};
        }
      }

      const storedEvent = {
        token_hash: tokenHash,
        action: event.action,
        occurred_at: new Date().toISOString(),
        people_count: event.people_count,
        operator: 'shared_code'
      };
      events.push(storedEvent);
      await writeJsonFileAtomically(checkinEventsFile, events);
      return {
        found: true,
        accepted: true,
        ticket: createCheckinSummary(record, [...ticketEvents, storedEvent])
      };
    });
    rsvpWrites = operation.catch(() => {});
    return operation;
  }

  function addGuestDetails(ticket, tokenHash) {
    const guest = authService.getGuestByTokenHash(tokenHash);
    return {
      ...ticket,
      relationship: guest?.relationship ?? null,
      table: guest?.table || null
    };
  }

  async function createCheckinQr(req, tokenHash) {
    if (isDeployed && !configuredPublicBaseUrl && !req.headers.origin) {
      throw new Error('PUBLIC_BASE_URL is required to generate deployed check-in QR codes.');
    }
    const origin = configuredPublicBaseUrl
      ? new URL(configuredPublicBaseUrl).origin
      : req.headers.origin
        ? new URL(req.headers.origin).origin
        : `${isDeployed ? 'https' : 'http'}://${req.headers.host || 'localhost'}`;
    const ticketUrl = new URL('/host/check-in', origin);
    ticketUrl.searchParams.set('ticket', tokenHash);
    return QRCode.toDataURL(ticketUrl.href, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 280
    });
  }

  function registerLoginFailure(attemptsMap, clientAddress) {
    const now = Date.now();
    for (const [address, attempt] of attemptsMap) {
      if (attempt.resetAt <= now) attemptsMap.delete(address);
    }
    let attempt = attemptsMap.get(clientAddress);
    if (!attempt || attempt.resetAt <= now) {
      attempt = {count: 0, resetAt: now + HOST_LOGIN_WINDOW_MS};
      attemptsMap.set(clientAddress, attempt);
    }
    attempt.count += 1;
    return attempt.count >= MAX_HOST_LOGIN_ATTEMPTS;
  }

  function registerHostLoginFailure(clientAddress) {
    return registerLoginFailure(hostLoginAttempts, clientAddress);
  }

  function registerAdminLoginFailure(clientAddress) {
    return registerLoginFailure(adminLoginAttempts, clientAddress);
  }

  function addGuest(record) {
    const operation = guestWrites.then(async () => {
      if (appsScriptRsvpStore) {
        const saved = await appsScriptRsvpStore.addGuest(record);
        if (!saved) return false;
      } else {
        const diskGuests = await readJsonFile(dataFile, []);
        if (!Array.isArray(diskGuests)) {
          throw new Error('api/data/guests.json debe contener un arreglo.');
        }
        if (diskGuests.some((item) => item?.token === record.token)) {
          return false;
        }
        diskGuests.push(record);
        await writeJsonFileAtomically(dataFile, diskGuests);
      }

      const nextGuests = [...currentGuests, record];
      authService.replaceGuests(nextGuests);
      currentGuests = nextGuests;
      return true;
    });
    guestWrites = operation.catch(() => {});
    return operation;
  }

  async function logAuthFailure(token, reason) {
    try {
      await logger({
        event: 'auth_failed',
        occurred_at: new Date().toISOString(),
        token_fingerprint: token ? authService.hashToken(token).slice(0, 16) : null,
        reason
      });
    } catch (err) {
      console.error('No se pudo registrar auth_failed:', err.message);
    }
  }

  const server = http.createServer(async (req, res) => {
    const isHttps = isHttpsRequest(req);
    setSecurityHeaders(res, isHttps);
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400).end('Solicitud inválida.');
      return;
    }

    try {
      if (url.pathname === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, {ok: true});
        return;
      }

      if (isDeployed && !isHttps) {
        sendJson(res, 403, {error: 'HTTPS requerido.'});
        return;
      }

      if (url.pathname === '/webhook') {
        if (req.method === 'GET') {
          const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN || process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';
          const handshake = verifyWebhookHandshake(url.searchParams, verifyToken);
          if (handshake.ok) {
            res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end(handshake.challenge);
            return;
          }
          sendJson(res, 403, {error: 'Webhook verification failed.'});
          return;
        }
        if (req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const rawBody = Buffer.concat(chunks);
          const appSecret = process.env.META_APP_SECRET || '';
          if (appSecret && !verifyMetaSignature(rawBody, req.headers['x-hub-signature-256'], appSecret)) {
            sendJson(res, 401, {error: 'Firma de webhook inválida.'});
            return;
          }
          let payload;
          try {
            payload = JSON.parse(rawBody.toString('utf8'));
          } catch {
            sendJson(res, 400, {error: 'JSON inválido.'});
            return;
          }
          const statuses = extractMessageStatuses(payload);
          for (const item of statuses) {
            const recipient = item.recipientLast4 ? `******${item.recipientLast4}` : 'unknown';
            if (item.status === 'failed' || item.errors.length > 0) {
              console.error(`[WhatsApp Webhook] status=${item.status} id=${item.id} recipient=${recipient} errors=${JSON.stringify(item.errors)}`);
            } else {
              console.log(`[WhatsApp Webhook] status=${item.status} id=${item.id} recipient=${recipient}`);
            }
          }
          const messages = extractIncomingMessages(payload);
          for (const msg of messages) {
            await invertedOtpService.handleIncomingMessage(msg);
          }
          sendJson(res, 200, {received: true});
          return;
        }
      }

      if (url.pathname === '/api/webhooks/whatsapp') {
        if (req.method === 'GET') {
          const mode = url.searchParams.get('hub.mode');
          const verifyToken = url.searchParams.get('hub.verify_token');
          const challenge = url.searchParams.get('hub.challenge');
          const expectedToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';
          if (mode === 'subscribe' && expectedToken && verifyToken === expectedToken && challenge) {
            res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end(challenge);
            return;
          }
          sendJson(res, 403, {error: 'Webhook verification failed.'});
          return;
        }
        if (req.method === 'POST') {
          const body = await readRequestJson(req);
          const statuses = extractMessageStatuses(body);
          for (const item of statuses) {
            const recipient = item.recipientLast4 ? `******${item.recipientLast4}` : 'unknown';
            if (item.status === 'failed' || item.errors.length > 0) {
              console.error(`[WhatsApp Webhook] status=${item.status} id=${item.id} recipient=${recipient} errors=${JSON.stringify(item.errors)}`);
            } else {
              console.log(`[WhatsApp Webhook] status=${item.status} id=${item.id} recipient=${recipient}`);
            }
          }
          const entries = Array.isArray(body.entry) ? body.entry : [];
          for (const entry of entries) {
            const changes = Array.isArray(entry.changes) ? entry.changes : [];
            for (const change of changes) {
              const messages = Array.isArray(change?.value?.messages) ? change.value.messages : [];
              for (const msg of messages) {
                console.log(`[WhatsApp Webhook] message type=${msg.type} id=${msg.id}`);
              }
            }
          }
          sendJson(res, 200, {received: true});
          return;
        }
      }

      if (originToken && (url.pathname === '/api' || url.pathname.startsWith('/api/'))) {
        const supplied = req.headers['x-worker-origin-token'];
        if (typeof supplied !== 'string' || !constantTimeStringEquals(supplied, originToken)) {
          sendJson(res, 403, {error: 'Acceso no autorizado.'});
          return;
        }
      }

      const isPrelaunchLockedRoute = url.pathname === '/api/envelope' ||
        url.pathname === '/api/auth' ||
        url.pathname.startsWith('/api/auth/') ||
        url.pathname === '/api/invitation' ||
        url.pathname === '/api/event' ||
        url.pathname === '/api/event/calendar' ||
        url.pathname === '/api/rsvp' ||
        url.pathname.startsWith('/api/otp/');
      if (process.env.INVITATION_PUBLIC === 'false' && isPrelaunchLockedRoute) {
        const previewKey = req.headers['x-preview-key'];
        const expectedPreviewKey = process.env.PREVIEW_ACCESS_KEY;
        if (typeof previewKey !== 'string' ||
            typeof expectedPreviewKey !== 'string' ||
            !expectedPreviewKey ||
            !constantTimeStringEquals(previewKey, expectedPreviewKey)) {
          sendJson(res, 503, {error: 'Invitación aún no disponible'});
          return;
        }
      }

      const guestAuth = otpService.requireGuestAuth(req) || authService.readSession(req.headers.cookie);
      if (req.method === 'GET' && (url.pathname === '/api/event' || url.pathname === '/api/event/calendar') &&
          !guestAuth) {
        sendJson(res, 401, {error: 'Abre la invitación para consultar el evento.'});
        return;
      }

      if (url.pathname === '/api/invitation' && req.method === 'GET') {
        const auth = otpService.requireGuestAuth(req);
        if (!auth) {
          sendJson(res, 401, {error: 'Sesión inválida o revocada.'});
          return;
        }
        const rsvp = await getRsvp(auth.tokenHash);
        const confirmed = Boolean(rsvp);
        const checkinQr = rsvp?.attendance === 'Sí, asistiré'
          ? await createCheckinQr(req, auth.tokenHash)
          : null;
        sendJson(res, 200, {
          guest: {
            guest: auth.guest.guest,
            max_companions: auth.guest.max_companions,
            type: auth.guest.type
          },
          confirmed,
          ...(checkinQr ? {checkin_qr: checkinQr, party_size: rsvp.companions + 1} : {})
        });
        return;
      }

      if (url.pathname === '/api/event' && req.method === 'GET') {
        const ceremonies = await Promise.all(event.ceremonies.map(async (ceremony) => ({
          ...ceremony,
          maps_qr: ceremony.maps_url
            ? await QRCode.toDataURL(ceremony.maps_url, {errorCorrectionLevel: 'M', margin: 4, width: 280})
            : ''
        })));
        sendJson(res, 200, {...event, ceremonies});
        return;
      }

      if (url.pathname === '/api/event/calendar' && req.method === 'GET' && event.calendar_available) {
        res.writeHead(200, {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'attachment; filename="lorelai-xv.ics"',
          'Cache-Control': 'no-store'
        });
        res.end(calendar());
        return;
      }

      if (url.pathname === '/api/otp/session' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const body = await readRequestJson(req);
        const hasTurnstileCookie = Boolean(authService.readSession(req.headers.cookie, 'xv_turnstile_verified'));
        if (verifyTurnstile && !hasTurnstileCookie && !await verifyTurnstile(body.turnstileToken)) {
          sendJson(res, 403, {error: 'Completa la verificación de seguridad e inténtalo de nuevo.'});
          return;
        }
        const session = invertedOtpService.createSession(body.token);
        const secureCookie = isDeployed ? '; Secure' : '';
        const turnstileTtlSeconds = 7 * 24 * 60 * 60;
        const turnstileCookie = authService.createSessionCookie(
          authService.hashToken(session.challengeId),
          Date.now() + turnstileTtlSeconds * 1000
        );
        sendJson(res, 200, session, {
          'Set-Cookie': `xv_turnstile_verified=${turnstileCookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${turnstileTtlSeconds}${secureCookie}`
        });
        return;
      }

      if (url.pathname === '/api/otp/verify' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const body = await readRequestJson(req);
        const result = invertedOtpService.verifyOtp(body.challengeId, body.otp);
        if (!result.ok) {
          sendJson(res, result.status, {error: result.error});
          return;
        }
        const {guest, tokenHash, accessToken} = result;
        const rsvp = await getRsvp(tokenHash);
        const confirmed = Boolean(rsvp);
        const checkinQr = rsvp?.attendance === 'Sí, asistiré'
          ? await createCheckinQr(req, tokenHash)
          : null;
        sendJson(res, 200, {
          accessToken,
          guest: {
            guest: guest.guest,
            max_companions: guest.max_companions,
            type: guest.type
          },
          confirmed,
          ...(checkinQr ? {checkin_qr: checkinQr, party_size: rsvp.companions + 1} : {})
        });
        return;
      }

      if (url.pathname === '/api/auth/mode' && req.method === 'GET') {
        sendJson(res, 200, {mode: configuredOtpMode || null});
        return;
      }

      if (url.pathname === '/api/envelope' && req.method === 'POST') {
        const clientIp = req.socket.remoteAddress || 'unknown';
        if (isEnvelopeRateLimited(clientIp)) {
          sendJson(res, 429, {error: 'Demasiadas solicitudes.'}, ENVELOPE_HEADERS);
          return;
        }

        const expectedApiKey = options.apiKey ?? process.env.API_KEY ?? '';
        if (expectedApiKey) {
          const apiKeyHeader = req.headers['x-api-key'];
          if (typeof apiKeyHeader !== 'string' || !constantTimeStringEquals(apiKeyHeader, expectedApiKey)) {
            sendJson(res, 401, {error: 'No autorizado.'}, ENVELOPE_HEADERS);
            return;
          }
        }

        let body;
        try {
          body = await readRequestJson(req);
        } catch {
          sendJson(res, 400, {error: 'Solicitud inválida.'}, ENVELOPE_HEADERS);
          return;
        }

        const {envelopeToken} = body || {};
        if (typeof envelopeToken !== 'string' || !envelopeToken || envelopeToken.length > 512) {
          sendJson(res, 400, {error: 'Solicitud inválida.'}, ENVELOPE_HEADERS);
          return;
        }

        try {
          const payload = decryptEnvelopePayload(envelopeToken);
          sendJson(res, 200, {displayName: payload.n}, ENVELOPE_HEADERS);
        } catch {
          sendJson(res, 400, {error: 'Solicitud inválida.'}, ENVELOPE_HEADERS);
        }
        return;
      }

      if (url.pathname === '/api/auth/request-otp' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const body = await readRequestJson(req);
        const {envelopeToken, token, turnstileToken} = body || {};
        const hasTurnstileCookie = Boolean(authService.readSession(req.headers.cookie, 'xv_turnstile_verified'));
        if (verifyTurnstile && !hasTurnstileCookie && !await verifyTurnstile(turnstileToken)) {
          sendJson(res, 403, {error: 'Completa la verificación de seguridad e inténtalo de nuevo.'});
          return;
        }
        const inputToken = envelopeToken || token || '';
        const result = await otpService.requestOtp(req, {envelopeToken, token: inputToken});
        if (!result.ok) {
          await logAuthFailure(typeof inputToken === 'string' ? inputToken : '', 'otp_request_failed');
          sendJson(res, result.status, {error: result.error});
          return;
        }
        const secureCookie = isDeployed ? '; Secure' : '';
        const turnstileTtlSeconds = 7 * 24 * 60 * 60;
        const turnstileCookie = authService.createSessionCookie(
          authService.hashToken(typeof inputToken === 'string' ? inputToken : 'otp_session'),
          Date.now() + turnstileTtlSeconds * 1000
        );
        sendJson(res, 200, {
          challengeToken: result.challengeToken,
          maskedPhone: result.maskedPhone
        }, {
          'Set-Cookie': `xv_turnstile_verified=${turnstileCookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${turnstileTtlSeconds}${secureCookie}`
        });
        return;
      }

      if (url.pathname === '/api/auth/verify-otp' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const body = await readRequestJson(req);
        const code = typeof body.code === 'string' ? body.code : '';
        const challengeToken = typeof body.challengeToken === 'string' ? body.challengeToken : '';
        const result = await otpService.verifyOtp(req, code, challengeToken);
        if (!result.ok) {
          sendJson(res, result.status, {error: result.error});
          return;
        }
        const {guest, tokenHash, sessionToken, accessToken} = result;
        const rsvp = await getRsvp(tokenHash);
        const confirmed = Boolean(rsvp);
        const checkinQr = rsvp?.attendance === 'Sí, asistiré'
          ? await createCheckinQr(req, tokenHash)
          : null;
        sendJson(res, 200, {
          sessionToken: sessionToken || accessToken,
          accessToken,
          guest: {
            guest: guest.guest,
            max_companions: guest.max_companions,
            type: guest.type
          },
          confirmed,
          ...(checkinQr ? {checkin_qr: checkinQr, party_size: rsvp.companions + 1} : {})
        });
        return;
      }

      if (url.pathname === '/api/auth' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const body = await readRequestJson(req);
        const token = typeof body.token === 'string' ? body.token : '';
        const pin = typeof body.pin === 'string' ? body.pin : '';
        if (verifyTurnstile && !await verifyTurnstile(body.turnstileToken)) {
          sendJson(res, 403, {error: 'Completa la verificación de seguridad e inténtalo de nuevo.'});
          return;
        }
        const authentication = authService.authenticate(req, token, pin);

        if (!authentication.authenticated) {
          const rateLimited = authentication.rateLimited;
          await logAuthFailure(token, rateLimited ? 'rate_limited_or_invalid_credentials' : 'invalid_credentials');
          sendJson(res, rateLimited ? 429 : 401, {error: AUTH_ERROR});
          return;
        }

        const {guest, tokenHash} = authentication;
        const rsvp = await getRsvp(tokenHash);
        const confirmed = Boolean(rsvp);
        const checkinQr = rsvp?.attendance === 'Sí, asistiré'
          ? await createCheckinQr(req, tokenHash)
          : null;
        const expiresAt = Date.now() + SESSION_TTL_MS;
        const sessionCookie = authService.createSessionCookie(tokenHash, expiresAt);
        const secureCookie = isDeployed ? '; Secure' : '';
        sendJson(res, 200, {
          guest: {
            guest: guest.guest,
            max_companions: guest.max_companions,
            type: guest.type
          },
          confirmed,
          ...(checkinQr ? {checkin_qr: checkinQr, party_size: rsvp.companions + 1} : {})
        }, {
          'Set-Cookie': `${SESSION_COOKIE}=${sessionCookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secureCookie}`
        });
        return;
      }

      if (url.pathname === '/api/rsvp' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const session = otpService.requireGuestAuth(req) || authService.readSession(req.headers.cookie);
        if (!session) {
          sendJson(res, 401, {error: 'La sesión expiró. Vuelve a abrir la invitación.'});
          return;
        }
        const guest = authService.getGuestByTokenHash(session.tokenHash);
        if (!guest) {
          sendJson(res, 401, {error: 'La sesión expiró. Vuelve a abrir la invitación.'});
          return;
        }
        const body = await readRequestJson(req);
        const attendance = body.attendance;
        const companions = body.companions === undefined ? 0 : body.companions;
        const maxCompanions = guest.type === 'INDIVIDUAL' ? 0 : guest.max_companions;
        if (!ATTENDANCE_VALUES.has(attendance) ||
            !Number.isSafeInteger(companions) ||
            companions < 0 || companions > maxCompanions ||
            (attendance === 'No podré asistir' && companions !== 0)) {
          sendJson(res, 400, {error: 'La respuesta o el número de acompañantes no es válido.'});
          return;
        }

        const checkinQr = attendance === 'Sí, asistiré'
          ? await createCheckinQr(req, session.tokenHash)
          : null;
        const saved = await saveRsvp(session.tokenHash, guest.guest, {
          attendance,
          companions,
          submitted_at: new Date().toISOString()
        });
        if (!saved) {
          sendJson(res, 409, {error: 'Tu asistencia ya fue confirmada previamente, gracias por acompañarme.'});
          return;
        }
        sendJson(res, 201, {
          ok: true,
          ...(checkinQr ? {checkin_qr: checkinQr, party_size: companions + 1} : {})
        });
        return;
      }

      if (url.pathname === '/api/admin/session' && req.method === 'GET') {
        sendJson(res, 200, {
          authenticated: hasValidAdminSession(req.headers.cookie, sessionSecret)
        });
        return;
      }

      if (url.pathname === '/api/admin/login' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        if (!adminAccessCode) {
          sendJson(res, 503, {error: 'El acceso de administración no está configurado.'});
          return;
        }
        const body = await readRequestJson(req);
        const clientAddress = req.socket.remoteAddress || 'unknown';
        const priorAttempt = adminLoginAttempts.get(clientAddress);
        if (priorAttempt?.count >= MAX_HOST_LOGIN_ATTEMPTS &&
            priorAttempt.resetAt > Date.now()) {
          sendJson(res, 429, {error: 'Demasiados intentos. Intenta de nuevo más tarde.'});
          return;
        }
        const code = typeof body.code === 'string' ? body.code : '';
        if (!constantTimeStringEquals(code, adminAccessCode)) {
          const rateLimited = registerAdminLoginFailure(clientAddress);
          sendJson(res, rateLimited ? 429 : 401, {
            error: rateLimited
              ? 'Demasiados intentos. Intenta de nuevo más tarde.'
              : 'Código de acceso incorrecto.'
          });
          return;
        }
        adminLoginAttempts.delete(clientAddress);
        const expiresAt = Date.now() + ADMIN_SESSION_TTL_MS;
        const signedSession = createAdminSession(sessionSecret, expiresAt);
        const secureCookie = isDeployed ? '; Secure' : '';
        sendJson(res, 200, {ok: true}, {
          'Set-Cookie': `${ADMIN_SESSION_COOKIE}=${signedSession}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ADMIN_SESSION_TTL_MS / 1000}${secureCookie}`
        });
        return;
      }

      if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const secureCookie = isDeployed ? '; Secure' : '';
        sendJson(res, 200, {ok: true}, {
          'Set-Cookie': `${ADMIN_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie}`
        });
        return;
      }

      if (url.pathname === '/api/admin/invitations/send' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        if (!hasValidAdminSession(req.headers.cookie, sessionSecret)) {
          sendJson(res, 401, {error: 'Inicia sesión para enviar invitaciones.'});
          return;
        }
        const body = await readRequestJson(req);
        const rawTokens = Array.isArray(body.tokens) ? body.tokens : [];
        const tokens = [...new Set(rawTokens.filter((token) => typeof token === 'string' && token.trim()))];
        if (tokens.length === 0) {
          sendJson(res, 400, {error: 'Selecciona al menos un invitado.'});
          return;
        }
        if (tokens.length > maxInvitationBatch) {
          sendJson(res, 400, {error: `Máximo ${maxInvitationBatch} invitaciones por envío.`});
          return;
        }

        const results = [];
        let sent = 0;
        let failed = 0;
        for (const token of tokens) {
          const guest = authService.getGuestByToken(token);
          if (!guest) {
            failed += 1;
            results.push({token, status: 'error', error: 'Invitado no encontrado.'});
            continue;
          }
          if (!guest.encrypted_phone) {
            failed += 1;
            results.push({token, guest: guest.guest, status: 'error', error: 'No tiene teléfono cifrado.'});
            continue;
          }

          let plainPhone;
          let envelopeToken = '';
          try {
            plainPhone = decryptPhone(guest.encrypted_phone);
            if (guest.invitation_url) {
              envelopeToken = new URL(guest.invitation_url).hash.slice(1);
            }
            if (!envelopeToken) {
              envelopeToken = encryptEnvelopePayload({t: guest.token, n: guest.guest});
            }
            const sendResult = await sendInvitation(plainPhone, guest.guest, envelopeToken);
            const messageId = sendResult?.messages?.[0]?.id || null;
            if (messageId) {
              console.log(`[WhatsApp Invitation] accepted id=${messageId}`);
            }
            sent += 1;
            results.push({
              token,
              guest: guest.guest,
              status: 'sent',
              ...(messageId ? {messageId} : {}),
              ...(sendResult?.mock ? {mock: true} : {})
            });
          } catch (error) {
            failed += 1;
            results.push({
              token,
              guest: guest.guest,
              status: 'error',
              error: error.message || 'Error al enviar por WhatsApp.'
            });
          }
        }

        sendJson(res, 200, {ok: true, sent, failed, results});
        return;
      }

      if (url.pathname === '/api/admin/guests' && req.method === 'GET') {
        if (!hasValidAdminSession(req.headers.cookie, sessionSecret)) {
          sendJson(res, 401, {error: 'Inicia sesión para administrar invitados.'});
          return;
        }
        const statusFilter = (url.searchParams.get('status') || 'all').trim().toLowerCase();
        if (!['all', 'accepted', 'declined', 'pending'].includes(statusFilter)) {
          sendJson(res, 400, {error: 'Filtro de estado no válido.'});
          return;
        }
        const rsvpByHash = new Map();
        if (appsScriptRsvpStore) {
          const allRsvps = await appsScriptRsvpStore.getAllRsvps();
          for (const item of allRsvps) {
            if (item && typeof item.token_hash === 'string') {
              rsvpByHash.set(item.token_hash, item);
            }
          }
        } else {
          const rsvps = await getRsvps();
          for (const [tokenHash, record] of Object.entries(rsvps)) {
            rsvpByHash.set(tokenHash, record);
          }
        }

        const summary = {
          total: currentGuests.length,
          accepted: 0,
          declined: 0,
          pending: 0,
          confirmed_people: 0
        };
        const items = currentGuests.map((guest) => {
          const tokenHash = authService.hashToken(guest.token);
          const rsvp = rsvpByHash.get(tokenHash) || null;
          let rsvpStatus = 'pending';
          if (rsvp?.attendance === 'Sí, asistiré') {
            rsvpStatus = 'accepted';
            summary.accepted += 1;
            summary.confirmed_people += 1 + (Number(rsvp.companions) || 0);
          } else if (rsvp?.attendance === 'No podré asistir') {
            rsvpStatus = 'declined';
            summary.declined += 1;
          } else {
            summary.pending += 1;
          }
          return {
            token: guest.token,
            guest: guest.guest,
            max_companions: guest.max_companions,
            relationship: guest.relationship,
            table: guest.table || '',
            last4_phone: guest.last4_phone,
            type: guest.type,
            invitation_url: guest.invitation_url || '',
            rsvp_status: rsvpStatus,
            rsvp: rsvp
              ? {
                attendance: rsvp.attendance,
                companions: Number(rsvp.companions) || 0,
                submitted_at: rsvp.submitted_at
              }
              : null
          };
        });

        const filtered = statusFilter === 'all'
          ? items
          : items.filter((item) => item.rsvp_status === statusFilter);
        sendJson(res, 200, {ok: true, summary, guests: filtered});
        return;
      }

      if (url.pathname === '/api/admin/guests' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        if (!hasValidAdminSession(req.headers.cookie, sessionSecret)) {
          sendJson(res, 401, {error: 'Inicia sesión para administrar invitados.'});
          return;
        }
        const baseUrl = invitationBaseUrl ||
          `${isDeployed ? 'https' : 'http'}://${req.headers.host || 'localhost'}`;
        if (!process.env.PHONE_ENCRYPTION_KEY || process.env.PHONE_ENCRYPTION_KEY.length !== 64) {
          sendJson(res, 503, {error: 'El cifrado de teléfonos no está configurado en el servidor.'});
          return;
        }
        const body = await readRequestJson(req);
        let created;
        try {
          created = createGuestRecord(body, {invitationBaseUrl: baseUrl});
        } catch (error) {
          sendJson(res, 400, {error: error.message});
          return;
        }
        const {record} = created;
        const saved = await addGuest(record);
        if (!saved) {
          sendJson(res, 409, {error: 'Ya existe un invitado registrado con ese token.'});
          return;
        }
        sendJson(res, 201, {
          ok: true,
          guest: {
            token: record.token,
            guest: record.guest,
            max_companions: record.max_companions,
            relationship: record.relationship,
            table: record.table,
            last4_phone: record.last4_phone,
            type: record.type,
            invitation_url: record.invitation_url
          }
        });
        return;
      }

      if (url.pathname === '/api/host/session' && req.method === 'GET') {
        sendJson(res, 200, {
          authenticated: hasValidHostSession(req.headers.cookie, sessionSecret)
        });
        return;
      }

      if (url.pathname === '/api/host/login' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        if (!hostAccessCode) {
          sendJson(res, 503, {error: 'El acceso de hostess no está configurado.'});
          return;
        }
        const body = await readRequestJson(req);
        const clientAddress = req.socket.remoteAddress || 'unknown';
        const priorAttempt = hostLoginAttempts.get(clientAddress);
        if (priorAttempt?.count >= MAX_HOST_LOGIN_ATTEMPTS &&
            priorAttempt.resetAt > Date.now()) {
          sendJson(res, 429, {error: 'Demasiados intentos. Intenta de nuevo más tarde.'});
          return;
        }
        const code = typeof body.code === 'string' ? body.code : '';
        if (!constantTimeStringEquals(code, hostAccessCode)) {
          const rateLimited = registerHostLoginFailure(clientAddress);
          sendJson(res, rateLimited ? 429 : 401, {
            error: rateLimited
              ? 'Demasiados intentos. Intenta de nuevo más tarde.'
              : 'Código de acceso incorrecto.'
          });
          return;
        }
        hostLoginAttempts.delete(clientAddress);
        const expiresAt = Date.now() + HOST_SESSION_TTL_MS;
        const signedSession = createHostSession(sessionSecret, expiresAt);
        const secureCookie = isDeployed ? '; Secure' : '';
        sendJson(res, 200, {ok: true}, {
          'Set-Cookie': `${HOST_SESSION_COOKIE}=${signedSession}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${HOST_SESSION_TTL_MS / 1000}${secureCookie}`
        });
        return;
      }

      if (url.pathname === '/api/host/logout' && req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        const secureCookie = isDeployed ? '; Secure' : '';
        sendJson(res, 200, {ok: true}, {
          'Set-Cookie': `${HOST_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie}`
        });
        return;
      }

      if ((url.pathname === '/api/host/ticket' || url.pathname === '/api/host/check-in') &&
          req.method === 'POST') {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, {error: 'Origen no permitido.'});
          return;
        }
        if (!hasValidHostSession(req.headers.cookie, sessionSecret)) {
          sendJson(res, 401, {error: 'Inicia sesión para usar el control de acceso.'});
          return;
        }
        const body = await readRequestJson(req);
        const tokenHash = typeof body.token_fingerprint === 'string' ? body.token_fingerprint : '';
        if (!/^[a-f0-9]{64}$/.test(tokenHash)) {
          sendJson(res, 400, {error: 'El código QR no es válido.'});
          return;
        }

        if (url.pathname === '/api/host/ticket') {
          const result = await recordCheckinEvent(tokenHash, {action: 'scan', people_count: 0});
          if (!result.found) {
            sendJson(res, 404, {error: 'No se encontró una confirmación para este código.'});
            return;
          }
          sendJson(res, 200, {ticket: addGuestDetails(result.ticket, tokenHash)});
          return;
        }

        const action = body.action;
        const peopleCount = body.people_count;
        if (!['entry', 'reentry'].includes(action) ||
            !Number.isSafeInteger(peopleCount) ||
            peopleCount < 1 || peopleCount > MAX_CHECKIN_PEOPLE) {
          sendJson(res, 400, {error: 'La cantidad de personas no es válida.'});
          return;
        }
        const result = await recordCheckinEvent(tokenHash, {
          action,
          people_count: peopleCount
        });
        if (!result.found) {
          sendJson(res, 404, {error: 'No se encontró una confirmación para este código.'});
          return;
        }
        if (!result.accepted) {
          const errors = {
            capacity_reached: 'El cupo autorizado ya fue registrado. Si es un reingreso, regístralo como tal.',
            no_previous_entry: 'No hay una entrada anterior registrada para este reingreso.',
            reentry_exceeds_entries: 'El reingreso no puede superar el número de personas que ya registraron entrada.',
            not_attending: 'Esta invitación no tiene una asistencia confirmada.'
          };
          const error = errors[result.error] || 'No se pudo registrar el movimiento.';
          sendJson(res, 409, {error, ticket: addGuestDetails(result.ticket, tokenHash)});
          return;
        }
        sendJson(res, 200, {ticket: addGuestDetails(result.ticket, tokenHash)});
        return;
      }

      if (apiOnly || url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        sendJson(res, 404, {error: 'No encontrado.'});
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {Allow: 'GET, HEAD'}).end('Método no permitido.');
        return;
      }
      await serveStatic(req, res, url.pathname, staticRoot);
    } catch (error) {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      if (error.statusCode) {
        sendJson(res, error.statusCode, {error: error.message});
        return;
      }
      console.error('Error procesando la solicitud:', error);
      sendJson(res, 500, {error: 'No se pudo completar la solicitud.'});
    }
  });

  if (options.loadGuests) {
    let timer;
    let closed = false;
    const scheduleRefresh = () => {
      timer = setTimeout(async () => {
        try {
          const refreshed = await options.loadGuests();
          authService.replaceGuests(refreshed);
          currentGuests = [...refreshed];
        } catch {
          console.error('No se pudo actualizar el padrón desde Google Sheets. Se conserva la última versión válida.');
        } finally {
          if (!closed) scheduleRefresh();
        }
      }, options.guestRefreshMs ?? 60000);
      timer.unref();
    };
    server.on('listening', scheduleRefresh);
    server.on('close', () => {
      closed = true;
      clearTimeout(timer);
    });
  }

  return server;
}

async function createProductionServer() {
  const gasRsvpUrl = process.env.GAS_RSVP_URL;
  const gasRsvpSecret = process.env.GAS_RSVP_SECRET;
  if (!gasRsvpUrl || !gasRsvpSecret) {
    throw new Error('GAS_RSVP_URL and GAS_RSVP_SECRET are required in deployed environments.');
  }

  const store = createAppsScriptRsvpStore({url: gasRsvpUrl, secret: gasRsvpSecret});
  const loadGuests = () => store.getGuests();
  return createInvitationServer({gasRsvpUrl, gasRsvpSecret, guests: await loadGuests(), loadGuests});
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8000);
  const host = process.env.HOST || '0.0.0.0';
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT debe ser un puerto válido.');
  }
  const start = isDeployedEnvironment() ? createProductionServer : createInvitationServer;
  Promise.resolve().then(() => start()).then((server) => {
    server.listen(port, host, () => {
      const address = server.address();
      const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
      const entryPath = process.env.API_ONLY === 'true' ? '/api/health' : '/index-canva.html';
      console.log(`Servidor disponible en http://${displayHost}:${address.port}${entryPath}`);
    });
  }).catch((error) => {
    console.error('No se pudo iniciar la API:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  createInvitationServer
};