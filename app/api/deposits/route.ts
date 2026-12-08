import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { assertPropertyOwnership, assertResidentOwnership, resolveScopedPropertyIds, ScopeHttpError } from '@/lib/ownerScope';
import { SecurityDeposit } from '@/models/SecurityDeposit';
import { connectDB } from '@/lib/db';
import { getDeposits, recordDepositPayment, getDepositTransactions } from '@/services/depositService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    let residentId = url.searchParams.get('residentId') || undefined;
    const propertyId = url.searchParams.get('propertyId') || undefined;

    if (auth.user.role === 'resident') {
      residentId = auth.user.residentId;
      const deposits = await getDeposits({ residentId });
      return NextResponse.json({ success: true, deposits });
    }

    const propertyIds = await resolveScopedPropertyIds(auth.user, propertyId);
    if (residentId) {
      await assertResidentOwnership(auth.user, residentId);
    }

    const deposits = await getDeposits({ propertyId, propertyIds, residentId });
    return NextResponse.json({ success: true, deposits });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const body = await req.json();

    if (!body.depositId || !body.amount || Number(body.amount) <= 0) {
      return NextResponse.json({ error: 'Deposit ID and a positive payment amount are required.' }, { status: 400 });
    }

    const deposit = await SecurityDeposit.findById(body.depositId).select('propertyId');
    if (!deposit) {
      return NextResponse.json({ error: 'Security deposit record not found.' }, { status: 404 });
    }
    await assertPropertyOwnership(auth.user, deposit.propertyId);

    if (body.paymentMethod !== 'Cash' && (!body.transactionReference || body.transactionReference.trim().length < 6)) {
      return NextResponse.json({ error: 'Valid Transaction Reference / UTR (minimum 6 characters) is required for online deposit payments.' }, { status: 400 });
    }

    const result = await recordDepositPayment({
      ...body,
      adminId: auth.user.userId,
      adminName: auth.user.name,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

