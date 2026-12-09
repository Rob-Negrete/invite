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

module.exports = {
  encryptPhone,
  decryptPhone
};