import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { createSubscriptionRenewalOrder } from '@/services/subscriptionRenewalService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const renewOrderSchema = z.object({
  planId: z.string().trim().optional(),
  billingCycle: z.enum(['monthly', 'yearly']).optional(),
});

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const parsed = renewOrderSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid renewal order payload' },
        { status: 400 }
      );
    }

    const result = await createSubscriptionRenewalOrder({
      user: auth.user,
      planIdInput: parsed.data.planId,
      billingCycleInput: parsed.data.billingCycle,
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Renew Subscription Order Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Unable to create Razorpay renewal order.' },
      { status: 500 }
    );
  }
}
