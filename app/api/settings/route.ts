import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { resolveOwnerScope } from '@/lib/ownerScope';
import { isValidUpiIdFormat, normalizeUpiId } from '@/lib/upi';
import { AppSettings } from '@/models/AppSettings';
import { Organization } from '@/models/Organization';
import { connectDB } from '@/lib/db';
import { logAudit } from '@/lib/audit';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const scope = await resolveOwnerScope(auth.user);
    const orgId = scope.organizationId;
    if (!scope.isVendor && !orgId) {
      return NextResponse.json({ error: 'Organization scope missing for settings.' }, { status: 403 });
    }
    const filter = orgId ? { organizationId: orgId } : {};
    let settings = await AppSettings.findOne(filter);
    if (!settings) {
      settings = await AppSettings.create({
        ...filter,
      });
    }
    const org = orgId ? await Organization.findById(orgId).select('upiDetails contactPerson name') : null;
    const upiDetails = org?.upiDetails?.upiId
      ? org.upiDetails
      : {
          upiId: settings.upiId && settings.upiId !== 'pgpay@upi' ? settings.upiId : '',
          accountHolderName: settings.bankDetails?.accountName || org?.contactPerson || org?.name || '',
          verificationStatus:
            settings.upiId && settings.upiId !== 'pgpay@upi' && isValidUpiIdFormat(settings.upiId)
              ? 'FORMAT_VALIDATED'
              : 'UNVERIFIED',
        };
    return NextResponse.json({ success: true, settings, upiDetails });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const auth = requireAuth(req, ['admin']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const scope = await resolveOwnerScope(auth.user);
    const orgId = scope.organizationId;
    if (!scope.isVendor && !orgId) {
      return NextResponse.json({ error: 'Organization scope missing for settings.' }, { status: 403 });
    }
    const body = await req.json();

    // Validate UPI ID syntax if supplied; do NOT mark as bank-ownership verified
    let upiDetailsUpdate: any = undefined;
    if (body.upiId !== undefined) {
      const cleanUpi = normalizeUpiId(body.upiId);
      if (cleanUpi) {
        if (!isValidUpiIdFormat(cleanUpi)) {
          return NextResponse.json(
            { error: 'Invalid UPI ID format. Expected format like username@bank (e.g. yourname@okaxis).' },
            { status: 400 }
          );
        }
        body.upiId = cleanUpi;
        upiDetailsUpdate = {
          upiId: cleanUpi,
          accountHolderName: (body.bankDetails?.accountName || body.upiAccountHolderName || auth.user.name || '').trim(),
          verificationStatus: 'FORMAT_VALIDATED',
          updatedAt: new Date(),
        };
      } else {
        body.upiId = '';
        upiDetailsUpdate = {
          upiId: '',
          accountHolderName: (body.bankDetails?.accountName || body.upiAccountHolderName || '').trim(),
          verificationStatus: 'UNVERIFIED',
          updatedAt: new Date(),
        };
      }
    }

    const filter = orgId ? { organizationId: orgId } : {};
    let settings = await AppSettings.findOne(filter);
    if (!settings) {
      settings = await AppSettings.create({ ...body, ...filter });
    } else {
      Object.assign(settings, body);
      await settings.save();
    }

    if (orgId && upiDetailsUpdate) {
      await Organization.findByIdAndUpdate(orgId, {
        $set: { upiDetails: upiDetailsUpdate },
      });
    }

    await logAudit({
      action: 'App Settings Updated',
      module: 'Settings',
      recordId: settings._id.toString(),
      adminId: auth.user.userId,
      adminName: auth.user.name,
      newValues: body,
    });

    return NextResponse.json({
      success: true,
      settings,
      ...(upiDetailsUpdate ? { upiDetails: upiDetailsUpdate } : {}),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

