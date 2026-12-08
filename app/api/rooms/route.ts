import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  assertPropertyOwnership,
  resolveOwnerScope,
  resolveScopedPropertyIds,
  ScopeHttpError,
} from '@/lib/ownerScope';
import { getRooms, createRoom } from '@/services/roomService';
import { logAudit } from '@/lib/audit';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    const propertyId = url.searchParams.get('propertyId') || undefined;
    const scopedPropertyIds = await resolveScopedPropertyIds(auth.user, propertyId);
    const scope = await resolveOwnerScope(auth.user);
    const rooms = await getRooms(
      propertyId,
      scope.isVendor ? undefined : scope.organizationId,
      scopedPropertyIds
    );
    return NextResponse.json({ success: true, rooms });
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
    body.propertyId = targetPropId;
    if (scope.organizationId) {
      body.organizationId = scope.organizationId;
    }
    const room = await createRoom(body);

    await logAudit({
      action: 'Room Created',
      module: 'Rooms',
      recordId: room._id.toString(),
      adminId: auth.user.userId,
      adminName: auth.user.name,
      newValues: { roomNumber: room.roomNumber, maxCapacity: room.maxCapacity },
    });

    return NextResponse.json({ success: true, room }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
