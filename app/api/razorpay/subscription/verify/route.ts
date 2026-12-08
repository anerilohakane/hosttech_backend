import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { verifyAndCompletePgSubscription } from '@/services/subscriptionPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const verifySchema = z.object({
  razorpay_order_id: z.string().trim().min(1, 'razorpay_order_id is required'),
  razorpay_payment_id: z.string().trim().min(1, 'razorpay_payment_id is required'),
  razorpay_signature: z.string().trim().min(1, 'razorpay_signature is required'),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = verifySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid verification payload' },
        { status: 400 }
      );
    }

    const result = await verifyAndCompletePgSubscription({
      orderId: parsed.data.razorpay_order_id,
      paymentId: parsed.data.razorpay_payment_id,
      signature: parsed.data.razorpay_signature,
    });

    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Subscription Verify Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Unable to verify subscription payment.' },
      { status: 500 }
    );
  }
}
