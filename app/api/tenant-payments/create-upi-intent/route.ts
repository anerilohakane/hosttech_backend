import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { createTenantUpiIntent } from '@/services/tenantUpiPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const createUpiIntentSchema = z.object({
  bookingId: z.string().trim().optional(),
  rentRecordId: z.string().trim().optional(),
});

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['resident']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const parsed = createUpiIntentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid UPI intent request payload' },
        { status: 400 }
      );
    }

    const result = await createTenantUpiIntent({
      user: auth.user,
      bookingId: parsed.data.bookingId || parsed.data.rentRecordId,
    });

    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Create UPI Intent Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Unable to initiate UPI payment intent right now.' },
      { status: 500 }
    );
  }
}
