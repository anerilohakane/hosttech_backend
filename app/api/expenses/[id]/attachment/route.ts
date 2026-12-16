import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { requireAuth } from '@/lib/auth';
import { getPrivateFilePath } from '@/lib/storage';
import {
  assertExpensePermission,
  handleExpenseRouteError,
} from '@/services/expenseService';
import { assertPropertyOwnership } from '@/lib/ownerScope';
import { connectDB } from '@/lib/db';
import { Expense } from '@/models/Expense';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    assertExpensePermission(auth.user, 'view');
    await connectDB();

    const expense = await Expense.findById(params.id);
    if (!expense || !expense.attachment) {
      return NextResponse.json({ error: 'Invoice attachment not found.' }, { status: 404 });
    }

    await assertPropertyOwnership(auth.user, expense.propertyId);

    if (expense.attachment.cloudinaryUrl?.startsWith('http')) {
      return NextResponse.redirect(expense.attachment.cloudinaryUrl, 302);
    }

    const filePath = getPrivateFilePath(expense.attachment.filePath);
    if (!fs.existsSync(filePath)) {
      return NextResponse.json({ error: 'Invoice file is unavailable on server.' }, { status: 404 });
    }

    const fileBuffer = await fs.promises.readFile(filePath);
    return new NextResponse(fileBuffer, {
      status: 200,
      headers: {
        'Content-Type': expense.attachment.mimeType || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${expense.attachment.originalFileName}"`,
      },
    });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
