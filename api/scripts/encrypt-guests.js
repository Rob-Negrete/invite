// api/scripts/encrypt-guests.js
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { v4: uuidv4 } = require('uuid');
const { encryptPhone, encryptEnvelopePayload } = require('../crypto/phoneCrypto');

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

/**
 * Genera un ID aleatorio URL-safe de 8 caracteres para evitar enumeración secuencial.
 */
function generateInvitationId() {
  return uuidv4();
}

async function main() {
  if (!process.env.PHONE_ENCRYPTION_KEY) {
    console.error('Error: Falta PHONE_ENCRYPTION_KEY. Ejecuta con: node --env-file=.env scripts/encrypt-guests.js');
    process.exit(1);
  }
  if (!process.env.INVITATION_BASE_URL) {
    console.error('Error: Falta INVITATION_BASE_URL. Ejecuta con: node --env-file=.env scripts/encrypt-guests.js');
    process.exit(1);
  }

  const baseUrl = process.env.INVITATION_BASE_URL.replace(/\/+$/, '');
  const data = path.resolve(__dirname, '..', 'data');

  const inputArg = process.argv[2] || path.join(data, 'guests-input.json');
  const outputPath = path.join(data, 'guests-sheets.tsv');

  const rawContent = await fs.readFile(inputArg, 'utf8');
  const guests = JSON.parse(rawContent);

  if (!Array.isArray(guests) || guests.length === 0) {
    throw new Error('El archivo de entrada debe contener un arreglo JSON no vacío.');
  }

  const seenIds = new Set();
  const seenPhones = new Set();

  const header = [
    'token',
    'guest',
    'max_companions',
    'relationship',
    'table',
    'last4_phone',
    'type',
    'encrypted_phone',
    'active_devices',
    'token_version',
    'invitation_url'
  ].join('\t');

  const rows = [header];

  for (const [index, guest] of guests.entries()) {
    const nombre = String(guest.guest ?? '').trim();
    if (!nombre) {
      throw new Error(`Fila ${index + 1}: El campo "nombre" es obligatorio.`);
    }

    // Evita inyección de fórmulas si el nombre inicia con caracteres especiales en Sheets
    const safeNombre = /^[=+\-@]/.test(nombre) ? `'${nombre}` : nombre;

    const normalizedPhone = normalizeMxWhatsAppPhone(guest.phone);
    if (seenPhones.has(normalizedPhone)) {
      throw new Error(`Fila ${index + 1} (${nombre}): Teléfono duplicado (${normalizedPhone}).`);
    }
    seenPhones.add(normalizedPhone);

    let invitationId = guest.id ? String(guest.id).trim() : generateInvitationId();
    while (seenIds.has(invitationId)) {
      invitationId = generateInvitationId();
    }
    seenIds.add(invitationId);

    const encryptedPhone = encryptPhone(normalizedPhone);

    const maxCompanions = Number.isInteger(guest.max_companions) && guest.max_companions >= 0
      ? guest.max_companions
      : 0;

    const relationship = String(guest.relationship ?? '').trim().toUpperCase();

    const table = String(guest.table ?? '').trim();

    const last4Phone = normalizedPhone.slice(-4);

    const inviteType = maxCompanions > 0 ? 'SHARED' : 'INDIVIDUAL';

    const guestToken = invitationId;
    const envelopeToken = encryptEnvelopePayload({ t: guestToken, n: nombre });
    const invitationUrl = `${baseUrl}/#${envelopeToken}`;

    rows.push([
      invitationId,
      safeNombre,
      maxCompanions,
      relationship,
      table,
      '*' + last4Phone,
      inviteType,
      encryptedPhone,
      '0',
      '1',
      invitationUrl
    ].join('\t'));
  }

  await fs.writeFile(outputPath, rows.join('\n') + '\n', 'utf8');

  console.log(`Procesados ${guests.length} invitados correctamente.`);
  console.log(`Archivo generado: ${outputPath}`);
}

main().catch((err) => {
  console.error(`\n[Error de procesamiento] ${err.message}`);
  process.exit(1);
});