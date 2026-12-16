import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { resolveScopedPropertyIds } from '@/lib/ownerScope';
import {
  assertExpensePermission,
  handleExpenseRouteError,
  processRecurringExpensesAndDueAlerts,
} from '@/services/expenseService';

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    assertExpensePermission(auth.user, 'manage');
    const body = await req.json().catch(() => ({}));
    const propertyIds = await resolveScopedPropertyIds(auth.user, body?.propertyId || undefined);
    const summary = await processRecurringExpensesAndDueAlerts({
      propertyIds,
      forceMonthEndSummary: body?.forceMonthEndSummary === true,
    });
    return NextResponse.json({ success: true, ...summary });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
