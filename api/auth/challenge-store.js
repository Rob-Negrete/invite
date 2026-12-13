const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function generateChallengeId(prefix = 'LORY', length = 4) {
  const bytes = crypto.randomBytes(length);
  let suffix = '';
  for (let i = 0; i < length; i += 1) {
    suffix += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return `${prefix}-${suffix}`;
}

function createChallengeStore({ttlMs = DEFAULT_TTL_MS} = {}) {
  const challenges = new Map();
  const processedMessageIds = new Map();

  function pruneExpired(now = Date.now()) {
    for (const [id, entry] of challenges) {
      if (entry.expiresAt <= now) challenges.delete(id);
    }
    for (const [msgId, expiresAt] of processedMessageIds) {
      if (expiresAt <= now) processedMessageIds.delete(msgId);
    }
  }

  return {
    createPending() {
      const now = Date.now();
      pruneExpired(now);
      let challengeId = generateChallengeId();
      while (challenges.has(challengeId)) {
        challengeId = generateChallengeId();
      }
      const entry = {
        challengeId,
        status: 'PENDING',
        attempts: 0,
        expiresAt: now + ttlMs,
        otpHash: null,
        guestToken: null
      };
      challenges.set(challengeId, entry);
      return {...entry, expiresInSeconds: Math.floor(ttlMs / 1000)};
    },

    get(challengeId) {
      const now = Date.now();
      pruneExpired(now);
      return challenges.get(challengeId) || null;
    },

    update(challengeId, patch) {
      const existing = challenges.get(challengeId);
      if (!existing) return null;
      const updated = {...existing, ...patch};
      challenges.set(challengeId, updated);
      return updated;
    },

    delete(challengeId) {
      return challenges.delete(challengeId);
    },

    hasProcessedMessage(messageId) {
      const now = Date.now();
      pruneExpired(now);
      return processedMessageIds.has(messageId);
    },

    markMessageProcessed(messageId, messageTtlMs = 24 * 60 * 60 * 1000) {
      processedMessageIds.set(messageId, Date.now() + messageTtlMs);
    }
  };
}

module.exports = {
  createChallengeStore,
  generateChallengeId
};
