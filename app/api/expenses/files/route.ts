import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { requireAuth } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import { getPrivateFilePath } from '@/lib/storage';
import { resolveScopedPropertyIds } from '@/lib/ownerScope';
import {
  assertExpensePermission,
  handleExpenseRouteError,
} from '@/services/expenseService';
import { Expense } from '@/models/Expense';
import { ExpensePayment } from '@/models/ExpensePayment';
import { PGStaffProfile } from '@/models/PGStaffProfile';
import { ServiceProvider } from '@/models/ServiceProvider';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    assertExpensePermission(auth.user, 'view');
    await connectDB();

    const sp = new URL(req.url).searchParams;
    const relPath = (sp.get('path') || '').replace(/\\/g, '/').trim();
    if (!relPath || !relPath.startsWith('expenses/')) {
      return NextResponse.json({ error: 'Invalid expense file path.' }, { status: 400 });
    }

    const propertyIds = await resolveScopedPropertyIds(auth.user);
    const propFilter = propertyIds !== undefined ? { propertyId: { $in: propertyIds } } : {};

    const [matchExp, matchPay, matchStaff, matchProv] = await Promise.all([
      Expense.exists({ ...propFilter, 'attachment.filePath': relPath }),
      ExpensePayment.exists({ ...propFilter, 'proofAttachment.filePath': relPath }),
      PGStaffProfile.exists({
        ...propFilter,
        $or: [{ 'profilePhoto.filePath': relPath }, { 'documents.filePath': relPath }],
      }),
      ServiceProvider.exists({ ...propFilter, 'documents.filePath': relPath }),
    ]);

    if (!matchExp && !matchPay && !matchStaff && !matchProv) {
      return NextResponse.json({ error: 'File not found or access denied.' }, { status: 404 });
    }

    const fullPath = getPrivateFilePath(relPath);
    if (!fs.existsSync(fullPath)) {
      return NextResponse.json({ error: 'File is unavailable on server.' }, { status: 404 });
    }

    const ext = relPath.split('.').pop()?.toLowerCase() || '';
    const mimeMap: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      pdf: 'application/pdf',
    };

    const buffer = await fs.promises.readFile(fullPath);
    return new NextResponse(buffer, {
      status: 200,
      headers: {
        'Content-Type': mimeMap[ext] || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${relPath.split('/').pop()}"`,
      },
    });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
