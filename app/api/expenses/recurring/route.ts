import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  createRecurringExpense,
  handleExpenseRouteError,
  listRecurringExpenses,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const propertyId = new URL(req.url).searchParams.get('propertyId') || undefined;
    const rules = await listRecurringExpenses(auth.user, propertyId);
    return NextResponse.json({ success: true, rules });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}

export async function POST(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const rule = await createRecurringExpense(auth.user, body);
    return NextResponse.json({ success: true, rule }, { status: 201 });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
