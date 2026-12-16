import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  createExpenseCategory,
  handleExpenseRouteError,
  listExpenseCategories,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const categories = await listExpenseCategories(auth.user, {
      includeInactive: sp.get('includeInactive') === 'true',
      propertyId: sp.get('propertyId') || undefined,
    });
    return NextResponse.json({ success: true, categories });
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
    const category = await createExpenseCategory(auth.user, body);
    return NextResponse.json({ success: true, category }, { status: 201 });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
