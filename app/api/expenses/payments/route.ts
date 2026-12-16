import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  handleExpenseRouteError,
  listUnifiedPaymentHistory,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const data = await listUnifiedPaymentHistory(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      month: sp.get('month') || undefined,
      year: sp.get('year') || undefined,
      startDate: sp.get('startDate') || undefined,
      endDate: sp.get('endDate') || undefined,
      categoryId: sp.get('categoryId') || undefined,
      paymentMethod: sp.get('paymentMethod') || undefined,
      paymentStatus: sp.get('paymentStatus') || undefined,
      expenseSection: sp.get('expenseSection') || undefined,
      page: Number(sp.get('page') || 1),
      limit: Number(sp.get('limit') || 30),
    });
    return NextResponse.json({ success: true, ...data });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
