import crypto from 'crypto';
import Razorpay from 'razorpay';

let cachedClient: Razorpay | null = null;
let cachedKeyId = '';
let cachedKeySecret = '';

export function getRazorpayConfig() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  return { keyId, keySecret, webhookSecret };
}

export function getRazorpayKeyId(): string {
  const { keyId } = getRazorpayConfig();
  if (!keyId) {
    throw new Error('Payment gateway key is not configured on the server.');
  }
  return keyId;
}

export function getRazorpayClient(): Razorpay {
  const { keyId, keySecret } = getRazorpayConfig();
  if (!keyId || !keySecret) {
    throw new Error('Razorpay server credentials are missing from environment configuration.');
  }
  if (!cachedClient || cachedKeyId !== keyId || cachedKeySecret !== keySecret) {
    cachedClient = new Razorpay({
      key_id: keyId,
      key_secret: keySecret,
    });
    cachedKeyId = keyId;
    cachedKeySecret = keySecret;
  }
  return cachedClient;
}

function timingSafeHexCompare(expectedHex: string, receivedHex: string): boolean {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  const normalizedReceived = receivedHex.trim().toLowerCase();
  if (!normalizedExpected || !normalizedReceived) return false;

  const expectedBuf = Buffer.from(normalizedExpected, 'utf8');
  const receivedBuf = Buffer.from(normalizedReceived, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Verifies the Checkout response signature returned to the client:
 * HMAC_SHA256(razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET)
 */
export function verifyRazorpayPaymentSignature({
  orderId,
  paymentId,
  signature,
}: {
  orderId: string;
  paymentId: string;
  signature: string;
}): boolean {
  const { keySecret } = getRazorpayConfig();
  if (!keySecret || !orderId || !paymentId || !signature) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId.trim()}|${paymentId.trim()}`, 'utf8')
    .digest('hex');

  return timingSafeHexCompare(expectedSignature, signature);
}

/**
 * Verifies incoming Razorpay webhook signature using exact raw request payload:
 * HMAC_SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)
 */
export function verifyRazorpayWebhookSignature(rawBody: string, signature: string): boolean {
  const { webhookSecret } = getRazorpayConfig();
  if (!webhookSecret || !rawBody || !signature) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody, 'utf8')
    .digest('hex');

  return timingSafeHexCompare(expectedSignature, signature);
}

/**
 * Strips sensitive card/payment fields while keeping non-sensitive diagnostic info.
 */
export function sanitizeRazorpayPaymentSnapshot(payment: any) {
  if (!payment || typeof payment !== 'object') return undefined;
  return {
    id: payment.id,
    order_id: payment.order_id,
    status: payment.status,
    method: payment.method,
    amount: payment.amount,
    currency: payment.currency,
    captured: payment.captured,
    bank: payment.bank || undefined,
    wallet: payment.wallet || undefined,
    vpa: payment.vpa ? `${String(payment.vpa).slice(0, 3)}***` : undefined,
    cardNetwork: payment.card?.network || undefined,
    cardType: payment.card?.type || undefined,
    cardLast4: payment.card?.last4 || undefined,
    fee: payment.fee,
    tax: payment.tax,
    error_code: payment.error_code || undefined,
    error_description: payment.error_description || undefined,
    created_at: payment.created_at,
  };
}

export function extractSafeRazorpayError(err: any): string {
  if (err?.error?.description) return String(err.error.description);
  if (err?.message) return String(err.message);
  return 'Payment gateway request failed. Please try again.';
}
