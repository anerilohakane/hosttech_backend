import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { ScopeHttpError } from '@/lib/ownerScope';
import { listTenantUpiPayments } from '@/services/tenantUpiPaymentService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    const bookingId = url.searchParams.get('bookingId') || url.searchParams.get('rentRecordId') || undefined;
    const payments = await listTenantUpiPayments({ user: auth.user, bookingId });
    return NextResponse.json({ success: true, payments });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err?.message || 'Failed to fetch UPI payments.' }, { status: 500 });
  }
}
