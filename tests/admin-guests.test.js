const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {afterEach, beforeEach, test} = require('node:test');
const {createGuestRecord} = require('../api/guests/create-guest-record');
const {decryptEnvelopePayload, decryptPhone, encryptPhone} = require('../api/crypto/phoneCrypto');
const {createInvitationServer} = require('../api/server');

const ROOT = path.resolve(__dirname, '..');
const FRONTEND_ROOT = path.join(ROOT, 'frontend');
const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const ADMIN_CODE = 'test-admin-access-code';
const HOST_CODE = 'test-host-access-code';
const GAS_SECRET = 'g'.repeat(40);

let previousKey;
let tempDirs = [];
let servers = [];

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function createTempFiles() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xv-admin-test-'));
  tempDirs.push(dir);
  const dataFile = path.join(dir, 'guests.json');
  const rsvpFile = path.join(dir, 'rsvps.json');
  const authLog = path.join(dir, 'auth-failures.jsonl');
  const checkinEventsFile = path.join(dir, 'checkin-events.json');
  await fs.writeFile(dataFile, '[]');
  await fs.writeFile(rsvpFile, '{}');
  await fs.writeFile(checkinEventsFile, '[]');
  return {dir, dataFile, rsvpFile, authLog, checkinEventsFile};
}

async function postJson(url, body, cookie) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? {Cookie: cookie} : {})
    },
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  previousKey = process.env.PHONE_ENCRYPTION_KEY;
  process.env.PHONE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
});

afterEach(async () => {
  if (previousKey === undefined) {
    delete process.env.PHONE_ENCRYPTION_KEY;
  } else {
    process.env.PHONE_ENCRYPTION_KEY = previousKey;
  }
  while (servers.length) {
    await close(servers.pop());
  }
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop(), {recursive: true, force: true});
  }
});

test('createGuestRecord normalizes phone, encrypts payload, and builds invitation URL', () => {
  const {record, normalizedPhone} = createGuestRecord({
    guest: 'Familia Demo',
    phone: '55 1234 5678',
    max_companions: 3,
    relationship: 'relatives',
    table: 'B2'
  }, {
    invitationBaseUrl: 'https://invite.example.com/'
  });

  assert.equal(normalizedPhone, '+5215512345678');
  assert.equal(record.guest, 'Familia Demo');
  assert.equal(record.max_companions, 3);
  assert.equal(record.relationship, 'RELATIVES');
  assert.equal(record.table, 'B2');
  assert.equal(record.last4_phone, '5678');
  assert.equal(record.type, 'SHARED');
  assert.equal(record.active_devices, 0);
  assert.equal(record.token_version, 1);
  assert.equal(decryptPhone(record.encrypted_phone), '+5215512345678');

  assert.match(record.invitation_url, /^https:\/\/invite\.example\.com\/#.+/);
  const envelopeToken = new URL(record.invitation_url).hash.slice(1);
  assert.deepEqual(decryptEnvelopePayload(envelopeToken), {
    t: record.token,
    n: 'Familia Demo'
  });
});

test('admin routes enforce separate auth and persist new guests locally', async () => {
  const files = await createTempFiles();
  const server = createInvitationServer({
    ...files,
    adminAccessCode: ADMIN_CODE,
    hostAccessCode: HOST_CODE,
    invitationBaseUrl: 'https://invite.example.com',
    eventEnvironment: {},
    staticRoot: FRONTEND_ROOT
  });
  await listen(server);
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Static admin page is served
  const pageRes = await fetch(`${baseUrl}/admin`);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /Administración de invitados/);

  // Unauthenticated creation is rejected
  const unauthRes = await postJson(`${baseUrl}/api/admin/guests`, {
    guest: 'Invitado Sin Sesion',
    phone: '5511112222',
    max_companions: 0,
    relationship: 'FRIEND',
    table: 'C1'
  });
  assert.equal(unauthRes.status, 401);

  // Host code cannot log in as admin
  const wrongCodeRes = await postJson(`${baseUrl}/api/admin/login`, {code: HOST_CODE});
  assert.equal(wrongCodeRes.status, 401);

  // Valid admin login sets HttpOnly cookie
  const loginRes = await postJson(`${baseUrl}/api/admin/login`, {code: ADMIN_CODE});
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /xv_admin_session=/);
  assert.match(setCookie, /HttpOnly/);
  const adminCookie = setCookie.split(';')[0];

  const sessionRes = await fetch(`${baseUrl}/api/admin/session`, {headers: {Cookie: adminCookie}});
  assert.deepEqual(await sessionRes.json(), {authenticated: true});

  // Create guest
  const createRes = await postJson(`${baseUrl}/api/admin/guests`, {
    guest: 'Invitado Local',
    phone: '55 9876 5432',
    max_companions: 2,
    relationship: 'FAMILY_FRIEND',
    table: 'A4'
  }, adminCookie);
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.equal(created.guest.guest, 'Invitado Local');
  assert.equal(created.guest.last4_phone, '5432');
  assert.equal(created.guest.type, 'SHARED');
  assert.equal('encrypted_phone' in created.guest, false);
  assert.match(created.guest.invitation_url, /^https:\/\/invite\.example\.com\/#.+/);

  // Persisted to guests.json with encrypted_phone
  const savedRoster = JSON.parse(await fs.readFile(files.dataFile, 'utf8'));
  assert.equal(savedRoster.length, 1);
  assert.equal(decryptPhone(savedRoster[0].encrypted_phone), '+5215598765432');

  // Newly created guest can authenticate immediately in memory
  const guestAuthRes = await postJson(`${baseUrl}/api/auth`, {
    token: created.guest.token,
    pin: '5432'
  });
  assert.equal(guestAuthRes.status, 200);
});

test('POST /api/admin/guests forwards add_guest to Apps Script endpoint', async () => {
  const receivedActions = [];
  const fakeGas = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    receivedActions.push(body);
    assert.equal(body.secret, GAS_SECRET);

    res.writeHead(200, {'Content-Type': 'application/json'});
    if (body.action === 'add_guest') {
      res.end(JSON.stringify({ok: true, saved: true}));
      return;
    }
    res.end(JSON.stringify({ok: false, error: 'unknown_action'}));
  });
  await listen(fakeGas);
  servers.push(fakeGas);
  const gasUrl = `http://127.0.0.1:${fakeGas.address().port}/exec`;

  const files = await createTempFiles();
  const server = createInvitationServer({
    ...files,
    gasRsvpUrl: gasUrl,
    gasRsvpSecret: GAS_SECRET,
    adminAccessCode: ADMIN_CODE,
    invitationBaseUrl: 'https://invite.example.com',
    eventEnvironment: {},
    staticRoot: FRONTEND_ROOT
  });
  await listen(server);
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const loginRes = await postJson(`${baseUrl}/api/admin/login`, {code: ADMIN_CODE});
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  const createRes = await postJson(`${baseUrl}/api/admin/guests`, {
    guest: 'Invitado GAS',
    phone: '+5215544332211',
    max_companions: 0,
    relationship: 'CORE_FAMILY',
    table: 'M1'
  }, adminCookie);
  assert.equal(createRes.status, 201);
  assert.equal(receivedActions.length, 1);
  assert.equal(receivedActions[0].action, 'add_guest');
  assert.equal(receivedActions[0].guest.guest, 'Invitado GAS');
  assert.equal(receivedActions[0].guest.last4_phone, '2211');
  assert.equal(receivedActions[0].guest.type, 'INDIVIDUAL');
  assert.match(receivedActions[0].guest.invitation_url, /^https:\/\/invite\.example\.com\/#.+/);
  assert.equal(decryptPhone(receivedActions[0].guest.encrypted_phone), '+5215544332211');
});

test('GET /api/admin/guests joins RSVPs, computes summary, and supports status filters', async () => {
  const files = await createTempFiles();
  const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

  const sampleGuests = [
    {
      token: 'guest-accepted',
      guest: 'Familia Uno',
      max_companions: 3,
      relationship: 'CORE_FAMILY',
      table: 'A1',
      last4_phone: '1111',
      type: 'SHARED',
      encrypted_phone: 'secret-cipher-1',
      invitation_url: 'https://invite.example.com/#env1'
    },
    {
      token: 'guest-declined',
      guest: 'Invitado Dos',
      max_companions: 0,
      relationship: 'FRIEND',
      table: 'A2',
      last4_phone: '2222',
      type: 'INDIVIDUAL',
      encrypted_phone: 'secret-cipher-2',
      invitation_url: 'https://invite.example.com/#env2'
    },
    {
      token: 'guest-pending',
      guest: 'Familia Tres',
      max_companions: 2,
      relationship: 'RELATIVES',
      table: '',
      last4_phone: '3333',
      type: 'SHARED',
      encrypted_phone: 'secret-cipher-3',
      invitation_url: 'https://invite.example.com/#env3'
    }
  ];

  const sampleRsvps = {
    [hash('guest-accepted')]: {
      guest: 'Familia Uno',
      attendance: 'Sí, asistiré',
      companions: 2,
      submitted_at: '2026-12-28T20:00:00.000Z'
    },
    [hash('guest-declined')]: {
      guest: 'Invitado Dos',
      attendance: 'No podré asistir',
      companions: 0,
      submitted_at: '2026-12-28T21:00:00.000Z'
    }
  };

  await fs.writeFile(files.dataFile, JSON.stringify(sampleGuests));
  await fs.writeFile(files.rsvpFile, JSON.stringify(sampleRsvps));

  const server = createInvitationServer({
    ...files,
    adminAccessCode: ADMIN_CODE,
    eventEnvironment: {},
    staticRoot: FRONTEND_ROOT
  });
  await listen(server);
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Rejects unauthenticated access
  const unauthRes = await fetch(`${baseUrl}/api/admin/guests`);
  assert.equal(unauthRes.status, 401);

  const loginRes = await postJson(`${baseUrl}/api/admin/login`, {code: ADMIN_CODE});
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  // Full list + summary
  const allRes = await fetch(`${baseUrl}/api/admin/guests`, {headers: {Cookie: adminCookie}});
  assert.equal(allRes.status, 200);
  const allData = await allRes.json();
  assert.deepEqual(allData.summary, {
    total: 3,
    accepted: 1,
    declined: 1,
    pending: 1,
    confirmed_people: 3
  });
  assert.equal(allData.guests.length, 3);
  for (const guest of allData.guests) {
    assert.equal('encrypted_phone' in guest, false);
  }

  // Filter by status=accepted
  const acceptedRes = await fetch(`${baseUrl}/api/admin/guests?status=accepted`, {
    headers: {Cookie: adminCookie}
  });
  const acceptedData = await acceptedRes.json();
  assert.equal(acceptedData.guests.length, 1);
  assert.equal(acceptedData.guests[0].guest, 'Familia Uno');
  assert.equal(acceptedData.guests[0].rsvp_status, 'accepted');
  assert.equal(acceptedData.guests[0].rsvp.companions, 2);
  // Summary stays full-roster even when filtered
  assert.equal(acceptedData.summary.total, 3);

  // Filter by status=pending
  const pendingRes = await fetch(`${baseUrl}/api/admin/guests?status=pending`, {
    headers: {Cookie: adminCookie}
  });
  const pendingData = await pendingRes.json();
  assert.equal(pendingData.guests.length, 1);
  assert.equal(pendingData.guests[0].guest, 'Familia Tres');
  assert.equal(pendingData.guests[0].rsvp, null);

  // Invalid filter returns 400
  const invalidRes = await fetch(`${baseUrl}/api/admin/guests?status=unknown`, {
    headers: {Cookie: adminCookie}
  });
  assert.equal(invalidRes.status, 400);
});

test('GET /api/admin/guests reads RSVPs via Apps Script get_all_rsvps', async () => {
  const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
  const fakeGas = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.secret, GAS_SECRET);

    res.writeHead(200, {'Content-Type': 'application/json'});
    if (body.action === 'get_all_rsvps') {
      res.end(JSON.stringify({
        ok: true,
        rsvps: [{
          token_hash: hash('gas-guest-1'),
          guest: 'Invitado Uno',
          attendance: 'Sí, asistiré',
          companions: 1,
          submitted_at: '2026-12-28T22:00:00.000Z'
        }]
      }));
      return;
    }
    res.end(JSON.stringify({ok: false, error: 'unknown_action'}));
  });
  await listen(fakeGas);
  servers.push(fakeGas);
  const gasUrl = `http://127.0.0.1:${fakeGas.address().port}/exec`;

  const files = await createTempFiles();
  const server = createInvitationServer({
    ...files,
    gasRsvpUrl: gasUrl,
    gasRsvpSecret: GAS_SECRET,
    adminAccessCode: ADMIN_CODE,
    guests: [{
      token: 'gas-guest-1',
      guest: 'Invitado Uno',
      max_companions: 2,
      relationship: 'FRIEND',
      table: 'B1',
      last4_phone: '4321',
      type: 'SHARED'
    }],
    eventEnvironment: {},
    staticRoot: FRONTEND_ROOT
  });
  await listen(server);
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const loginRes = await postJson(`${baseUrl}/api/admin/login`, {code: ADMIN_CODE});
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  const listRes = await fetch(`${baseUrl}/api/admin/guests`, {headers: {Cookie: adminCookie}});
  assert.equal(listRes.status, 200);
  const data = await listRes.json();
  assert.deepEqual(data.summary, {
    total: 1,
    accepted: 1,
    declined: 0,
    pending: 0,
    confirmed_people: 2
  });
  assert.equal(data.guests[0].rsvp_status, 'accepted');
  assert.equal(data.guests[0].rsvp.companions, 1);
});

test('POST /api/admin/invitations/send decrypts phone, extracts envelopeToken, and reports per-guest results', async () => {
  const sentCalls = [];
  const files = await createTempFiles();
  const sampleGuests = [
    {
      token: 'send-guest-1',
      guest: 'Familia Demo',
      max_companions: 2,
      relationship: 'FAMILY_FRIEND',
      table: 'C1',
      last4_phone: '5678',
      type: 'SHARED',
      encrypted_phone: encryptPhone('+5215512345678'),
      invitation_url: 'https://los-xv-de-lory.online/#env-token-abc'
    },
    {
      token: 'send-guest-no-phone',
      guest: 'Sin Telefono',
      max_companions: 0,
      relationship: 'FRIEND',
      table: 'C2',
      last4_phone: '0000',
      type: 'INDIVIDUAL',
      encrypted_phone: '',
      invitation_url: 'https://los-xv-de-lory.online/#env-token-xyz'
    }
  ];

  const server = createInvitationServer({
    ...files,
    guests: sampleGuests,
    adminAccessCode: ADMIN_CODE,
    sendInvitation: async (plainPhone, guestName, envelopeToken) => {
      sentCalls.push({plainPhone, guestName, envelopeToken});
      return {messages: [{id: 'wamid.test-123'}]};
    },
    eventEnvironment: {},
    staticRoot: FRONTEND_ROOT
  });
  await listen(server);
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Rejects unauthenticated send
  const unauthRes = await postJson(`${baseUrl}/api/admin/invitations/send`, {tokens: ['send-guest-1']});
  assert.equal(unauthRes.status, 401);

  const loginRes = await postJson(`${baseUrl}/api/admin/login`, {code: ADMIN_CODE});
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  const sendRes = await postJson(`${baseUrl}/api/admin/invitations/send`, {
    tokens: ['send-guest-1', 'send-guest-no-phone', 'missing-token', 'send-guest-1']
  }, adminCookie);
  assert.equal(sendRes.status, 200);
  const data = await sendRes.json();
  assert.equal(data.ok, true);
  assert.equal(data.sent, 1);
  assert.equal(data.failed, 2);
  assert.equal(data.results[0].messageId, 'wamid.test-123');
  assert.deepEqual(sentCalls, [{
    plainPhone: '+5215512345678',
    guestName: 'Familia Demo',
    envelopeToken: 'env-token-abc'
  }]);
  assert.equal(JSON.stringify(data).includes('+5215512345678'), false);
});
