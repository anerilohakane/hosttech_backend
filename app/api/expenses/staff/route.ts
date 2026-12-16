import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  extractBase64File,
  extractUploadedFileFromFormData,
  parseJsonOrMultipartRequest,
} from '@/lib/expenseMultipart';
import {
  createStaffProfile,
  handleExpenseRouteError,
  listStaffSalaryTracker,
} from '@/services/expenseService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const statusParam = sp.get('status') as 'active' | 'inactive' | 'all' | null;
    const data = await listStaffSalaryTracker(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      month: sp.get('month') || undefined,
      role: sp.get('role') || undefined,
      status: statusParam || undefined,
      includeInactive: sp.get('includeInactive') === 'true',
      search: sp.get('search') || undefined,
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
    const photo = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['photo', 'profilePhoto'])
      : extractBase64File(body, 'photo');
    const document = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['document', 'attachment', 'file'])
      : extractBase64File(body, 'document');

    const staff = await createStaffProfile(auth.user, body, { photo, document });
    return NextResponse.json({ success: true, staff }, { status: 201 });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
