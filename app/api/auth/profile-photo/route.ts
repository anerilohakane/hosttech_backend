import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import { User } from '@/models/User';
import { ResidentProfile } from '@/models/ResidentProfile';
import { uploadToCloudinary } from '@/lib/cloudinary';
import { logAudit } from '@/lib/audit';
import { notifyPropertyOwnersAndStaff } from '@/lib/notifications';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB

export async function POST(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const body = await req.json();
    const rawDataUri = String(body?.imageBase64 || '').trim();
    const fileName = String(body?.fileName || 'profile_photo.jpg').trim();

    const match = rawDataUri.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) {
      return NextResponse.json(
        { error: 'Invalid image format. Please upload a JPEG, PNG, or WebP photo.' },
        { status: 400 }
      );
    }

    const mimeType = match[1].toLowerCase();
    const base64Body = match[2];
    const buffer = Buffer.from(base64Body, 'base64');

    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
      return NextResponse.json(
        { error: 'Profile photo exceeds the 2 MB limit. Please pick a smaller image.' },
        { status: 400 }
      );
    }

    let finalProfileImage = `data:${mimeType};base64,${base64Body}`;

    try {
      const cloudRes = await uploadToCloudinary(buffer, 'pg_app/profile_photos', fileName);
      if (cloudRes?.secure_url) {
        finalProfileImage = cloudRes.secure_url;
      }
    } catch (cloudErr: any) {
      console.warn('[ProfilePhoto] Cloudinary fallback to embedded image URI:', cloudErr?.message);
    }

    const updatedUser = await User.findByIdAndUpdate(
      auth.user.userId,
      { profileImage: finalProfileImage },
      { new: true }
    ).select('-password');

    if (!updatedUser) {
      return NextResponse.json({ error: 'User not found.' }, { status: 404 });
    }

    let updatedResident: any = null;
    if (updatedUser.role === 'resident') {
      updatedResident = await ResidentProfile.findOneAndUpdate(
        { userId: updatedUser._id },
        { profileImage: finalProfileImage },
        { new: true }
      );

      if (updatedResident) {
        await logAudit({
          action: 'Tenant Profile Photo Updated',
          module: 'Residents',
          recordId: String(updatedResident._id),
          adminId: auth.user.userId,
          adminName: updatedResident.fullName || auth.user.name,
          newValues: { hasProfileImage: true },
        });

        await notifyPropertyOwnersAndStaff({
          propertyId: updatedResident.propertyId,
          organizationId: updatedResident.organizationId,
          title: 'Tenant Updated Profile Photo',
          message: `${updatedResident.fullName} uploaded a new profile photo.`,
          type: 'System',
          referenceId: String(updatedResident._id),
        });
      }
    }

    return NextResponse.json({
      success: true,
      profileImage: finalProfileImage,
      message: 'Profile photo updated successfully!',
    });
  } catch (err: any) {
    console.error('[ProfilePhoto POST Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to upload profile photo.' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    await User.findByIdAndUpdate(auth.user.userId, { profileImage: '' });
    if (auth.user.role === 'resident') {
      await ResidentProfile.findOneAndUpdate({ userId: auth.user.userId }, { profileImage: '' });
    }
    return NextResponse.json({ success: true, profileImage: '', message: 'Profile photo removed.' });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to remove profile photo.' },
      { status: 500 }
    );
  }
}
