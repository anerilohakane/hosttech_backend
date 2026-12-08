import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { assertPropertyOwnership, ScopeHttpError } from '@/lib/ownerScope';
import { connectDB } from '@/lib/db';
import { Complaint } from '@/models/Complaint';
import { updateComplaintStatus } from '@/services/complaintService';

export async function PUT(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const existing = await Complaint.findById(params.id).select('propertyId');
    if (!existing) {
      return NextResponse.json({ error: 'Complaint not found' }, { status: 404 });
    }
    await assertPropertyOwnership(auth.user, existing.propertyId);

    const body = await req.json();
    const updated = await updateComplaintStatus({
      complaintId: params.id,
      status: body.status,
      adminRemarks: body.adminRemarks,
      assignedTo: body.assignedTo,
      adminId: auth.user.userId,
      adminName: auth.user.name,
    });
    return NextResponse.json({ success: true, complaint: updated });
  } catch (err: any) {
    if (err instanceof ScopeHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

