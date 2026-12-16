import { Notification } from '@/models/Notification';
import mongoose from 'mongoose';

export async function createInAppNotification({
  recipientId,
  title,
  message,
  type,
  referenceId,
}: {
  recipientId: string | mongoose.Types.ObjectId;
  title: string;
  message: string;
  type: 'Rent' | 'Payment' | 'Receipt' | 'Deposit' | 'Complaint' | 'Announcement' | 'Expense' | 'System';
  referenceId?: string;
}) {
  try {
    const notif = await Notification.create({
      recipientId,
      title,
      message,
      type,
      referenceId: referenceId || '',
      isRead: false,
    });
    // If recipient has an FCM token, trigger simulated/FCM push
    console.log(`[FCM Notification Simulated] To User: ${recipientId} | Title: ${title} | Body: ${message}`);
    return notif;
  } catch (err) {
    console.error('Error creating notification:', err);
  }
}

export async function notifyPropertyOwnersAndStaff({
  propertyId,
  organizationId,
  title,
  message,
  type,
  referenceId,
  staffPermission,
}: {
  propertyId?: string | mongoose.Types.ObjectId;
  organizationId?: string | mongoose.Types.ObjectId;
  title: string;
  message: string;
  type: 'Rent' | 'Payment' | 'Receipt' | 'Deposit' | 'Complaint' | 'Announcement' | 'Expense' | 'System';
  referenceId?: string;
  staffPermission?: string;
}) {
  try {
    const [{ PGProperty }, { Organization }, { User }] = await Promise.all([
      import('@/models/PGProperty'),
      import('@/models/Organization'),
      import('@/models/User'),
    ]);

    let resolvedOrgId = organizationId ? String(organizationId) : '';
    if (!resolvedOrgId && propertyId) {
      const prop = await PGProperty.findById(propertyId).select('organizationId');
      if (prop?.organizationId) {
        resolvedOrgId = String(prop.organizationId);
      }
    }

    const recipientIds = new Set<string>();

    if (resolvedOrgId) {
      const org = await Organization.findById(resolvedOrgId).select('ownerId');
      if (org?.ownerId) {
        recipientIds.add(String(org.ownerId));
      }
    }

    const userConditions: any[] = [];
    if (resolvedOrgId) userConditions.push({ organizationId: resolvedOrgId });
    if (propertyId) userConditions.push({ propertyId });

    if (userConditions.length > 0) {
      const adminsAndStaff = await User.find({
        $or: userConditions,
        role: { $in: ['admin', 'staff'] },
        isActive: true,
      }).select('_id role permissions propertyId');

      for (const u of adminsAndStaff as any[]) {
        if (u.role === 'admin') {
          recipientIds.add(String(u._id));
          continue;
        }
        // Scope staff to property if assigned to a specific property
        if (u.propertyId && propertyId && String(u.propertyId) !== String(propertyId)) {
          continue;
        }
        const perms: string[] = Array.isArray(u.permissions) ? u.permissions : [];
        if (
          !staffPermission ||
          perms.includes('*') ||
          perms.includes(staffPermission) ||
          perms.includes(`${staffPermission.split(':')[0]}`)
        ) {
          recipientIds.add(String(u._id));
        }
      }
    }

    const docs = Array.from(recipientIds).map((id) => ({
      recipientId: id,
      title,
      message,
      type,
      referenceId: referenceId || '',
      isRead: false,
    }));

    if (docs.length > 0) {
      await Notification.insertMany(docs);
    }
    return docs.length;
  } catch (err) {
    console.error('Error notifying property owners/staff:', err);
    return 0;
  }
}

