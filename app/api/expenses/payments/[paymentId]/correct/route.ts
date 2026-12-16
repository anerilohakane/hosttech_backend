import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  correctExpensePayment,
  handleExpenseRouteError,
} from '@/services/expenseService';

export async function POST(req: NextRequest, { params }: { params: { paymentId: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json();
    const result = await correctExpensePayment(auth.user, params.paymentId, body);
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
