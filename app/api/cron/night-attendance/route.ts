import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { processNightAttendanceScheduleRun } from '@/services/attendanceService';
import { processRecurringExpensesAndDueAlerts } from '@/services/expenseService';

function isAuthorizedCronOrAdmin(req: NextRequest): boolean {
  const authHeader = req.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET || 'pg_cron_secure_key_12345';
  if (authHeader === `Bearer ${cronSecret}`) {
    return true;
  }
  const auth = requireAuth(req, ['admin']);
  return !('error' in auth);
}

export async function GET(req: NextRequest) {
  if (!isAuthorizedCronOrAdmin(req)) {
    return NextResponse.json({ error: 'Unauthorized: Valid CRON_SECRET or admin auth required.' }, { status: 401 });
  }
  try {
    const [attendanceSummary, expenseSummary] = await Promise.all([
      processNightAttendanceScheduleRun(),
      processRecurringExpensesAndDueAlerts(),
    ]);
    return NextResponse.json({
      success: true,
      ...attendanceSummary,
      expenseAutomation: expenseSummary,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Cron execution failed.' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return GET(req);
}
