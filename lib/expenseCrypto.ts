import crypto from 'crypto';

function getAesKey(): Buffer {
  const raw = process.env.BANK_ENCRYPTION_KEY || process.env.JWT_SECRET || 'hosttech_default_fallback_key_32_chars!';
  return crypto.createHash('sha256').update(raw).digest();
}

export function maskBankAccountNumber(accountNumber?: string | null): string {
  const clean = String(accountNumber || '').replace(/[\s-]+/g, '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return clean;
  return `${'X'.repeat(clean.length - 4)}${clean.slice(-4)}`;
}

export function encryptSensitiveString(plainText?: string | null): string {
  const clean = String(plainText || '').trim();
  if (!clean) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSensitiveString(cipherText?: string | null): string {
  const clean = String(cipherText || '').trim();
  if (!clean || !clean.includes(':')) return '';
  try {
    const [ivHex, tagHex, dataHex] = clean.split(':');
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getAesKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}
