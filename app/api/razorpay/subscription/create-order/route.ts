import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { PaymentHttpError } from '@/services/razorpayPaymentService';
import { createPgSubscriptionOrder } from '@/services/subscriptionPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const subscriptionOrderSchema = z.object({
  ownerName: z.string().trim().min(2, 'Owner name must be at least 2 characters'),
  email: z.string().trim().email('Valid email address is required'),
  phone: z
    .string()
    .trim()
    .refine((v) => v.replace(/\D/g, '').length >= 10 && v.replace(/\D/g, '').length <= 13, {
      message: 'Valid 10-digit mobile number is required',
    }),
  password: z.string().optional(),
  pgName: z.string().trim().min(2, 'PG name must be at least 2 characters'),
  pgType: z.enum(['Coliving', 'Gents', 'Ladies']).optional(),
  address: z.string().trim().min(3, 'Street address is required').optional(),
  city: z.string().trim().min(2, 'City is required').optional(),
  state: z.string().trim().min(2, 'State is required').optional(),
  pincode: z
    .string()
    .trim()
    .refine((v) => !v || /^[1-9][0-9]{5}$/.test(v), {
      message: 'Please provide a valid 6-digit Indian PIN code',
    })
    .optional(),
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
  mapUrl: z.string().optional(),
  floorsCount: z.coerce.number().int().min(1).max(20).optional(),
  roomsPerFloor: z.coerce.number().int().min(1).max(50).optional(),
  baseRent: z.coerce.number().positive().optional(),
  rent2Sharing: z.coerce.number().positive().optional(),
  rent3Sharing: z.coerce.number().positive().optional(),
  rent4Sharing: z.coerce.number().positive().optional(),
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
