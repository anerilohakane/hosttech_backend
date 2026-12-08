import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import {
  createRazorpayOrderForUser,
  PaymentHttpError,
} from '@/services/razorpayPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const createOrderSchema = z.object({
  rentRecordId: z.string().trim().optional(),
  securityDepositId: z.string().trim().optional(),
  residentId: z.string().trim().optional(),
  paymentPurpose: z
    .enum([
      'MONTHLY_RENT',
      'QUARTERLY_RENT',
      'YEARLY_RENT',
      'SECURITY_DEPOSIT',
      'RENT_AND_DEPOSIT',
      'OTHER',
    ])
    .optional(),
  planType: z.enum(['monthly', 'quarterly', 'yearly']).optional(),
});

export async function POST(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json();
    const parsed = createOrderSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid order request payload' },
        { status: 400 }
      );
    }

    const result = await createRazorpayOrderForUser({
      user: auth.user,
      residentIdInput: parsed.data.residentId,
      rentRecordId: parsed.data.rentRecordId,
      securityDepositId: parsed.data.securityDepositId,
      purposeInput: parsed.data.paymentPurpose,
      planTypeInput: parsed.data.planType,
    });

    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Create Razorpay Order Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Unable to create Razorpay payment order right now.' },
      { status: 500 }
    );
  }
}
