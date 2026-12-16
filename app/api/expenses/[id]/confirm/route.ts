import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  confirmRecurringGeneratedExpense,
  handleExpenseRouteError,
} from '@/services/expenseService';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const expense = await confirmRecurringGeneratedExpense(auth.user, params.id);
    return NextResponse.json({ success: true, expense });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
