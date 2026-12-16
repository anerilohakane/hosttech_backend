import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  extractBase64File,
  extractUploadedFileFromFormData,
  parseJsonOrMultipartRequest,
} from '@/lib/expenseMultipart';
import {
  getServiceProviderDetails,
  handleExpenseRouteError,
  updateServiceProvider,
} from '@/services/expenseService';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const data = await getServiceProviderDetails(auth.user, params.id);
    return NextResponse.json({ success: true, ...data });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}

export async function PUT(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const { body, formData, isMultipart } = await parseJsonOrMultipartRequest(req);
    const doc = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['document', 'attachment', 'file'])
      : extractBase64File(body, 'document');

    const provider = await updateServiceProvider(auth.user, params.id, body, doc);
    return NextResponse.json({ success: true, provider });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const provider = await updateServiceProvider(auth.user, params.id, { isActive: false });
    return NextResponse.json({ success: true, provider });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
