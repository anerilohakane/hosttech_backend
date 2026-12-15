import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { retryScopedNotificationLog } from '@/services/attendanceService';

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const { logId } = await req.json();
    const log = await retryScopedNotificationLog(auth.user, logId);
    return NextResponse.json({ success: true, log });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
