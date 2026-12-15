import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { getOwnerAttendanceHistory } from '@/services/attendanceService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const result = await getOwnerAttendanceHistory(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      tenantId: sp.get('tenantId') || undefined,
      status: sp.get('status') || undefined,
      month: sp.get('month') || undefined,
      startDate: sp.get('startDate') || undefined,
      endDate: sp.get('endDate') || undefined,
      page: Number(sp.get('page') || 1),
      limit: Number(sp.get('limit') || 25),
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
