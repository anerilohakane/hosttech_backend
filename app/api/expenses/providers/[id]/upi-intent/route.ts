import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  createServiceProviderUpiIntent,
  handleExpenseRouteError,
} from '@/services/expenseService';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const body = await req.json().catch(() => ({}));
    const result = await createServiceProviderUpiIntent(auth.user, params.id, body);
    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
