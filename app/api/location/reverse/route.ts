import { NextRequest, NextResponse } from 'next/server';
import { reverseGeocodeCoordinates } from '@/lib/location';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const lat = Number(req.nextUrl.searchParams.get('lat'));
    const lng = Number(req.nextUrl.searchParams.get('lng'));
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return NextResponse.json({ error: 'Valid lat and lng are required.' }, { status: 400 });
    }

    const result = await reverseGeocodeCoordinates(lat, lng);
    return NextResponse.json({ success: true, result });
  } catch (err: any) {
    console.error('[Location Reverse Error]:', err?.message || err);
    return NextResponse.json({ success: false, result: null }, { status: 200 });
  }
}
