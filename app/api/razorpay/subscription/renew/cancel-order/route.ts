import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { cancelSubscriptionRenewalOrder } from '@/services/subscriptionRenewalService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const cancelRenewSchema = z.object({
  razorpay_order_id: z.string().trim().min(1),
  razorpay_payment_id: z.string().trim().optional(),
  code: z.string().trim().optional(),
  reason: z.string().trim().optional(),
});

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json();
    const parsed = cancelRenewSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid cancel payload' },
        { status: 400 }
      );
    }

    const result = await cancelSubscriptionRenewalOrder({
      user: auth.user,
      orderId: parsed.data.razorpay_order_id,
      paymentId: parsed.data.razorpay_payment_id,
      code: parsed.data.code,
      reason: parsed.data.reason,
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: 'Unable to update renewal order status.' }, { status: 500 });
  }
}
