import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { listCorrectionRequests } from '@/services/attendanceService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff', 'resident']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const requests = await listCorrectionRequests(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      status: sp.get('status') || undefined,
    });
    return NextResponse.json({ success: true, requests });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
