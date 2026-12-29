const crypto = require('node:crypto');

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function verifyWebhookHandshake(query, expectedVerifyToken) {
  const mode = query.get('hub.mode');
  const token = query.get('hub.verify_token');
  const challenge = query.get('hub.challenge');
  if (mode !== 'subscribe' || !expectedVerifyToken || !challenge) {
    return {ok: false};
  }
  if (!safeEqualString(token, expectedVerifyToken)) {
    return {ok: false};
  }
  return {ok: true, challenge};
}

function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret) return true;
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const receivedHex = signatureHeader.slice(7);
  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');
  return safeEqualString(receivedHex, expectedHex);
}

function normalizeMxPhone10(rawPhone) {
  const digits = String(rawPhone ?? '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('52')) return digits.slice(2);
  if (digits.length === 13 && digits.startsWith('521')) return digits.slice(3);
  return digits.slice(-10);
}

function extractIncomingMessages(payload) {
  const results = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const messages = Array.isArray(change?.value?.messages) ? change.value.messages : [];
      for (const msg of messages) {
        if (msg?.type === 'text' && msg?.from && msg?.text?.body && msg?.id) {
          results.push({
            id: String(msg.id),
            from: String(msg.from),
            body: String(msg.text.body)
          });
        }
      }
    }
  }
  return results;
}

function extractMessageStatuses(payload) {
  const results = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const statuses = Array.isArray(change?.value?.statuses) ? change.value.statuses : [];
      for (const item of statuses) {
        if (!item?.id || !item?.status) continue;
        const rawErrors = Array.isArray(item.errors) ? item.errors : [];
        const errors = rawErrors.map((err) => ({
          code: err?.code ?? null,
          title: err?.title ? String(err.title) : '',
          message: err?.message ? String(err.message) : '',
          details: err?.error_data?.details ? String(err.error_data.details) : ''
        }));
        results.push({
          id: String(item.id),
          status: String(item.status),
          recipientLast4: item.recipient_id ? String(item.recipient_id).slice(-4) : '',
          timestamp: item.timestamp ? String(item.timestamp) : '',
          errors
        });
      }
    }
  }
  return results;
}

module.exports = {
  extractIncomingMessages,
  extractMessageStatuses,
  normalizeMxPhone10,
  safeEqualString,
  verifyMetaSignature,
  verifyWebhookHandshake
};
