const MIN_SHARED_SECRET_LENGTH = 32;
const REQUEST_TIMEOUT_MS = 15000;

function createAppsScriptRsvpStore({url, secret}) {
  if (typeof url !== 'string' || !url.trim() ||
      typeof secret !== 'string' || secret.length < MIN_SHARED_SECRET_LENGTH || secret.length > 256) {
    throw new Error('Apps Script RSVP requires a URL and a 32-256 character shared secret.');
  }

  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error('GAS_RSVP_URL must be a valid URL.');
  }

  const isDeployed = ['production', 'preview'].includes(process.env.NODE_ENV) || Boolean(process.env.RENDER);
  const isLoopbackHttp = !isDeployed &&
    endpoint.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !isLoopbackHttp) {
    throw new Error('GAS_RSVP_URL must use HTTPS.');
  }

  async function request(action, payload, {allowErrors = []} = {}) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({action, secret, ...payload}),
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`Apps Script RSVP request failed with HTTP ${response.status}.`);
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('Apps Script RSVP endpoint returned invalid JSON.');
    }
    if (!result || typeof result !== 'object') {
      throw new Error('Apps Script RSVP endpoint rejected the request.');
    }
    if (result.ok !== true) {
      if (allowErrors.includes(result.error)) {
        return result;
      }
      throw new Error('Apps Script RSVP endpoint rejected the request.');
    }
    return result;
  }

  function validateTokenHash(tokenHash) {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) {
      throw new Error('A SHA-256 token fingerprint is required for RSVP storage.');
    }
  }

  return {
    async getGuests() {
      const result = await request('get_guests', {});
      if (!Array.isArray(result.guests) || result.guests.length === 0) {
        throw new Error('Apps Script returned an empty or invalid guest roster.');
      }
      return result.guests;
    },

    async addGuest(guest) {
      const result = await request('add_guest', {guest});
      if (result.saved === true) return true;
      if (result.saved === false && result.duplicate === true) return false;
      throw new Error('Apps Script returned an invalid add_guest result.');
    },

    async incrementActiveDevices(token, tokenVersion) {
      const result = await request(
        'increment_active_devices',
        {token, token_version: tokenVersion},
        {allowErrors: ['invalid_token', 'token_version_mismatch', 'max_devices_reached', 'guest_not_found']}
      );
      return result;
    },

    async has(tokenHash) {
      validateTokenHash(tokenHash);
      const result = await request('has_rsvp', {token_hash: tokenHash});
      if (typeof result.confirmed !== 'boolean') {
        throw new Error('Apps Script RSVP endpoint returned an invalid confirmation state.');
      }
      return result.confirmed;
    },

    async get(tokenHash) {
      validateTokenHash(tokenHash);
      const result = await request('get_rsvp', {token_hash: tokenHash});
      if (typeof result.found !== 'boolean' ||
          (result.found && (!result.record || typeof result.record !== 'object'))) {
        throw new Error('Apps Script RSVP endpoint returned an invalid RSVP record.');
      }
      return result.found ? result.record : null;
    },

    async getAllRsvps() {
      const result = await request('get_all_rsvps', {});
      if (!Array.isArray(result.rsvps)) {
        throw new Error('Apps Script RSVP endpoint returned an invalid RSVP list.');
      }
      return result.rsvps;
    },

    async save(tokenHash, guest, record) {
      validateTokenHash(tokenHash);
      const result = await request('save_rsvp', {
        token_hash: tokenHash,
        guest,
        record
      });
      if (result.saved === true) return true;
      if (result.saved === false && result.duplicate === true) return false;
      throw new Error('Apps Script RSVP endpoint returned an invalid save result.');
    },

    async recordCheckinEvent(tokenHash, event) {
      validateTokenHash(tokenHash);
      const result = await request('record_checkin_event', {
        token_hash: tokenHash,
        event
      });
      if (result.found === false) return {found: false};
      if (result.found !== true || typeof result.accepted !== 'boolean' ||
          (result.accepted && (!result.ticket || typeof result.ticket !== 'object')) ||
          (!result.accepted && typeof result.error !== 'string')) {
        throw new Error('Apps Script RSVP endpoint returned an invalid check-in result.');
      }
      return {
        found: true,
        accepted: result.accepted,
        ...(result.error ? {error: result.error} : {}),
        ticket: result.ticket
      };
    },

    async logEvent(event) {
      const result = await request('log_event', {event});
      if (result.logged !== true) {
        throw new Error('Apps Script RSVP endpoint returned an invalid event log result.');
      }
    }
  };
}

module.exports = {createAppsScriptRsvpStore};
