import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { getTenantMyAttendanceData } from '@/services/attendanceService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['resident']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const data = await getTenantMyAttendanceData(auth.user, {
      month: sp.get('month') || undefined,
      startDate: sp.get('startDate') || undefined,
      endDate: sp.get('endDate') || undefined,
      page: Number(sp.get('page') || 1),
      limit: Number(sp.get('limit') || 15),
    });
    return NextResponse.json({ success: true, ...data });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
