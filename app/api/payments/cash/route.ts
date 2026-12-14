import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { assertResidentOwnership, ScopeHttpError } from '@/lib/ownerScope';
import { recordCashPayment } from '@/services/paymentService';

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const { residentId, rentRecordId, rentMonth, paymentDate, amount, remarks, planType } = await req.json();
    if (!residentId || !amount || (!rentRecordId && !rentMonth)) {
      return NextResponse.json(
        { error: 'residentId, amount, and rentRecordId or rentMonth are required' },
        { status: 400 }
      );
    }

    await assertResidentOwnership(auth.user, residentId);

    const result = await recordCashPayment({
      residentId,
      rentRecordId,
      rentMonth,
      paymentDate,
      amount: Number(amount),
      remarks,
      adminId: auth.user.userId,
      adminName: auth.user.name,
      planType: planType || 'monthly',
    });

    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

