import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import {
  createExpense,
  getPreviousBillsForReview,
  handleExpenseRouteError,
  listExpenses,
} from '@/services/expenseService';

async function parseExpenseBody(req: NextRequest) {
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

    return {
      payload: {
        propertyId: str('propertyId') || '',
        categoryId: str('categoryId') || '',
        expenseSection: (str('expenseSection') as any) || undefined,
        serviceProviderId: str('serviceProviderId') || undefined,
        title: str('title') || '',
        description: str('description'),
        amount: Number(str('amount') || 0),
        expenseDate: str('expenseDate') || '',
        billDate: str('billDate') || null,
        billingPeriod: str('billingPeriod') || undefined,
        consumerAccountNumber: str('consumerAccountNumber') || undefined,
        isVariableAmount:
          str('isVariableAmount') !== undefined ? str('isVariableAmount') === 'true' : undefined,
        dueDate: str('dueDate') || null,
        vendorName: str('vendorName') || '',
        invoiceNumber: str('invoiceNumber'),
        paymentStatus: (str('paymentStatus') as any) || 'Pending',
        initialPaidAmount: str('initialPaidAmount') ? Number(str('initialPaidAmount')) : undefined,
        paymentMethod: (str('paymentMethod') as any) || 'Cash',
        paymentReference: str('paymentReference'),
        notes: str('notes'),
        taxAmount: str('taxAmount') ? Number(str('taxAmount')) : undefined,
        isTaxRecord:
          str('isTaxRecord') !== undefined ? str('isTaxRecord') === 'true' : undefined,
      },
      attachmentFile,
    };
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

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const sp = new URL(req.url).searchParams;
    if (sp.get('previousBills') === 'true' && sp.get('propertyId')) {
      const previousBills = await getPreviousBillsForReview(auth.user, {
        propertyId: sp.get('propertyId') as string,
        categoryId: sp.get('categoryId') || undefined,
        consumerAccountNumber: sp.get('consumerAccountNumber') || undefined,
        limit: Number(sp.get('limit') || 6),
      });
      return NextResponse.json({ success: true, previousBills });
    }

    const data = await listExpenses(auth.user, {
      propertyId: sp.get('propertyId') || undefined,
      month: sp.get('month') || undefined,
      year: sp.get('year') || undefined,
      startDate: sp.get('startDate') || undefined,
      endDate: sp.get('endDate') || undefined,
      categoryId: sp.get('categoryId') || undefined,
      expenseSection: sp.get('expenseSection') || undefined,
      serviceProviderId: sp.get('serviceProviderId') || undefined,
      staffProfileId: sp.get('staffProfileId') || undefined,
      billingPeriod: sp.get('billingPeriod') || undefined,
      paymentStatus: sp.get('paymentStatus') || undefined,
      search: sp.get('search') || undefined,
      includeArchived: sp.get('includeArchived') === 'true',
      page: Number(sp.get('page') || 1),
      limit: Number(sp.get('limit') || 25),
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
    const { payload, attachmentFile } = await parseExpenseBody(req);
    const result = await createExpense(auth.user, payload, attachmentFile);
    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
