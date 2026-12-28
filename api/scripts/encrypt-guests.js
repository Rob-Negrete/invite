// api/scripts/encrypt-guests.js
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  createGuestRecord,
  generateInvitationId,
  sheetSafeGuestName
} = require('../guests/create-guest-record');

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
    let invitationId = guest.id ? String(guest.id).trim() : generateInvitationId();
    while (seenIds.has(invitationId)) {
      invitationId = generateInvitationId();
    }
    seenIds.add(invitationId);

    const {record, normalizedPhone} = createGuestRecord(guest, {
      invitationBaseUrl: baseUrl,
      id: invitationId
    });
    if (seenPhones.has(normalizedPhone)) {
      throw new Error(`Fila ${index + 1} (${record.guest}): Teléfono duplicado (${normalizedPhone}).`);
    }
    seenPhones.add(normalizedPhone);

    rows.push([
      record.token,
      sheetSafeGuestName(record.guest),
      record.max_companions,
      record.relationship,
      record.table,
      '*' + record.last4_phone,
      record.type,
      record.encrypted_phone,
      String(record.active_devices),
      String(record.token_version),
      record.invitation_url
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