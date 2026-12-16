import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  deleteExpenseCategory,
  handleExpenseRouteError,
  updateExpenseCategory,
} from '@/services/expenseService';

export async function PUT(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const category = await updateExpenseCategory(auth.user, params.id, body);
    return NextResponse.json({ success: true, category });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const result = await deleteExpenseCategory(auth.user, params.id);
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
