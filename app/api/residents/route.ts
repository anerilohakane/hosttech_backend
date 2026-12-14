import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  assertPropertyOwnership,
  resolveOwnerScope,
  resolveScopedPropertyIds,
  ScopeHttpError,
} from '@/lib/ownerScope';
import { getResidents, registerResident } from '@/services/residentService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    const propertyId = url.searchParams.get('propertyId') || undefined;
    const status = url.searchParams.get('status') || undefined;
    const search = url.searchParams.get('search') || undefined;

    // If resident user, can only view self
    if (auth.user.role === 'resident') {
      const { ResidentProfile } = await import('@/models/ResidentProfile');
      const { connectDB } = await import('@/lib/db');
      await connectDB();
      const self = await ResidentProfile.find({ userId: auth.user.userId })
        .populate('propertyId', 'name address city state pincode latitude longitude mapUrl')
        .populate('roomId', 'roomNumber floor roomType rentalType defaultRent');
      return NextResponse.json({ success: true, residents: self });
    }

    const scopedPropertyIds = await resolveScopedPropertyIds(auth.user, propertyId);
    const scope = await resolveOwnerScope(auth.user);
    const residents = await getResidents({
      propertyId,
      propertyIds: scopedPropertyIds,
      status,
      search,
      organizationId: scope.isVendor ? undefined : scope.organizationId,
    });
    return NextResponse.json({ success: true, residents });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const body = await req.json();
    const scope = await resolveOwnerScope(auth.user);
    const targetPropId = body.propertyId || auth.user.propertyId || scope.allowedPropertyIds[0];
    await assertPropertyOwnership(auth.user, targetPropId);

    const resident = await registerResident({
      ...body,
      propertyId: targetPropId,
      organizationId: scope.organizationId || auth.user.organizationId,
      adminId: auth.user.userId,
      adminName: auth.user.name,
    });
    return NextResponse.json({ success: true, resident }, { status: 201 });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
