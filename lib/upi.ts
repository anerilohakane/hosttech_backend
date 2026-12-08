import crypto from 'crypto';

const UPI_VPA_REGEX = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

export function normalizeUpiId(upiId?: string | null): string {
  return (upiId || '').trim().toLowerCase();
}

/**
 * Validates UPI ID syntax only (format check != bank account ownership verification).
 */
export function isValidUpiIdFormat(upiId?: string | null): boolean {
  const clean = normalizeUpiId(upiId);
  if (!clean) return false;
  return UPI_VPA_REGEX.test(clean);
}

/**
 * Generates a unique NPCI-compatible transaction reference (max 35 alphanumeric chars).
 */
export function generateUpiTransactionRef(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `HTUPI${ts}${rand}`.slice(0, 35);
}

/**
 * Builds a standard NPCI UPI Intent URI with pa, pn, tr, tn, am, cu.
 */
export function buildUpiIntentUri({
  payeeVpa,
  payeeName,
  transactionRef,
  transactionNote,
  amountRupees,
  currency = 'INR',
}: {
  payeeVpa: string;
  payeeName: string;
  transactionRef: string;
  transactionNote: string;
  amountRupees: number;
  currency?: string;
}): string {
  const params = new URLSearchParams({
    pa: normalizeUpiId(payeeVpa),
    pn: (payeeName || 'HostTech PG').trim().slice(0, 50),
    tr: transactionRef.trim(),
    tn: (transactionNote || 'HostTech Rent Payment').trim().slice(0, 80),
    am: Number(amountRupees).toFixed(2),
    cu: currency,
  });
  return `upi://pay?${params.toString()}`;
}
