import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { markSingleTenantAttendance } from '@/services/attendanceService';

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const result = await markSingleTenantAttendance(auth.user, body);
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
