import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { cancelPgSubscriptionOrder } from '@/services/subscriptionPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const cancelSchema = z.object({
  razorpay_order_id: z.string().trim().min(1, 'razorpay_order_id is required'),
  razorpay_payment_id: z.string().trim().optional(),
  code: z.string().trim().optional(),
  reason: z.string().trim().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = cancelSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid cancel payload' },
        { status: 400 }
      );
    }

    const result = await cancelPgSubscriptionOrder({
      orderId: parsed.data.razorpay_order_id,
      paymentId: parsed.data.razorpay_payment_id,
      code: parsed.data.code,
      reason: parsed.data.reason,
    });

    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    console.error('[Subscription Cancel Order Error]:', err?.message || err);
    return NextResponse.json({ error: 'Unable to record order cancellation.' }, { status: 500 });
  }
}
