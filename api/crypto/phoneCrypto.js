// api/utils/phoneCrypto.js
const crypto = require('node:crypto');

const ALGORITHM = 'aes-256-gcm';

function getKey() {
  const hexKey = process.env.PHONE_ENCRYPTION_KEY;
  if (!hexKey || hexKey.length !== 64) {
    throw new Error('PHONE_ENCRYPTION_KEY debe ser un string hexadecimal de 64 caracteres (32 bytes)');
  }
  return Buffer.from(hexKey, 'hex');
}

function encryptPhone(plainPhone) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(plainPhone, 'utf8'),
    cipher.final()
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptPhone(encryptedPayload) {
  const [ivHex, authTagHex, cipherHex] = encryptedPayload.split(':');
  if (!ivHex || !authTagHex || !cipherHex) {
    throw new Error('Formato de teléfono cifrado inválido');
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    getKey(),
    Buffer.from(ivHex, 'hex')
  );
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherHex, 'hex')),
    decipher.final()
  ]);

  return decrypted.toString('utf8');
}

function encryptEnvelopePayload({ t, n }) {
  if (typeof t !== 'string' || !t.trim() || typeof n !== 'string' || !n.trim()) {
    throw new Error('Payload del sobre inválido: "t" y "n" deben ser strings no vacíos.');
  }
  const payloadJson = JSON.stringify({ t: t.trim(), n: n.trim() });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(payloadJson, 'utf8'),
    cipher.final()
  ]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([iv, authTag, encrypted]).toString('base64url');
}

function decryptEnvelopePayload(blob) {
  if (typeof blob !== 'string' || !blob) {
    throw new Error('Token de sobre inválido.');
  }
  let buf;
  try {
    buf = Buffer.from(blob, 'base64url');
  } catch {
    throw new Error('Formato base64url inválido.');
  }
  if (buf.length < 29) {
    throw new Error('Longitud de datos cifrados insuficiente.');
  }

  const iv = buf.subarray(0, 12);
  const authTag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);

  let decryptedJson;
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), iv);
    decipher.setAuthTag(authTag);
    decryptedJson = Buffer.concat([
      decipher.update(encrypted),
      decipher.final()
    ]).toString('utf8');
  } catch {
    throw new Error('Fallo al descifrar el sobre.');
  }

  let payload;
  try {
    payload = JSON.parse(decryptedJson);
  } catch {
    throw new Error('JSON del sobre inválido.');
  }

  if (!payload || typeof payload !== 'object' ||
      typeof payload.t !== 'string' || !payload.t.trim() ||
      typeof payload.n !== 'string' || !payload.n.trim()) {
    throw new Error('Contenido del sobre inválido.');
  }

  return { t: payload.t.trim(), n: payload.n.trim() };
}

module.exports = {
  encryptPhone,
  decryptPhone,
  encryptEnvelopePayload,
  decryptEnvelopePayload
};