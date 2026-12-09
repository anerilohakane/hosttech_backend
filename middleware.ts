import { NextRequest, NextResponse } from 'next/server';

const ALLOWED_HEADERS =
  'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, X-Razorpay-Signature, X-Razorpay-Event-Id';

export function middleware(req: NextRequest) {
  const requestOrigin = req.headers.get('origin');
  const allowOrigin = requestOrigin || '*';

  if (req.method === 'OPTIONS') {
    const res = new NextResponse(null, { status: 204 });
    res.headers.set('Access-Control-Allow-Origin', allowOrigin);
    if (requestOrigin) {
      res.headers.set('Access-Control-Allow-Credentials', 'true');
      res.headers.set('Vary', 'Origin');
    }
    res.headers.set('Access-Control-Allow-Methods', 'GET,DELETE,PATCH,POST,PUT,OPTIONS');
    res.headers.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    res.headers.set('Access-Control-Max-Age', '86400');
    return res;
  }

  const res = NextResponse.next();
  res.headers.set('Access-Control-Allow-Origin', allowOrigin);
  if (requestOrigin) {
    res.headers.set('Access-Control-Allow-Credentials', 'true');
    res.headers.set('Vary', 'Origin');
  }
  res.headers.set('Access-Control-Allow-Methods', 'GET,DELETE,PATCH,POST,PUT,OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
  return res;
}

export const config = {
  matcher: '/api/:path*',
};
