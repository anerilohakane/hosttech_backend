import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { assertResidentOwnership, resolveScopedPropertyIds, ScopeHttpError } from '@/lib/ownerScope';
import { PaymentReceipt } from '@/models/PaymentReceipt';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    let residentId = url.searchParams.get('residentId') || undefined;
    const propertyId = url.searchParams.get('propertyId') || undefined;

    const query: any = {};
    if (auth.user.role === 'resident') {
      residentId = auth.user.residentId;
      query.residentId = residentId;
    } else {
      const propertyIds = await resolveScopedPropertyIds(auth.user, propertyId);
      if (propertyIds !== undefined) {
        query.propertyId = { $in: propertyIds };
      }
      if (residentId) {
        await assertResidentOwnership(auth.user, residentId);
        query.residentId = residentId;
      }
    }

    const receipts = await PaymentReceipt.find(query)
      .populate('residentId', 'fullName phone')
      .populate('propertyId', 'name')
      .sort({ createdAt: -1 });

    return NextResponse.json({ success: true, receipts });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

