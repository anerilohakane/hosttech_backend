import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  extractBase64File,
  extractUploadedFileFromFormData,
  parseJsonOrMultipartRequest,
} from '@/lib/expenseMultipart';
import {
  handleExpenseRouteError,
  recordServiceProviderPayment,
} from '@/services/expenseService';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const { body, formData, isMultipart } = await parseJsonOrMultipartRequest(req);
    const proof = isMultipart && formData
      ? await extractUploadedFileFromFormData(formData, ['proof', 'attachment', 'file'])
      : extractBase64File(body, 'proof');

    const result = await recordServiceProviderPayment(auth.user, params.id, body, proof);
    return NextResponse.json(
      { success: true, ...result },
      { status: result.idempotentReplay ? 200 : 201 }
    );
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
