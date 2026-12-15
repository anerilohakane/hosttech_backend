import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { createTenantCorrectionRequest } from '@/services/attendanceService';

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['resident']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const requestDoc = await createTenantCorrectionRequest(auth.user, body);
    return NextResponse.json({ success: true, request: requestDoc }, { status: 201 });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
