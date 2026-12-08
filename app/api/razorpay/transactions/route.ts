import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import { PaymentTransaction } from '@/models/PaymentTransaction';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const url = new URL(req.url);
    const status = url.searchParams.get('status') || undefined;
    const residentIdParam = url.searchParams.get('residentId') || undefined;

    const query: Record<string, any> = {};
    if (status) query.status = status;

    if (auth.user.role === 'resident') {
      if (!auth.user.residentId) {
        return NextResponse.json({ error: 'Resident profile not linked.' }, { status: 403 });
      }
      query.residentId = auth.user.residentId;
    } else if (auth.user.role === 'admin') {
      if (auth.user.organizationId) {
        query.organizationId = auth.user.organizationId;
      } else if (auth.user.propertyId) {
        query.propertyId = auth.user.propertyId;
      } else {
        query.pgOwnerId = auth.user.userId;
      }
      if (residentIdParam) query.residentId = residentIdParam;
    } else {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const transactions = await PaymentTransaction.find(query)
      .select('-razorpaySignature')
      .populate('residentId', 'fullName phone email')
      .populate('rentRecordId', 'rentMonth status outstandingAmount totalPayable')
      .sort({ createdAt: -1 })
      .limit(100);

    return NextResponse.json({ success: true, transactions });
  } catch (err: any) {
    console.error('[Get Razorpay Transactions Error]:', err?.message || err);
    return NextResponse.json({ error: 'Failed to fetch transactions.' }, { status: 500 });
  }
}
