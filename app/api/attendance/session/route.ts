import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { getAttendanceSessionData } from '@/services/attendanceService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const data = await getAttendanceSessionData(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      attendanceDate: sp.get('date') || sp.get('attendanceDate') || undefined,
      floor: sp.get('floor') || undefined,
      roomId: sp.get('roomId') || undefined,
      status: sp.get('status') || undefined,
    });
    return NextResponse.json({ success: true, ...data });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
