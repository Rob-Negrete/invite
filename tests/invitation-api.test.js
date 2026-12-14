const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {afterEach, beforeEach, test} = require('node:test');
const {AUTH_ERROR, RELATIONSHIPS, validateGuests} = require('../api/auth/service');
const {createInvitationServer} = require('../api/server');

const ROOT = path.resolve(__dirname, '..');
const FRONTEND_ROOT = path.join(ROOT, 'frontend');
const guests = [
  {
    token: 'shared-test-token',
    guest: 'Foo Bar',
    max_companions: 2,
    relationship: 'FAMILY_FRIEND',
    table: 'A1',
    last4_phone: '5678',
    type: 'SHARED'
  },
  {
    token: 'individual-test-token',
    guest: 'Jane Doe',
    max_companions: 1,
    relationship: 'CORE_FAMILY',
    table: 'A2',
    last4_phone: '6789',
    type: 'INDIVIDUAL'
  },
  {
    token: 'zero-companion-test-token',
    guest: 'Alex Smith',
    max_companions: 0,
    relationship: 'FRIEND',
    table: 'A3',
    last4_phone: '9876',
    type: 'SHARED'
  }
];

let fixture;

async function createFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xv-invite-test-'));
  const dataFile = path.join(directory, 'data.json');
  const rsvpFile = path.join(directory, 'rsvps.json');
  const authLog = path.join(directory, 'auth-failures.jsonl');
  const checkinEventsFile = path.join(directory, 'checkin-events.json');
  await fs.writeFile(dataFile, JSON.stringify(guests));
  await fs.writeFile(rsvpFile, '{}');
  await fs.writeFile(checkinEventsFile, '[]');
  const server = createInvitationServer({
    dataFile,
    rsvpFile,
    authLog,
    checkinEventsFile,
    hostAccessCode: 'test-host-access-code',
    eventEnvironment: {},
    staticRoot: FRONTEND_ROOT
  });
  await listen(server);
  return {
    authLog,
    directory,
    dataFile,
    extraServers: [],
    checkinEventsFile,
    rsvpFile,
    server,
    url: `http://127.0.0.1:${server.address().port}`
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function postJson(url, payload, cookie) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? {Cookie: cookie} : {})
    },
    body: JSON.stringify(payload)
  });
}

beforeEach(async () => {
  fixture = await createFixture();
});

afterEach(async () => {
  for (const server of [fixture.server, ...fixture.extraServers]) {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
  await fs.rm(fixture.directory, {recursive: true, force: true});
});

test('allows the expanded relationship values and rejects the obsolete FAMILY value', () => {
  for (const relationship of RELATIONSHIPS) {
    assert.doesNotThrow(() => validateGuests([{...guests[0], relationship}]));
  }
  assert.throws(() => validateGuests([{...guests[0], relationship: 'FAMILY'}]));
});

test('returns a generic authentication error and logs no PIN or raw token', async () => {
  const response = await postJson(`${fixture.url}/api/auth`, {
    token: guests[0].token,
    pin: '0000'
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {error: AUTH_ERROR});
  const log = await fs.readFile(fixture.authLog, 'utf8');
  assert.match(log, /"event":"auth_failed"/);
  assert.match(log, /"token_fingerprint"/);
  assert.doesNotMatch(log, /0000|5678|shared-test-token/);
});

test('rejects non-object JSON request bodies with a client error', async () => {
  for (const body of [null, [], 'invalid']) {
    const response = await postJson(`${fixture.url}/api/auth`, body);
    assert.equal(response.status, 400);
  }
});

test('rate limits repeated PIN failures for the same token and client', async () => {
  const statuses = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await postJson(`${fixture.url}/api/auth`, {
      token: guests[0].token,
      pin: '0000'
    });
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
});

test('authenticates, enforces companion limits, and persists one RSVP', async () => {
  const authResponse = await postJson(`${fixture.url}/api/auth`, {
    token: guests[0].token,
    pin: '5678'
  });
  assert.equal(authResponse.status, 200);
  const auth = await authResponse.json();
  assert.deepEqual(auth, {
    guest: {guest: 'Foo Bar', max_companions: 2, type: 'SHARED'},
    confirmed: false
  });
  const setCookie = authResponse.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(';')[0];

  const cookieValue = cookie.slice(cookie.indexOf('=') + 1);
  const tamperedCookie = `${cookie.slice(0, cookie.indexOf('=') + 1)}${cookieValue.slice(0, -1)}${cookieValue.endsWith('A') ? 'B' : 'A'}`;
  const rejectedSession = await postJson(`${fixture.url}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 1
  }, tamperedCookie);
  assert.equal(rejectedSession.status, 401);

  const tooMany = await postJson(`${fixture.url}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 3
  }, cookie);
  assert.equal(tooMany.status, 400);

  const saved = await postJson(`${fixture.url}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 2
  }, cookie);
  assert.equal(saved.status, 201);
  const savedResponse = await saved.json();
  assert.equal(savedResponse.ok, true);
  assert.match(savedResponse.checkin_qr, /^data:image\/png;base64,/);
  assert.equal(savedResponse.party_size, 3);

  const duplicate = await postJson(`${fixture.url}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 1
  }, cookie);
  assert.equal(duplicate.status, 409);

  const secondAuth = await postJson(`${fixture.url}/api/auth`, {
    token: guests[0].token,
    pin: '5678'
  });
  const confirmedResponse = await secondAuth.json();
  assert.equal(confirmedResponse.confirmed, true);
  assert.match(confirmedResponse.checkin_qr, /^data:image\/png;base64,/);
  assert.equal(confirmedResponse.party_size, savedResponse.party_size);
  const savedData = JSON.parse(await fs.readFile(fixture.rsvpFile, 'utf8'));
  const tokenFingerprint = crypto.createHash('sha256').update(guests[0].token).digest('hex');
  const savedRecord = savedData[tokenFingerprint];
  assert.ok(savedRecord);
  assert.deepEqual(Object.keys(savedData), [tokenFingerprint]);
  assert.equal(savedRecord.token_fingerprint, undefined);
  assert.equal(savedRecord.guest, guests[0].guest);
  assert.equal(savedRecord.attendance, 'Sí, asistiré');
  assert.equal(savedRecord.companions, 2);
  assert.ok(Number.isFinite(Date.parse(savedRecord.submitted_at)));
});

test('defaults omitted companions to zero and blocks companions for personal passes', async () => {
  for (const guest of [guests[1], guests[2]]) {
    const authResponse = await postJson(`${fixture.url}/api/auth`, {
      token: guest.token,
      pin: guest.last4_phone
    });
    assert.equal(authResponse.status, 200);
    const cookie = authResponse.headers.get('set-cookie').split(';')[0];

    const tooMany = await postJson(`${fixture.url}/api/rsvp`, {
      attendance: 'Sí, asistiré',
      companions: 1
    }, cookie);
    assert.equal(tooMany.status, 400);

    const saved = await postJson(`${fixture.url}/api/rsvp`, {
      attendance: 'Sí, asistiré'
    }, cookie);
    assert.equal(saved.status, 201);

    const savedData = JSON.parse(await fs.readFile(fixture.rsvpFile, 'utf8'));
    const tokenHash = crypto.createHash('sha256').update(guest.token).digest('hex');
    assert.equal(savedData[tokenHash].companions, 0);
  }
});

test('does not create a check-in QR when the guest declines', async () => {
  const authResponse = await postJson(`${fixture.url}/api/auth`, {
    token: guests[0].token,
    pin: guests[0].last4_phone
  });
  const cookie = authResponse.headers.get('set-cookie').split(';')[0];
  const declined = await postJson(`${fixture.url}/api/rsvp`, {
    attendance: 'No podré asistir'
  }, cookie);
  assert.equal(declined.status, 201);
  assert.equal(Object.hasOwn(await declined.json(), 'checkin_qr'), false);

  const secondAuth = await postJson(`${fixture.url}/api/auth`, {
    token: guests[0].token,
    pin: guests[0].last4_phone
  });
  const confirmed = await secondAuth.json();
  assert.equal(confirmed.confirmed, true);
  assert.equal(Object.hasOwn(confirmed, 'checkin_qr'), false);
});

test('serves separate calendar entries for the mass and reception', async () => {
  for (const route of ['/api/event', '/api/event/calendar']) {
    const response = await fetch(fixture.url + route);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(await response.json()), ['error']);
  }

  const credentials = {token: guests[0].token, pin: guests[0].last4_phone};
  const auth = await postJson(`${fixture.url}/api/auth`, credentials);
  assert.equal(auth.status, 200);
  const headers = {Cookie: auth.headers.get('set-cookie').split(';')[0]};
  const event = await fetch(`${fixture.url}/api/event`, {headers});
  const pendingDetails = await event.json();
  assert.equal(pendingDetails.calendar_available, false);
  assert.ok(pendingDetails.ceremonies.every(({maps_qr}) => maps_qr === ''));
  const unavailable = await fetch(`${fixture.url}/api/event/calendar`, {headers});
  assert.equal(unavailable.status, 404);

  const server = createInvitationServer({
    dataFile: fixture.dataFile,
    rsvpFile: fixture.rsvpFile,
    eventEnvironment: {
      MASS_START: '2027-02-13T17:00:00-06:00',
      MASS_LOCATION: 'Parroquia de Prueba, Morelia',
      MASS_MAPS_URL: 'https://maps.google.com/?q=Parroquia',
      MASS_MAP_IMAGE: '/assets/images/mass-map.png',
      RECEPTION_START: '2027-02-13T19:30:00-06:00',
      RECEPTION_LOCATION: 'Salón de Prueba, Morelia',
      RECEPTION_MAPS_URL: 'https://maps.google.com/?q=Morelia'
    }
  });
  fixture.extraServers.push(server);
  await listen(server);
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${url}/api/event/calendar`)).status, 401);
  const configuredAuth = await postJson(`${url}/api/auth`, credentials);
  assert.equal(configuredAuth.status, 200);
  const configuredHeaders = {Cookie: configuredAuth.headers.get('set-cookie').split(';')[0]};
  const configuredEvent = await fetch(`${url}/api/event`, {headers: configuredHeaders});
  const details = await configuredEvent.json();
  assert.equal(details.calendar_available, true);
  assert.equal(details.ceremonies[0].map_image, '/assets/images/mass-map.png');
  assert.equal(details.ceremonies[1].map_image, '');
  const [massQr, receptionQr] = details.ceremonies.map(({maps_qr}) => maps_qr);
  assert.match(massQr, /^data:image\/png;base64,/);
  assert.match(receptionQr, /^data:image\/png;base64,/);
  assert.notEqual(massQr, receptionQr);
  assert.deepEqual(details.ceremonies.map(({id, location}) => [id, location]), [
    ['mass', 'Parroquia de Prueba, Morelia'],
    ['reception', 'Salón de Prueba, Morelia']
  ]);
  const calendar = await fetch(`${url}/api/event/calendar`, {headers: configuredHeaders});
  assert.equal(calendar.status, 200);
  assert.match(calendar.headers.get('content-type'), /^text\/calendar/);
  assert.match(calendar.headers.get('content-disposition'), /lorelai-xv\.ics/);
  const body = await calendar.text();
  const entries = [...body.matchAll(/BEGIN:VEVENT\r\n([\s\S]*?)END:VEVENT/g)]
    .map(([, entry]) => entry);
  assert.equal(entries.length, 2);
  assert.ok(entries[0].includes('UID:lorelai-xv-mass@xv-invite\r\n'));
  assert.ok(entries[0].includes('DTSTART:20270213T230000Z\r\n'));
  assert.ok(entries[0].includes('LOCATION:Parroquia de Prueba\\, Morelia\r\n'));
  assert.ok(entries[0].includes('URL:https://maps.google.com/?q=Parroquia\r\n'));
  assert.ok(entries[1].includes('UID:lorelai-xv@xv-invite\r\n'));
  assert.ok(entries[1].includes('DTSTART:20270214T013000Z\r\n'));
  assert.ok(entries[1].includes('LOCATION:Salón de Prueba\\, Morelia\r\n'));
  assert.ok(entries[1].includes('URL:https://maps.google.com/?q=Morelia\r\n'));
});

test('protects hostess check-in, counts group entries, and records manual reentries', async () => {
  const authResponse = await postJson(`${fixture.url}/api/auth`, {
    token: guests[0].token,
    pin: guests[0].last4_phone
  });
  const guestCookie = authResponse.headers.get('set-cookie').split(';')[0];
  const saved = await postJson(`${fixture.url}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 2
  }, guestCookie);
  assert.equal(saved.status, 201);

  const fingerprint = crypto.createHash('sha256').update(guests[0].token).digest('hex');
  const anonymousSession = await fetch(`${fixture.url}/api/host/session`);
  assert.deepEqual(await anonymousSession.json(), {authenticated: false});
  const unauthorized = await postJson(`${fixture.url}/api/host/ticket`, {
    token_fingerprint: fingerprint
  });
  assert.equal(unauthorized.status, 401);
  const guestSessionUnauthorized = await postJson(`${fixture.url}/api/host/ticket`, {
    token_fingerprint: fingerprint
  }, guestCookie);
  assert.equal(guestSessionUnauthorized.status, 401);

  const invalidLogin = await postJson(`${fixture.url}/api/host/login`, {code: 'wrong'});
  assert.equal(invalidLogin.status, 401);
  const login = await postJson(`${fixture.url}/api/host/login`, {code: 'test-host-access-code'});
  assert.equal(login.status, 200);
  const hostCookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('set-cookie'), /SameSite=Strict/);
  const hostSession = await fetch(`${fixture.url}/api/host/session`, {
    headers: {Cookie: hostCookie}
  });
  assert.deepEqual(await hostSession.json(), {authenticated: true});

  const scan = await postJson(`${fixture.url}/api/host/ticket`, {
    token_fingerprint: fingerprint
  }, hostCookie);
  assert.equal(scan.status, 200);
  const initialTicket = (await scan.json()).ticket;
  assert.equal(initialTicket.guest, 'Foo Bar');
  assert.equal(initialTicket.relationship, guests[0].relationship);
  assert.equal(initialTicket.table, guests[0].table);
  assert.equal(initialTicket.authorized_count, 3);
  assert.equal(initialTicket.checked_in_count, 0);
  assert.equal(initialTicket.scan_count, 1);

  const firstEntry = await postJson(`${fixture.url}/api/host/check-in`, {
    token_fingerprint: fingerprint,
    action: 'entry',
    people_count: 2
  }, hostCookie);
  assert.equal(firstEntry.status, 200);
  const firstEntryTicket = (await firstEntry.json()).ticket;
  assert.equal(firstEntryTicket.checked_in_count, 2);
  assert.equal(firstEntryTicket.relationship, guests[0].relationship);
  assert.equal(firstEntryTicket.table, guests[0].table);

  const overCapacity = await postJson(`${fixture.url}/api/host/check-in`, {
    token_fingerprint: fingerprint,
    action: 'entry',
    people_count: 2
  }, hostCookie);
  assert.equal(overCapacity.status, 409);

  const finalEntry = await postJson(`${fixture.url}/api/host/check-in`, {
    token_fingerprint: fingerprint,
    action: 'entry',
    people_count: 1
  }, hostCookie);
  assert.equal(finalEntry.status, 200);
  assert.equal((await finalEntry.json()).ticket.remaining_count, 0);

  const excessiveReentry = await postJson(`${fixture.url}/api/host/check-in`, {
    token_fingerprint: fingerprint,
    action: 'reentry',
    people_count: 4
  }, hostCookie);
  assert.equal(excessiveReentry.status, 409);

  const reentry = await postJson(`${fixture.url}/api/host/check-in`, {
    token_fingerprint: fingerprint,
    action: 'reentry',
    people_count: 1
  }, hostCookie);
  assert.equal(reentry.status, 200);
  assert.equal((await reentry.json()).ticket.reentry_count, 1);

  const events = JSON.parse(await fs.readFile(fixture.checkinEventsFile, 'utf8'));
  assert.deepEqual(events.map((event) => event.action), ['scan', 'entry', 'entry', 'reentry']);
  assert.ok(events.every((event) => event.token_hash === fingerprint));
  assert.doesNotMatch(JSON.stringify(events), /shared-test-token|5678/);

  const failedLogins = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await postJson(`${fixture.url}/api/host/login`, {code: 'wrong-host-code'});
    failedLogins.push(response.status);
  }
  assert.deepEqual(failedLogins, [401, 401, 401, 401, 429]);

  const logout = await postJson(`${fixture.url}/api/host/logout`, {}, hostCookie);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  const loggedOut = await fetch(`${fixture.url}/api/host/session`);
  assert.deepEqual(await loggedOut.json(), {authenticated: false});
});

test('uses Apps Script server-to-server for RSVP state without sending token or PIN', async () => {
  const secret = 'test-secret-with-more-than-thirty-two-characters';
  const sessionSecret = 'test-session-secret-with-more-than-thirty-two-characters';
  const hostAccessCode = 'test-host-access-code';
  const sheetRecords = new Map();
  const checkinEvents = [];
  const requests = [];
  const loggedEvents = [];
  const appsScriptStub = http.createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    const payload = JSON.parse(rawBody);
    requests.push(payload);

    res.setHeader('Content-Type', 'application/json');
    if (payload.secret !== secret) {
      res.end(JSON.stringify({ok: false, error: 'unauthorized'}));
      return;
    }
    if (payload.action === 'has_rsvp') {
      res.end(JSON.stringify({ok: true, confirmed: sheetRecords.has(payload.token_hash)}));
      return;
    }
    if (payload.action === 'get_rsvp') {
      const record = sheetRecords.get(payload.token_hash) || null;
      res.end(JSON.stringify({ok: true, found: Boolean(record), record}));
      return;
    }
    if (payload.action === 'save_rsvp') {
      if (sheetRecords.has(payload.token_hash)) {
        res.end(JSON.stringify({ok: true, saved: false, duplicate: true}));
        return;
      }
      sheetRecords.set(payload.token_hash, {guest: payload.guest, ...payload.record});
      res.end(JSON.stringify({ok: true, saved: true}));
      return;
    }
    if (payload.action === 'record_checkin_event') {
      const record = sheetRecords.get(payload.token_hash);
      if (!record) {
        res.end(JSON.stringify({ok: true, found: false}));
        return;
      }
      const events = checkinEvents.filter((event) => event.token_hash === payload.token_hash);
      const counts = events.reduce((result, event) => {
        if (event.action === 'scan') result.scans += 1;
        if (event.action === 'entry') result.checkedIn += event.people_count;
        if (event.action === 'reentry') result.reentries += event.people_count;
        return result;
      }, {scans: 0, checkedIn: 0, reentries: 0});
      const authorized = record.attendance === 'Sí, asistiré' ? record.companions + 1 : 0;
      const summarize = (ticketEvents) => {
        const totals = ticketEvents.reduce((result, event) => {
          if (event.action === 'scan') result.scans += 1;
          if (event.action === 'entry') result.checkedIn += event.people_count;
          if (event.action === 'reentry') result.reentries += event.people_count;
          return result;
        }, {scans: 0, checkedIn: 0, reentries: 0});
        return {
          guest: record.guest,
          attendance: record.attendance,
          companions: record.companions,
          authorized_count: authorized,
          checked_in_count: totals.checkedIn,
          remaining_count: Math.max(authorized - totals.checkedIn, 0),
          reentry_count: totals.reentries,
          scan_count: totals.scans,
          recent_events: ticketEvents.slice(-10).reverse()
        };
      };
      const currentTicket = summarize(events);
      if (payload.event.action === 'entry' &&
          (record.attendance !== 'Sí, asistiré' ||
           counts.checkedIn + payload.event.people_count > authorized)) {
        res.end(JSON.stringify({
          ok: true,
          found: true,
          accepted: false,
          error: record.attendance !== 'Sí, asistiré' ? 'not_attending' : 'capacity_reached',
          ticket: currentTicket
        }));
        return;
      }
      if (payload.event.action === 'reentry' && counts.checkedIn === 0) {
        res.end(JSON.stringify({
          ok: true,
          found: true,
          accepted: false,
          error: 'no_previous_entry',
          ticket: currentTicket
        }));
        return;
      }
      const storedEvent = {
        token_hash: payload.token_hash,
        action: payload.event.action,
        occurred_at: new Date().toISOString(),
        people_count: payload.event.people_count
      };
      checkinEvents.push(storedEvent);
      res.end(JSON.stringify({
        ok: true,
        found: true,
        accepted: true,
        ticket: summarize([...events, storedEvent])
      }));
      return;
    }
    if (payload.action === 'log_event') {
      loggedEvents.push(payload.event);
      res.end(JSON.stringify({ok: true, logged: true}));
      return;
    }
    res.end(JSON.stringify({ok: false, error: 'unknown_action'}));
  });
  await listen(appsScriptStub);
  fixture.extraServers.push(appsScriptStub);

  const apiServer = createInvitationServer({
    dataFile: fixture.dataFile,
    rsvpFile: fixture.rsvpFile,
    authLog: fixture.authLog,
    checkinEventsFile: fixture.checkinEventsFile,
    staticRoot: FRONTEND_ROOT,
    hostAccessCode,
    gasRsvpUrl: `http://127.0.0.1:${appsScriptStub.address().port}/exec`,
    gasRsvpSecret: secret,
    sessionSecret
  });
  await listen(apiServer);
  fixture.extraServers.push(apiServer);
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const secondApiServer = createInvitationServer({
    dataFile: fixture.dataFile,
    rsvpFile: fixture.rsvpFile,
    authLog: fixture.authLog,
    checkinEventsFile: fixture.checkinEventsFile,
    staticRoot: FRONTEND_ROOT,
    hostAccessCode,
    gasRsvpUrl: `http://127.0.0.1:${appsScriptStub.address().port}/exec`,
    gasRsvpSecret: secret,
    sessionSecret
  });
  await listen(secondApiServer);
  fixture.extraServers.push(secondApiServer);
  const secondApiUrl = `http://127.0.0.1:${secondApiServer.address().port}`;

  const failedAuth = await postJson(`${apiUrl}/api/auth`, {
    token: guests[0].token,
    pin: '0000'
  });
  assert.equal(failedAuth.status, 401);
  assert.equal(loggedEvents.length, 1);
  assert.equal(loggedEvents[0].event, 'auth_failed');
  assert.equal(loggedEvents[0].reason, 'invalid_credentials');
  assert.ok(Number.isFinite(Date.parse(loggedEvents[0].occurred_at)));
  assert.match(loggedEvents[0].token_fingerprint, /^[a-f0-9]{16}$/);

  const authResponse = await postJson(`${apiUrl}/api/auth`, {
    token: guests[0].token,
    pin: '5678'
  });
  assert.equal(authResponse.status, 200);
  assert.equal((await authResponse.json()).confirmed, false);
  const cookie = authResponse.headers.get('set-cookie').split(';')[0];

  const saved = await postJson(`${apiUrl}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 1
  }, cookie);
  const savedBySecondInstance = await postJson(`${secondApiUrl}/api/rsvp`, {
    attendance: 'Sí, asistiré',
    companions: 1
  }, cookie);
  assert.equal(savedBySecondInstance.status, 409);
  assert.equal(saved.status, 201);

  const secondAuth = await postJson(`${secondApiUrl}/api/auth`, {
    token: guests[0].token,
    pin: '5678'
  });
  assert.equal((await secondAuth.json()).confirmed, true);
  const tokenHash = crypto.createHash('sha256').update(guests[0].token).digest('hex');
  const savedRecord = sheetRecords.get(tokenHash);
  assert.equal(savedRecord.guest, 'Foo Bar');
  assert.equal(savedRecord.attendance, 'Sí, asistiré');
  assert.equal(savedRecord.companions, 1);
  assert.ok(Number.isFinite(Date.parse(savedRecord.submitted_at)));

  const hostLogin = await postJson(`${apiUrl}/api/host/login`, {code: hostAccessCode});
  assert.equal(hostLogin.status, 200);
  const hostCookie = hostLogin.headers.get('set-cookie').split(';')[0];
  const scanned = await postJson(`${secondApiUrl}/api/host/ticket`, {
    token_fingerprint: tokenHash
  }, hostCookie);
  assert.equal(scanned.status, 200);
  const scannedTicket = (await scanned.json()).ticket;
  assert.equal(scannedTicket.scan_count, 1);
  assert.equal(scannedTicket.relationship, guests[0].relationship);
  assert.equal(scannedTicket.table, guests[0].table);

  const entry = await postJson(`${secondApiUrl}/api/host/check-in`, {
    token_fingerprint: tokenHash,
    action: 'entry',
    people_count: 2
  }, hostCookie);
  assert.equal(entry.status, 200);
  assert.equal((await entry.json()).ticket.checked_in_count, 2);

  const overCapacity = await postJson(`${secondApiUrl}/api/host/check-in`, {
    token_fingerprint: tokenHash,
    action: 'entry',
    people_count: 1
  }, hostCookie);
  assert.equal(overCapacity.status, 409);
  assert.equal(checkinEvents.length, 2);

  const serializedRequests = JSON.stringify(requests);
  assert.doesNotMatch(serializedRequests, /shared-test-token|5678|test-host-access-code/);
  assert.match(serializedRequests, new RegExp(tokenHash));
});

test('requires both Apps Script settings together', () => {
  assert.throws(() => createInvitationServer({
    dataFile: fixture.dataFile,
    gasRsvpUrl: 'https://script.google.com/macros/s/test/exec'
  }), /GAS_RSVP_URL and GAS_RSVP_SECRET must both be configured/);
});

test('does not expose invitation data files or server modules through the public static server', async () => {
  for (const pathname of [
    '/api/data/guests.json',
    '/api/data/rsvps.json',
    '/api/server.js',
    '/api/rsvp/apps-script-rsvp.js',
    '/package.json'
  ]) {
    const response = await fetch(`${fixture.url}${pathname}`);
    assert.equal(response.status, 404, pathname);
  }

  const preview = await fetch(`${fixture.url}/index-canva.html`);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /og:title/);

  const homepage = await fetch(`${fixture.url}/`);
  assert.equal(homepage.status, 200);
  const archivedPrototype = await fetch(`${fixture.url}/index4.html`);
  assert.equal(archivedPrototype.status, 200);
  const hostCheckinPage = await fetch(`${fixture.url}/host/check-in`);
  assert.equal(hostCheckinPage.status, 200);
  assert.match(await hostCheckinPage.text(), /Control de acceso/);

  const soundtrack = await fetch(`${fixture.url}/assets/audio/soundtrack.mp3`, {method: 'HEAD'});
  assert.equal(soundtrack.status, 200);
  assert.equal(soundtrack.headers.get('content-type'), 'audio/mpeg');

  const portrait = await fetch(`${fixture.url}/assets/images/watercolor-portrait.JPG`, {method: 'HEAD'});
  assert.equal(portrait.status, 200);
  assert.equal(portrait.headers.get('content-type'), 'image/jpeg');
});

test('serves API endpoints without exposing frontend files in API-only mode', async () => {
  const server = createInvitationServer({guests, apiOnly: true});
  fixture.extraServers.push(server);
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {ok: true});
  for (const route of ['/', '/index-canva.html', '/host/check-in', '/assets/images/watercolor-portrait.JPG']) {
    const response = await fetch(base + route);
    assert.equal(response.status, 404, route);
    await response.json();
  }
});

test('requires the Worker credential for the API and Turnstile before checking the PIN', async () => {
  const originToken = 'a'.repeat(64);
  const server = createInvitationServer({
    guests,
    apiOnly: true,
    originToken,
    turnstileSecret: 'synthetic-secret',
    publicBaseUrl: 'https://invite.example'
  });
  fixture.extraServers.push(server);
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(base + '/api/health')).status, 200);
  assert.equal((await fetch(base + '/api/event')).status, 403);
  const headers = {'X-Worker-Origin-Token': originToken};
  assert.equal((await fetch(base + '/api/event', {headers})).status, 401);

  const response = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: {...headers, 'Content-Type': 'application/json'},
    body: JSON.stringify({token: guests[0].token, pin: guests[0].last4_phone})
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.match((await response.json()).error, /verificación de seguridad/);
});

test('enforces HTTPS via X-Forwarded-Proto and sends HSTS without preload in production', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const server = createInvitationServer({
      guests,
      apiOnly: true,
      sessionSecret: 'a'.repeat(32)
    });
    fixture.extraServers.push(server);
    await listen(server);
    const base = `http://127.0.0.1:${server.address().port}`;

    const plainHealth = await fetch(`${base}/api/health`);
    assert.equal(plainHealth.status, 200);
    assert.equal(plainHealth.headers.get('strict-transport-security'), null);

    const httpsHealth = await fetch(`${base}/api/health`, {
      headers: {'X-Forwarded-Proto': 'https'}
    });
    assert.equal(httpsHealth.status, 200);
    assert.equal(
      httpsHealth.headers.get('strict-transport-security'),
      'max-age=31536000; includeSubDomains'
    );

    for (const headers of [{}, {'X-Forwarded-Proto': 'http'}]) {
      const rejected = await fetch(`${base}/api/event`, {headers});
      assert.equal(rejected.status, 403);
      assert.deepEqual(await rejected.json(), {error: 'HTTPS requerido.'});
      assert.equal(rejected.headers.get('strict-transport-security'), null);
    }

    for (const proto of ['https', 'https, http']) {
      const allowed = await fetch(`${base}/api/event`, {
        headers: {'X-Forwarded-Proto': proto}
      });
      assert.equal(allowed.status, 401);
      assert.equal(
        allowed.headers.get('strict-transport-security'),
        'max-age=31536000; includeSubDomains'
      );
      assert.doesNotMatch(allowed.headers.get('strict-transport-security'), /preload/i);
    }
  } finally {
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  }
});

test('rejects HTTP loopback GAS_RSVP_URL in production', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => createInvitationServer({
      guests,
      sessionSecret: 'a'.repeat(32),
      gasRsvpUrl: 'http://127.0.0.1:8080/exec',
      gasRsvpSecret: 's'.repeat(32)
    }), /GAS_RSVP_URL must use HTTPS/);
  } finally {
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  }
});

