import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { verifyAndCompleteSubscriptionRenewal } from '@/services/subscriptionRenewalService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const verifyRenewSchema = z.object({
  razorpay_order_id: z.string().trim().min(1),
  razorpay_payment_id: z.string().trim().min(1),
  razorpay_signature: z.string().trim().min(1),
});

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json();
    const parsed = verifyRenewSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid verification payload' },
        { status: 400 }
      );
    }

    const result = await verifyAndCompleteSubscriptionRenewal({
      user: auth.user,
      orderId: parsed.data.razorpay_order_id,
      paymentId: parsed.data.razorpay_payment_id,
      signature: parsed.data.razorpay_signature,
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Renew Subscription Verify Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Subscription renewal verification failed.' },
      { status: 500 }
    );
  }
}
