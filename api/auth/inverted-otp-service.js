const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const {decryptPhone} = require('../crypto/phoneCrypto');
const {createChallengeStore} = require('./challenge-store');
const {normalizeMxPhone10, safeEqualString} = require('./meta-webhook');
const {sendTextWhatsApp} = require('./whatsapp');

const MAX_VERIFY_ATTEMPTS = 5;
const CHALLENGE_REGEX = /\bLORY-[A-Z0-9]{4,8}\b/i;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function createInvertedOtpService({
  guests = [],
  getGuests = () => guests,
  jwtSecret,
  displayPhone = process.env.WHATSAPP_DISPLAY_PHONE || '',
  challengeStore = createChallengeStore(),
  sendText = sendTextWhatsApp
}) {
  function findGuestByPhone10(phone10) {
    for (const guest of getGuests()) {
      if (!guest.encrypted_phone) continue;
      try {
        const plain = decryptPhone(guest.encrypted_phone);
        if (normalizeMxPhone10(plain) === phone10) {
          return guest;
        }
      } catch {
        // Ignore malformed encrypted_phone entries
      }
    }
    return null;
  }

  return {
    createSession(guestTokenHint) {
      const challenge = challengeStore.createPending();
      const cleanDisplay = String(displayPhone).replace(/\D/g, '');
      const text = encodeURIComponent(`Acceso ${challenge.challengeId}`);
      const whatsappUrl = `https://wa.me/${cleanDisplay}?text=${text}`;

      if (process.env.WHATSAPP_MOCK === 'true' && process.env.NODE_ENV !== 'production') {
        const currentGuests = getGuests();
        const guest = (guestTokenHint && currentGuests.find((g) => g.token === guestTokenHint)) || currentGuests[0];
        if (guest) {
          const mockOtp = '123456';
          challengeStore.update(challenge.challengeId, {
            status: 'OTP_SENT',
            otpHash: sha256Hex(mockOtp),
            guestToken: guest.token
          });
          console.log(`[WhatsApp Mock] Sesión ${challenge.challengeId} lista para ${guest.guest}. Usa el código: ${mockOtp}`);
        }
      }

      return {
        challengeId: challenge.challengeId,
        expiresInSeconds: challenge.expiresInSeconds,
        whatsappUrl
      };
    },

    async handleIncomingMessage({id, from, body}) {
      if (challengeStore.hasProcessedMessage(id)) {
        return {ignored: true, reason: 'duplicate_message'};
      }
      challengeStore.markMessageProcessed(id);

      const match = String(body || '').match(CHALLENGE_REGEX);
      if (!match) {
        return {ignored: true, reason: 'no_challenge_id'};
      }

      const challengeId = match[0].toUpperCase();
      const challenge = challengeStore.get(challengeId);
      if (!challenge || challenge.status !== 'PENDING') {
        await sendText(
          from,
          'Tu código de acceso expiró o ya no es válido. Solicita uno nuevo desde la invitación.'
        );
        return {ok: false, reason: 'challenge_not_pending'};
      }

      const sender10 = normalizeMxPhone10(from);
      const guest = findGuestByPhone10(sender10);
      if (!guest) {
        await sendText(
          from,
          'No pudimos validar tu número en la lista de invitados. Verifica que escribes desde el teléfono registrado.'
        );
        return {ok: false, reason: 'guest_not_found'};
      }

      const otp = String(crypto.randomInt(100000, 1000000));
      challengeStore.update(challengeId, {
        status: 'OTP_SENT',
        otpHash: sha256Hex(otp),
        guestToken: guest.token
      });

      await sendText(
        from,
        `Tu código de acceso para la invitación es: ${otp}\nVálido por 10 minutos.`
      );

      return {ok: true, challengeId, guestToken: guest.token};
    },

    verifyOtp(challengeId, otp) {
      if (typeof challengeId !== 'string' || typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
        return {ok: false, status: 400, error: 'Código o sesión de verificación inválida.'};
      }

      const normalizedId = challengeId.trim().toUpperCase();
      const challenge = challengeStore.get(normalizedId);
      if (!challenge || challenge.status !== 'OTP_SENT') {
        return {ok: false, status: 401, error: 'El código expiró o aún no ha sido generado.'};
      }

      if (challenge.attempts >= MAX_VERIFY_ATTEMPTS) {
        challengeStore.delete(normalizedId);
        return {ok: false, status: 429, error: 'Demasiados intentos fallidos. Solicita un nuevo código.'};
      }

      const candidateHash = sha256Hex(otp);
      if (!safeEqualString(candidateHash, challenge.otpHash)) {
        const nextAttempts = challenge.attempts + 1;
        if (nextAttempts >= MAX_VERIFY_ATTEMPTS) {
          challengeStore.delete(normalizedId);
          return {ok: false, status: 429, error: 'Demasiados intentos fallidos. Solicita un nuevo código.'};
        }
        challengeStore.update(normalizedId, {attempts: nextAttempts});
        return {ok: false, status: 401, error: 'Código incorrecto.'};
      }

      const guest = getGuests().find((g) => g.token === challenge.guestToken);
      challengeStore.delete(normalizedId);

      if (!guest) {
        return {ok: false, status: 401, error: 'Invitado no encontrado.'};
      }

      const tokenVersion = Number.isSafeInteger(guest.token_version) ? guest.token_version : 1;
      const accessToken = jwt.sign(
        {token: guest.token, token_version: tokenVersion, role: 'guest'},
        jwtSecret,
        {expiresIn: '30d'}
      );

      return {
        ok: true,
        accessToken,
        guest,
        tokenHash: sha256Hex(guest.token)
      };
    }
  };
}

module.exports = {createInvertedOtpService};
