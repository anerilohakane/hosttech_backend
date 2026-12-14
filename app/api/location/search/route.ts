import { NextRequest, NextResponse } from 'next/server';
import { searchLocationSuggestions } from '@/lib/location';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const q = (req.nextUrl.searchParams.get('q') || '').trim();
    const city = (req.nextUrl.searchParams.get('city') || '').trim();
    if (!q || q.length < 2) {
      return NextResponse.json({ success: true, results: [] });
    }

    const results = await searchLocationSuggestions(q, city || undefined);
    return NextResponse.json({ success: true, results });
  } catch (err: any) {
    console.error('[Location Search Error]:', err?.message || err);
    return NextResponse.json({ success: false, results: [] }, { status: 200 });
  }
}
