import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  assertPropertyOwnership,
  assertResidentOwnership,
  resolveScopedPropertyIds,
  ScopeHttpError,
} from '@/lib/ownerScope';
import { connectDB } from '@/lib/db';
import { RentRecord } from '@/models/RentRecord';
import { getRentRecords, generateMonthlyRentForActiveResidents, adjustRent } from '@/services/rentService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    let residentId = url.searchParams.get('residentId') || undefined;
    const propertyId = url.searchParams.get('propertyId') || undefined;
    const rentMonth = url.searchParams.get('rentMonth') || undefined;
    const status = url.searchParams.get('status') || undefined;

    // Enforce resident can only query self
    if (auth.user.role === 'resident') {
      residentId = auth.user.residentId;
      const records = await getRentRecords({ residentId, rentMonth, status });
      return NextResponse.json({ success: true, rentRecords: records });
    }

    const propertyIds = await resolveScopedPropertyIds(auth.user, propertyId);
    if (residentId) {
      await assertResidentOwnership(auth.user, residentId);
    }

    const records = await getRentRecords({ propertyId, propertyIds, residentId, rentMonth, status });
    return NextResponse.json({ success: true, rentRecords: records });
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
    const body = await req.json();
    const billingMonth = body.billingMonth || new Date().toISOString().slice(0, 7);
    const propertyIds = await resolveScopedPropertyIds(auth.user, body.propertyId);
    const result = await generateMonthlyRentForActiveResidents({
      billingMonth,
      adminId: auth.user.userId,
      adminName: auth.user.name,
      propertyIds,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

export async function PUT(req: NextRequest) {
  // Adjustment endpoint
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const { rentRecordId, adjustmentAmount, adjustmentReason } = await req.json();
    const existing = await RentRecord.findById(rentRecordId).select('propertyId');
    if (!existing) {
      return NextResponse.json({ error: 'Rent record not found' }, { status: 404 });
    }
    await assertPropertyOwnership(auth.user, existing.propertyId);

    const updated = await adjustRent({
      rentRecordId,
      adjustmentAmount: Number(adjustmentAmount),
      adjustmentReason,
      adminId: auth.user.userId,
      adminName: auth.user.name,
    });
    return NextResponse.json({ success: true, rentRecord: updated });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

