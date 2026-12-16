import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  getExpenseDashboard,
  handleExpenseRouteError,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const dashboard = await getExpenseDashboard(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      month: sp.get('month') || undefined,
      year: sp.get('year') || undefined,
      startDate: sp.get('startDate') || undefined,
      endDate: sp.get('endDate') || undefined,
      categoryId: sp.get('categoryId') || undefined,
      paymentStatus: sp.get('paymentStatus') || undefined,
    });
    return NextResponse.json({ success: true, ...dashboard });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
