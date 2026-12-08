import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { assertResidentOwnership, ScopeHttpError } from '@/lib/ownerScope';
import { connectDB } from '@/lib/db';
import { ResidentDocument } from '@/models/ResidentDocument';
import { verifyDocument, rejectDocument } from '@/services/documentService';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const existing = await ResidentDocument.findById(params.id).select('residentId');
    if (!existing) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 });
    }
    await assertResidentOwnership(auth.user, existing.residentId);

    const { action, rejectionReason } = await req.json();
    if (action === 'verify') {
      const doc = await verifyDocument({
        documentId: params.id,
        adminId: auth.user.userId,
        adminName: auth.user.name,
      });
      return NextResponse.json({ success: true, document: doc });
    } else if (action === 'reject') {
      if (!rejectionReason || !rejectionReason.trim()) {
        return NextResponse.json({ error: 'Rejection reason is required' }, { status: 400 });
      }
      const doc = await rejectDocument({
        documentId: params.id,
        rejectionReason,
        adminId: auth.user.userId,
        adminName: auth.user.name,
      });
      return NextResponse.json({ success: true, document: doc });
    } else {
      return NextResponse.json({ error: 'Invalid action. Expected verify or reject' }, { status: 400 });
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

