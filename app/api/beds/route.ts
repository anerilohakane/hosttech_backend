import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { resolveScopedPropertyIds, ScopeHttpError } from '@/lib/ownerScope';
import { getBeds } from '@/services/roomService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const url = new URL(req.url);
    const propertyId = url.searchParams.get('propertyId') || undefined;
    const roomId = url.searchParams.get('roomId') || undefined;
    const propertyIds = await resolveScopedPropertyIds(auth.user, propertyId);
    const beds = await getBeds(propertyId, roomId, propertyIds);
    return NextResponse.json({ success: true, beds });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

