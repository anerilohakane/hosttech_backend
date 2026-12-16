import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  archiveOrDeleteExpense,
  getExpenseDetails,
  handleExpenseRouteError,
  updateExpense,
} from '@/services/expenseService';

async function parseUpdateBody(req: NextRequest) {
  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('multipart/form-data')) {
    const formData = await req.formData();
    const fileEntry = formData.get('attachment') || formData.get('file');
    let attachmentFile: {
      originalFileName: string;
      mimeType: string;
      size: number;
      buffer: Buffer;
    } | null = null;

    if (fileEntry && typeof fileEntry !== 'string' && typeof (fileEntry as File).arrayBuffer === 'function') {
      const f = fileEntry as File;
      if (f.size > 0) {
        attachmentFile = {
          originalFileName: f.name || 'invoice',
          mimeType: f.type || 'application/octet-stream',
          size: f.size,
          buffer: Buffer.from(await f.arrayBuffer()),
        };
      }
    }

    const str = (key: string) => {
      const val = formData.get(key);
      return typeof val === 'string' ? val : undefined;
    };

    const payload: any = {};
    if (str('propertyId') !== undefined) payload.propertyId = str('propertyId');
    if (str('categoryId') !== undefined) payload.categoryId = str('categoryId');
    if (str('title') !== undefined) payload.title = str('title');
    if (str('description') !== undefined) payload.description = str('description');
    if (str('amount') !== undefined) payload.amount = Number(str('amount'));
    if (str('expenseDate') !== undefined) payload.expenseDate = str('expenseDate');
    if (formData.has('dueDate')) payload.dueDate = str('dueDate') || null;
    if (str('vendorName') !== undefined) payload.vendorName = str('vendorName');
    if (str('invoiceNumber') !== undefined) payload.invoiceNumber = str('invoiceNumber');
    if (str('notes') !== undefined) payload.notes = str('notes');
    if (str('taxAmount') !== undefined) payload.taxAmount = Number(str('taxAmount'));
    if (str('isTaxRecord') !== undefined) payload.isTaxRecord = str('isTaxRecord') === 'true';

    return { payload, attachmentFile };
  }

  const body = await req.json();
  let attachmentFile: {
    originalFileName: string;
    mimeType: string;
    size: number;
    buffer: Buffer;
  } | null = null;

  if (body.attachmentBase64 && typeof body.attachmentBase64 === 'string') {
    const raw = body.attachmentBase64.includes(',')
      ? body.attachmentBase64.split(',')[1]
      : body.attachmentBase64;
    const buffer = Buffer.from(raw, 'base64');
    attachmentFile = {
      originalFileName: body.attachmentFileName || 'invoice',
      mimeType: body.attachmentMimeType || 'application/octet-stream',
      size: buffer.length,
      buffer,
    };
  }

  return { payload: body, attachmentFile };
}

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const data = await getExpenseDetails(auth.user, params.id);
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
    const { payload, attachmentFile } = await parseUpdateBody(req);
    const expense = await updateExpense(auth.user, params.id, payload, attachmentFile);
    return NextResponse.json({ success: true, expense });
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
    const hard = new URL(req.url).searchParams.get('mode') === 'delete';
    const result = await archiveOrDeleteExpense(auth.user, params.id, hard);
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
