import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  extractBase64File,
  extractUploadedFileFromFormData,
  parseJsonOrMultipartRequest,
} from '@/lib/expenseMultipart';
import {
  getStaffDetailsWithHistory,
  handleExpenseRouteError,
  updateStaffProfile,
} from '@/services/expenseService';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const data = await getStaffDetailsWithHistory(auth.user, params.id);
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
    const photo = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['photo', 'profilePhoto'])
      : extractBase64File(body, 'photo');
    const document = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['document', 'attachment', 'file'])
      : extractBase64File(body, 'document');

    const staff = await updateStaffProfile(auth.user, params.id, body, { photo, document });
    return NextResponse.json({ success: true, staff });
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
    const staff = await updateStaffProfile(auth.user, params.id, { isActive: false });
    return NextResponse.json({ success: true, staff });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
