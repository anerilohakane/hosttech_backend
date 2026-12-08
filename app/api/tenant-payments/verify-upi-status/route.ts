import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import { ScopeHttpError } from '@/lib/ownerScope';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { verifyTenantUpiPaymentStatus } from '@/services/upiVerificationService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const verifyUpiSchema = z.object({
  transactionReference: z.string().trim().min(1, 'transactionReference is required'),
});

export async function POST(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json();
    const parsed = verifyUpiSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid verification request' },
        { status: 400 }
      );
    }

    const result = await verifyTenantUpiPaymentStatus({
      user: auth.user,
      transactionReference: parsed.data.transactionReference,
    });

    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    if (err instanceof PaymentHttpError || err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Verify UPI Status Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Unable to check UPI transaction status.' },
      { status: 500 }
    );
  }
}
