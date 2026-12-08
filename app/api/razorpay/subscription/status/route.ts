import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getOwnerSubscriptionOverview } from '@/services/subscriptionRenewalService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const overview = await getOwnerSubscriptionOverview(auth.user);
    return NextResponse.json({ success: true, ...overview });
  } catch (err: any) {
    console.error('[Get Subscription Status Error]:', err?.message || err);
    return NextResponse.json(
      { error: err?.message || 'Failed to fetch subscription details.' },
      { status: 500 }
    );
  }
}
