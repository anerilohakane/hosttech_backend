import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { createPgSubscriptionOrder } from '@/services/subscriptionPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const subscriptionOrderSchema = z.object({
  ownerName: z.string().trim().min(1, 'Owner name is required'),
  email: z.string().trim().email('Valid email address is required'),
  phone: z.string().trim().min(6, 'Valid phone number is required'),
  password: z.string().optional(),
  pgName: z.string().trim().min(1, 'PG name is required'),
  pgType: z.enum(['Coliving', 'Gents', 'Ladies']).optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  pincode: z.string().optional(),
  floorsCount: z.coerce.number().optional(),
  roomsPerFloor: z.coerce.number().optional(),
  baseRent: z.coerce.number().optional(),
  rent2Sharing: z.coerce.number().optional(),
  rent3Sharing: z.coerce.number().optional(),
  rent4Sharing: z.coerce.number().optional(),
  chargeElectricity: z.boolean().optional(),
  electricityRate: z.coerce.number().optional(),
  facilities: z.array(z.string()).optional(),
  bankDetails: z
    .object({
      accountName: z.string().optional(),
      bankName: z.string().optional(),
      accountNumber: z.string().optional(),
      ifscCode: z.string().optional(),
    })
    .optional(),
  accountName: z.string().optional(),
  bankName: z.string().optional(),
  accountNumber: z.string().optional(),
  ifscCode: z.string().optional(),
  upiId: z.string().optional(),
  planId: z.string().trim().min(1),
  billingCycle: z.enum(['monthly', 'yearly']),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = subscriptionOrderSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid registration payload' },
        { status: 400 }
      );
    }

    const result = await createPgSubscriptionOrder(parsed.data as any);
    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (err: any) {
    if (err instanceof PaymentHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    console.error('[Subscription Create Order Error]:', err?.message || err);
    return NextResponse.json(
      { error: 'Unable to initiate Razorpay subscription checkout right now.' },
      { status: 500 }
    );
  }
}
