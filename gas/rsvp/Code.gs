var GUEST_HEADERS = ['token', 'guest', 'max_companions', 'relationship', 'table', 'last4_phone', 'type', 'encrypted_phone', 'active_devices', 'token_version', 'invitation_url'];
var ALLOWED_RELATIONSHIPS = ['FRIEND', 'FAMILY_FRIEND', 'RELATIVES', 'CORE_FAMILY'];
var ALLOWED_INVITE_TYPES = ['SHARED', 'INDIVIDUAL'];
var MAX_ACTIVE_DEVICES = 3;
var RSVP_SHEET_NAME = 'RSVP';
var RSVP_HEADERS = ['token_hash', 'guest', 'attendance', 'companions', 'submitted_at'];
var EVENT_SHEET_NAME = 'Events';
var EVENT_HEADERS = ['event', 'occurred_at', 'token_fingerprint', 'reason'];
var CHECKIN_EVENT_SHEET_NAME = 'CheckInEvents';
var CHECKIN_EVENT_HEADERS = ['action', 'occurred_at', 'token_hash', 'guest', 'people_count', 'operator'];
var MAX_COMPANIONS = 50;
var MAX_CHECKIN_PEOPLE = 51;
var MAX_REQUEST_LENGTH = 8192;
var MIN_SHARED_SECRET_LENGTH = 32;

function doPost(e) {
  if (!e || !e.postData || typeof e.postData.contents !== 'string' ||
      e.postData.contents.length > MAX_REQUEST_LENGTH) {
    return jsonResponse_({ok: false, error: 'invalid_request'});
  }

  var request;
  try {
    request = JSON.parse(e.postData.contents);
  } catch (error) {
    return jsonResponse_({ok: false, error: 'invalid_json'});
  }
  if (!isObject_(request)) {
    return jsonResponse_({ok: false, error: 'invalid_request'});
  }

  var expectedSecret = PropertiesService.getScriptProperties().getProperty('RSVP_SHARED_SECRET');
  if (typeof request.secret !== 'string' || request.secret.length > 256 ||
      !expectedSecret || expectedSecret.length < MIN_SHARED_SECRET_LENGTH ||
      !constantTimeEquals_(request.secret, expectedSecret)) {
    return jsonResponse_({ok: false, error: 'unauthorized'});
  }

  try {
    if (request.action === 'get_guests') {
      return jsonResponse_({ok: true, guests: getGuests_()});
    }
    if (request.action === 'add_guest') {
      return jsonResponse_(addGuest_(request.guest));
    }
    if (request.action === 'has_rsvp') {
      return jsonResponse_({ok: true, confirmed: hasRsvp_(request.token_hash)});
    }
    if (request.action === 'get_rsvp') {
      var rsvp = getRsvp_(request.token_hash);
      return jsonResponse_({ok: true, found: rsvp !== null, record: rsvp});
    }
    if (request.action === 'get_all_rsvps') {
      return jsonResponse_({ok: true, rsvps: getAllRsvps_()});
    }
    if (request.action === 'save_rsvp') {
      return jsonResponse_(saveRsvp_(request));
    }
    if (request.action === 'record_checkin_event') {
      return jsonResponse_(recordCheckinEvent_(request));
    }
    if (request.action === 'log_event') {
      return jsonResponse_(logEvent_(request.event));
    }
    if (request.action === 'increment_active_devices') {
      return jsonResponse_(incrementActiveDevices_(request.token, request.token_version));
    }
    return jsonResponse_({ok: false, error: 'unknown_action'});
  } catch (error) {
    console.error('Apps Script RSVP operation failed: ' + error.message);
    return jsonResponse_({ok: false, error: 'internal_error'});
  }
}

function getGuests_() {
  var spreadsheetId = PropertiesService.getScriptProperties().getProperty('GUEST_SPREADSHEET_ID');
  if (!spreadsheetId) throw new Error('Missing GUEST_SPREADSHEET_ID script property.');
  var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName('Guests');
  if (!sheet || sheet.getLastRow() < 2) throw new Error('Guests sheet is missing or empty.');

  var rows = sheet.getRange(1, 1, sheet.getLastRow(), GUEST_HEADERS.length).getValues();
  var headers = rows.shift();
  if (GUEST_HEADERS.some(function(header, index) { return headers[index] !== header; })) {
    throw new Error('Invalid Guests sheet headers.');
  }

  return rows.filter(function(row) {
    return row.some(function(value) { return value !== ''; });
  }).map(function(row) {
    return {
      token: row[0],
      guest: row[1],
      max_companions: row[2],
      relationship: row[3],
      table: String(row[4]),
      last4_phone: row[5],
      type: row[6],
      encrypted_phone: row[7] ? String(row[7]) : '',
      active_devices: row[8] === '' || row[8] === undefined ? 0 : Number(row[8]),
      token_version: row[9] === '' || row[9] === undefined ? 1 : Number(row[9]),
      invitation_url: row[10] ? String(row[10]) : ''
    };
  });
}

function addGuest_(guest) {
  validateNewGuest_(guest);
  return withRsvpLock_(function() {
    var spreadsheetId = PropertiesService.getScriptProperties().getProperty('GUEST_SPREADSHEET_ID');
    if (!spreadsheetId) throw new Error('Missing GUEST_SPREADSHEET_ID script property.');
    var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName('Guests');
    if (!sheet) throw new Error('Guests sheet is missing.');

    if (sheet.getLastRow() === 0) {
      sheet.appendRow(GUEST_HEADERS);
    } else {
      var headers = sheet.getRange(1, 1, 1, GUEST_HEADERS.length).getValues()[0];
      if (GUEST_HEADERS.some(function(header, index) { return headers[index] !== header; })) {
        throw new Error('Invalid Guests sheet headers.');
      }
    }

    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var duplicate = sheet.getRange(2, 1, lastRow - 1, 1)
        .createTextFinder(guest.token)
        .matchEntireCell(true)
        .findNext();
      if (duplicate) {
        return {ok: true, saved: false, duplicate: true};
      }
    }

    var nextRow = lastRow + 1;
    // Keep token, table, and last4_phone as plain text to preserve leading zeros.
    sheet.getRange(nextRow, 1).setNumberFormat('@');
    sheet.getRange(nextRow, 5).setNumberFormat('@');
    sheet.getRange(nextRow, 6).setNumberFormat('@');
    sheet.getRange(nextRow, 1, 1, GUEST_HEADERS.length).setValues([[
      guest.token,
      sheetSafeText_(guest.guest),
      guest.max_companions,
      guest.relationship,
      sheetSafeText_(guest.table),
      guest.last4_phone,
      guest.type,
      guest.encrypted_phone,
      guest.active_devices,
      guest.token_version,
      guest.invitation_url
    ]]);
    return {ok: true, saved: true};
  });
}

function validateNewGuest_(guest) {
  if (!isObject_(guest) ||
      typeof guest.token !== 'string' || !guest.token.trim() || guest.token.length > 128 ||
      typeof guest.guest !== 'string' || !guest.guest.trim() || guest.guest.length > 200 ||
      typeof guest.max_companions !== 'number' ||
      Math.floor(guest.max_companions) !== guest.max_companions ||
      guest.max_companions < 0 || guest.max_companions > MAX_COMPANIONS ||
      ALLOWED_RELATIONSHIPS.indexOf(guest.relationship) === -1 ||
      typeof guest.table !== 'string' || guest.table.length > 64 ||
      typeof guest.last4_phone !== 'string' || !/^\d{4}$/.test(guest.last4_phone) ||
      ALLOWED_INVITE_TYPES.indexOf(guest.type) === -1 ||
      typeof guest.encrypted_phone !== 'string' || !guest.encrypted_phone.trim() || guest.encrypted_phone.length > 512 ||
      typeof guest.active_devices !== 'number' || Math.floor(guest.active_devices) !== guest.active_devices || guest.active_devices < 0 ||
      typeof guest.token_version !== 'number' || Math.floor(guest.token_version) !== guest.token_version || guest.token_version < 1 ||
      typeof guest.invitation_url !== 'string' || !/^https?:\/\/.+/.test(guest.invitation_url) || guest.invitation_url.length > 1024) {
    throw new Error('Invalid guest data.');
  }
}

function incrementActiveDevices_(token, expectedVersion) {
  if (typeof token !== 'string' || !token) {
    return {ok: false, error: 'invalid_token'};
  }
  return withRsvpLock_(function() {
    var spreadsheetId = PropertiesService.getScriptProperties().getProperty('GUEST_SPREADSHEET_ID');
    if (!spreadsheetId) throw new Error('Missing GUEST_SPREADSHEET_ID script property.');
    var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName('Guests');
    if (!sheet || sheet.getLastRow() < 2) throw new Error('Guests sheet is missing or empty.');

    var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, GUEST_HEADERS.length).getValues();
    for (var i = 0; i < rows.length; i += 1) {
      if (String(rows[i][0]) === token) {
        var currentDevices = rows[i][8] === '' || rows[i][8] === undefined ? 0 : Number(rows[i][8]);
        var currentVersion = rows[i][9] === '' || rows[i][9] === undefined ? 1 : Number(rows[i][9]);
        if (currentVersion !== Number(expectedVersion)) {
          return {ok: false, error: 'token_version_mismatch'};
        }
        if (currentDevices >= MAX_ACTIVE_DEVICES) {
          return {ok: false, error: 'max_devices_reached'};
        }
        var nextDevices = currentDevices + 1;
        sheet.getRange(i + 2, 9).setValue(nextDevices);
        return {ok: true, active_devices: nextDevices};
      }
    }
    return {ok: false, error: 'guest_not_found'};
  });
}

function hasRsvp_(tokenHash) {
  validateTokenHash_(tokenHash);
  return withRsvpLock_(function() {
    return findRsvpRow_(getRsvpSheet_(), tokenHash) !== null;
  });
}

function getRsvp_(tokenHash) {
  validateTokenHash_(tokenHash);
  return withRsvpLock_(function() {
    var sheet = getRsvpSheet_();
    var row = findRsvpRow_(sheet, tokenHash);
    return row === null ? null : readRsvpRecord_(sheet, row);
  });
}

function getAllRsvps_() {
  var sheet = getRsvpSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, RSVP_HEADERS.length).getValues();
  return values.filter(function(row) {
    return row[0] !== '';
  }).map(function(row) {
    return {
      token_hash: String(row[0]),
      guest: String(row[1]),
      attendance: String(row[2]),
      companions: Number(row[3]),
      submitted_at: new Date(row[4]).toISOString()
    };
  });
}

function readRsvpRecord_(sheet, row) {
  var values = sheet.getRange(row, 1, 1, RSVP_HEADERS.length).getValues()[0];
  return {
    guest: values[1],
    attendance: values[2],
    companions: Number(values[3]),
    submitted_at: new Date(values[4]).toISOString()
  };
}

function saveRsvp_(request) {
  validateTokenHash_(request.token_hash);
  validateRsvp_(request.guest, request.record);
  return withRsvpLock_(function() {
    var sheet = getRsvpSheet_();
    if (findRsvpRow_(sheet, request.token_hash) !== null) {
      return {ok: true, saved: false, duplicate: true};
    }

    var record = request.record;
    sheet.appendRow([
      request.token_hash,
      sheetSafeText_(request.guest),
      record.attendance,
      record.companions,
      new Date(record.submitted_at).toISOString()
    ]);
    return {ok: true, saved: true};
  });
}

function recordCheckinEvent_(request) {
  validateTokenHash_(request.token_hash);
  var event = request.event;
  if (!isObject_(event) ||
      ['scan', 'entry', 'reentry'].indexOf(event.action) === -1 ||
      typeof event.people_count !== 'number' ||
      Math.floor(event.people_count) !== event.people_count ||
      event.people_count < (event.action === 'scan' ? 0 : 1) ||
      event.people_count > MAX_CHECKIN_PEOPLE ||
      (event.action === 'scan' && event.people_count !== 0)) {
    throw new Error('Invalid check-in event.');
  }

  return withRsvpLock_(function() {
    var rsvpSheet = getRsvpSheet_();
    var row = findRsvpRow_(rsvpSheet, request.token_hash);
    if (row === null) return {ok: true, found: false};

    var rsvp = readRsvpRecord_(rsvpSheet, row);
    var sheet = getCheckinEventSheet_();
    var events = readCheckinEvents_(sheet, request.token_hash);
    var current = summarizeCheckin_(rsvp, events);
    if (event.action === 'entry') {
      if (rsvp.attendance !== 'Sí, asistiré') {
        return {ok: true, found: true, accepted: false, error: 'not_attending', ticket: current};
      }
      if (current.checked_in_count + event.people_count > current.authorized_count) {
        return {ok: true, found: true, accepted: false, error: 'capacity_reached', ticket: current};
      }
    }
    if (event.action === 'reentry') {
      if (current.checked_in_count === 0) {
        return {ok: true, found: true, accepted: false, error: 'no_previous_entry', ticket: current};
      }
      if (event.people_count > current.checked_in_count) {
        return {ok: true, found: true, accepted: false, error: 'reentry_exceeds_entries', ticket: current};
      }
    }

    var storedEvent = {
      action: event.action,
      occurred_at: new Date().toISOString(),
      token_hash: request.token_hash,
      guest: rsvp.guest,
      people_count: event.people_count,
      operator: 'shared_code'
    };
    sheet.appendRow([
      storedEvent.action,
      storedEvent.occurred_at,
      storedEvent.token_hash,
      sheetSafeText_(storedEvent.guest),
      storedEvent.people_count,
      storedEvent.operator
    ]);
    events.push(storedEvent);
    return {ok: true, found: true, accepted: true, ticket: summarizeCheckin_(rsvp, events)};
  });
}

function readCheckinEvents_(sheet, tokenHash) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, CHECKIN_EVENT_HEADERS.length).getValues()
    .filter(function(row) { return row[2] === tokenHash; })
    .map(function(row) {
      return {
        action: row[0],
        occurred_at: new Date(row[1]).toISOString(),
        token_hash: row[2],
        guest: row[3],
        people_count: Number(row[4]),
        operator: row[5]
      };
    });
}

function summarizeCheckin_(rsvp, events) {
  var counts = events.reduce(function(result, event) {
    if (event.action === 'scan') result.scans += 1;
    if (event.action === 'entry') result.checkedIn += event.people_count;
    if (event.action === 'reentry') result.reentries += event.people_count;
    return result;
  }, {scans: 0, checkedIn: 0, reentries: 0});
  var authorized = rsvp.attendance === 'Sí, asistiré' ? rsvp.companions + 1 : 0;
  return {
    guest: rsvp.guest,
    attendance: rsvp.attendance,
    companions: rsvp.companions,
    authorized_count: authorized,
    checked_in_count: counts.checkedIn,
    remaining_count: Math.max(authorized - counts.checkedIn, 0),
    reentry_count: counts.reentries,
    scan_count: counts.scans,
    recent_events: events.slice(-10).reverse().map(function(event) {
      return {
        action: event.action,
        occurred_at: event.occurred_at,
        people_count: event.people_count
      };
    })
  };
}

function logEvent_(event) {
  var allowedReasons = ['invalid_credentials', 'rate_limited_or_invalid_credentials'];
  if (!isObject_(event) || event.event !== 'auth_failed' ||
      (event.token_fingerprint !== null &&
       (typeof event.token_fingerprint !== 'string' ||
        !/^[a-f0-9]{16}$/.test(event.token_fingerprint))) ||
      allowedReasons.indexOf(event.reason) === -1 ||
      typeof event.occurred_at !== 'string' || event.occurred_at.length > 40 ||
      isNaN(new Date(event.occurred_at).getTime())) {
    throw new Error('Invalid event data.');
  }

  return withRsvpLock_(function() {
    var sheet = getEventSheet_();
    sheet.appendRow([
      event.event,
      new Date(event.occurred_at).toISOString(),
      event.token_fingerprint || '',
      event.reason
    ]);
    return {ok: true, logged: true};
  });
}

function validateRsvp_(guest, record) {
  if (typeof guest !== 'string' || !guest.trim() || guest.length > 200 ||
      !isObject_(record) ||
      (record.attendance !== 'Sí, asistiré' && record.attendance !== 'No podré asistir') ||
      typeof record.companions !== 'number' ||
      Math.floor(record.companions) !== record.companions ||
      record.companions < 0 || record.companions > MAX_COMPANIONS ||
      (record.attendance === 'No podré asistir' && record.companions !== 0) ||
      typeof record.submitted_at !== 'string' ||
      record.submitted_at.length > 40 ||
      isNaN(new Date(record.submitted_at).getTime())) {
    throw new Error('Invalid RSVP data.');
  }
}

function validateTokenHash_(tokenHash) {
  if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) {
    throw new Error('Invalid token fingerprint.');
  }
}

function getRsvpSheet_() {
  return getSheet_(RSVP_SHEET_NAME, RSVP_HEADERS);
}

function getEventSheet_() {
  return getSheet_(EVENT_SHEET_NAME, EVENT_HEADERS);
}

function getCheckinEventSheet_() {
  return getSheet_(CHECKIN_EVENT_SHEET_NAME, CHECKIN_EVENT_HEADERS);
}

function getSheet_(sheetName, expectedHeaders) {
  var properties = PropertiesService.getScriptProperties();
  var spreadsheetId = properties.getProperty('RSVP_SPREADSHEET_ID');
  if (!spreadsheetId) {
    throw new Error('Missing RSVP_SPREADSHEET_ID script property.');
  }

  var spreadsheet = SpreadsheetApp.openById(spreadsheetId);
  var sheet = spreadsheet.getSheetByName(sheetName);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(sheetName);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(expectedHeaders);
    return sheet;
  }

  var headers = sheet.getRange(1, 1, 1, expectedHeaders.length).getValues()[0];
  for (var index = 0; index < expectedHeaders.length; index += 1) {
    if (headers[index] !== expectedHeaders[index]) {
      throw new Error('The ' + sheetName + ' sheet has unexpected column headers.');
    }
  }
  return sheet;
}

function findRsvpRow_(sheet, tokenHash) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var match = sheet.getRange(2, 1, lastRow - 1, 1)
    .createTextFinder(tokenHash)
    .matchEntireCell(true)
    .findNext();
  return match ? match.getRow() : null;
}

function withRsvpLock_(operation) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return operation();
  } finally {
    lock.releaseLock();
  }
}

function sheetSafeText_(value) {
  return /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
}

function constantTimeEquals_(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  var difference = left.length ^ right.length;
  var length = Math.max(left.length, right.length);
  for (var index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function isObject_(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonResponse_(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}
