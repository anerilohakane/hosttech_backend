import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  getExpenseSettings,
  handleExpenseRouteError,
  listExpenseNotificationLogs,
  updateExpenseSettings,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const propertyId = sp.get('propertyId') || undefined;
    const includeLogs = sp.get('includeLogs') !== 'false';
    const [settings, notificationLogs] = await Promise.all([
      getExpenseSettings(auth.user, propertyId),
      includeLogs
        ? listExpenseNotificationLogs(auth.user, {
            propertyId,
            monthKey: sp.get('month') || undefined,
            limit: Number(sp.get('limit') || 30),
          })
        : Promise.resolve([]),
    ]);
    return NextResponse.json({ success: true, settings, notificationLogs });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}

export async function PUT(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const settings = await updateExpenseSettings(auth.user, body);
    return NextResponse.json({ success: true, settings });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}

export async function POST(req: NextRequest) {
  return PUT(req);
}
