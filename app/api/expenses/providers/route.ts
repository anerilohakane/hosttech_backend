import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  extractBase64File,
  extractUploadedFileFromFormData,
  parseJsonOrMultipartRequest,
} from '@/lib/expenseMultipart';
import {
  createServiceProvider,
  handleExpenseRouteError,
  listServiceProviders,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const statusParam = sp.get('status') as 'active' | 'inactive' | 'all' | null;
    const data = await listServiceProviders(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      categoryName: sp.get('categoryName') || undefined,
      status: statusParam || undefined,
      search: sp.get('search') || undefined,
      month: sp.get('month') || undefined,
    });
    return NextResponse.json({ success: true, ...data });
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
    const { body, formData, isMultipart } = await parseJsonOrMultipartRequest(req);
    const doc = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['document', 'attachment', 'file'])
      : extractBase64File(body, 'document');

    const provider = await createServiceProvider(auth.user, body, doc);
    return NextResponse.json({ success: true, provider }, { status: 201 });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
