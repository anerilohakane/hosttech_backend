import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import {
  getOrCreateAttendanceSettings,
  saveAttendanceSettings,
} from '@/services/attendanceService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const propertyId = new URL(req.url).searchParams.get('propertyId') || undefined;
    const result = await getOrCreateAttendanceSettings(auth.user, propertyId);
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const result = await saveAttendanceSettings(auth.user, body);
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
