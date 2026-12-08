import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { verifyRazorpayWebhookSignature } from '@/lib/razorpay';
import { processRazorpayWebhookEvent } from '@/services/razorpayPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let rawBody = '';
  try {
    rawBody = await req.text();
  } catch {
    return NextResponse.json({ error: 'Unable to read request body.' }, { status: 400 });
  }

  const signature = req.headers.get('x-razorpay-signature') || '';
  if (!rawBody || !signature) {
    return NextResponse.json(
      { error: 'Missing webhook payload or X-Razorpay-Signature header.' },
      { status: 400 }
    );
  }

  // Verify signature against the exact unparsed raw request body
  const isValidSignature = verifyRazorpayWebhookSignature(rawBody, signature);
  if (!isValidSignature) {
    return NextResponse.json({ error: 'Invalid webhook signature.' }, { status: 401 });
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON webhook payload.' }, { status: 400 });
  }

  const headerEventId = (req.headers.get('x-razorpay-event-id') || '').trim();
  const payloadEventId = typeof payload?.event_id === 'string' ? payload.event_id.trim() : '';
  const eventId =
    headerEventId ||
    payloadEventId ||
    `sha256_${crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex')}`;

  try {
    const result = await processRazorpayWebhookEvent({ eventId, payload });
    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    console.error('[Razorpay Webhook Processing Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Temporary error processing webhook event.' },
      { status: 500 }
    );
  }
}
