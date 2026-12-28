const {v4: uuidv4} = require('uuid');
const {RELATIONSHIPS} = require('../auth/service');
const {encryptPhone, encryptEnvelopePayload} = require('../crypto/phoneCrypto');

const ALLOWED_RELATIONSHIPS = new Set(RELATIONSHIPS);
const MAX_COMPANIONS = 50;

/**
 * Normaliza números celulares de México al formato E.164 de WhatsApp (+521 + 10 dígitos).
 * Acepta entradas como: "55 1234 5678", "525512345678", "+5215512345678".
 */
function normalizeMxWhatsAppPhone(rawPhone) {
  const digits = String(rawPhone ?? '').replace(/\D/g, '');

  let normalized;
  if (digits.length === 10) {
    normalized = `+521${digits}`;
  } else if (digits.length === 12 && digits.startsWith('52')) {
    normalized = `+521${digits.slice(2)}`;
  } else if (digits.length === 13 && digits.startsWith('521')) {
    normalized = `+${digits}`;
  } else {
    throw new Error(`Longitud o prefijo inválido ("${rawPhone}"). Se esperan 10 dígitos nacionales o prefijo +521.`);
  }

  if (!/^\+521\d{10}$/.test(normalized)) {
    throw new Error(`Formato final inválido: ${normalized}`);
  }

  return normalized;
}

function generateInvitationId() {
  return uuidv4();
}

function sheetSafeGuestName(name) {
  return /^[=+\-@]/.test(name) ? `'${name}` : name;
}

/**
 * Valida, normaliza y cifra un registro de invitado listo para el padrón y Google Sheets.
 */
function createGuestRecord(input, {invitationBaseUrl, id} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Los datos del invitado deben ser un objeto.');
  }
  if (typeof invitationBaseUrl !== 'string' || !invitationBaseUrl.trim()) {
    throw new Error('Falta INVITATION_BASE_URL o PUBLIC_BASE_URL.');
  }

  const baseUrl = invitationBaseUrl.trim().replace(/\/+$/, '');
  let parsedBaseUrl;
  try {
    parsedBaseUrl = new URL(baseUrl);
  } catch {
    throw new Error('La URL base de la invitación no es válida.');
  }
  if (!['http:', 'https:'].includes(parsedBaseUrl.protocol)) {
    throw new Error('La URL base de la invitación debe usar HTTP o HTTPS.');
  }

  const guestName = String(input.guest ?? '').trim();
  if (!guestName) {
    throw new Error('El nombre del invitado es obligatorio.');
  }
  if (guestName.length > 200) {
    throw new Error('El nombre del invitado no debe exceder 200 caracteres.');
  }

  const normalizedPhone = normalizeMxWhatsAppPhone(input.phone);

  const rawMaxCompanions = input.max_companions === undefined || input.max_companions === ''
    ? 0
    : Number(input.max_companions);
  if (!Number.isInteger(rawMaxCompanions) || rawMaxCompanions < 0 || rawMaxCompanions > MAX_COMPANIONS) {
    throw new Error(`El máximo de acompañantes debe ser un entero entre 0 y ${MAX_COMPANIONS}.`);
  }

  const relationship = String(input.relationship ?? '').trim().toUpperCase();
  if (!ALLOWED_RELATIONSHIPS.has(relationship)) {
    throw new Error('La relación con la festejada no es válida.');
  }

  const table = String(input.table ?? '').trim();
  if (table.length > 64) {
    throw new Error('La mesa no debe exceder 64 caracteres.');
  }

  const token = id ? String(id).trim() : generateInvitationId();
  if (!token || token.length > 128) {
    throw new Error('El token de invitación no es válido.');
  }

  const last4Phone = normalizedPhone.slice(-4);
  const type = rawMaxCompanions > 0 ? 'SHARED' : 'INDIVIDUAL';
  const encryptedPhone = encryptPhone(normalizedPhone);
  const envelopeToken = encryptEnvelopePayload({t: token, n: guestName});
  const invitationUrl = `${baseUrl}/#${envelopeToken}`;

  return {
    record: {
      token,
      guest: guestName,
      max_companions: rawMaxCompanions,
      relationship,
      table,
      last4_phone: last4Phone,
      type,
      encrypted_phone: encryptedPhone,
      active_devices: 0,
      token_version: 1,
      invitation_url: invitationUrl
    },
    normalizedPhone
  };
}

module.exports = {
  createGuestRecord,
  generateInvitationId,
  normalizeMxWhatsAppPhone,
  sheetSafeGuestName
};
