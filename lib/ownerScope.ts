import mongoose from 'mongoose';
import { TokenPayload } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import { Organization } from '@/models/Organization';
import { PGProperty } from '@/models/PGProperty';
import { ResidentProfile } from '@/models/ResidentProfile';

export class ScopeHttpError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface ResolvedOwnerScope {
  isVendor: boolean;
  organizationId?: string;
  allowedPropertyIds: mongoose.Types.ObjectId[];
}

/**
 * Resolves the strict organization and PG property boundary for the authenticated user.
 * PG owners (admin/staff) ONLY see properties owned by their organization/account.
 */
export async function resolveOwnerScope(user: TokenPayload): Promise<ResolvedOwnerScope> {
  if (user.role === 'vendor') {
    return {
      isVendor: true,
      allowedPropertyIds: [],
    };
  }

  await connectDB();

  let organizationId = user.organizationId;

  if (!organizationId && (user.role === 'admin' || user.role === 'staff')) {
    const ownedOrg = await Organization.findOne({ ownerId: user.userId }).select('_id');
    if (ownedOrg) {
      organizationId = ownedOrg._id.toString();
    }
  }

  if (user.role === 'resident') {
    if (user.propertyId && mongoose.Types.ObjectId.isValid(user.propertyId)) {
      return {
        isVendor: false,
        organizationId,
        allowedPropertyIds: [new mongoose.Types.ObjectId(user.propertyId)],
      };
    }
    if (user.residentId && mongoose.Types.ObjectId.isValid(user.residentId)) {
      const resident = await ResidentProfile.findById(user.residentId).select('propertyId organizationId');
      if (resident?.propertyId) {
        return {
          isVendor: false,
          organizationId: resident.organizationId?.toString() || organizationId,
          allowedPropertyIds: [resident.propertyId as mongoose.Types.ObjectId],
        };
      }
    }
    return { isVendor: false, organizationId, allowedPropertyIds: [] };
  }

  // Admin / Staff scope
  if (organizationId && mongoose.Types.ObjectId.isValid(organizationId)) {
    const orgProperties = await PGProperty.find({ organizationId }).select('_id');
    const propIds = orgProperties.map((p) => p._id as mongoose.Types.ObjectId);
    if (
      user.propertyId &&
      mongoose.Types.ObjectId.isValid(user.propertyId) &&
      !propIds.some((id) => String(id) === String(user.propertyId))
    ) {
      const fallbackProp = await PGProperty.findOne({
        _id: user.propertyId,
        $or: [{ organizationId }, { organizationId: { $exists: false } }, { organizationId: null }],
      }).select('_id');
      if (fallbackProp) {
        propIds.push(fallbackProp._id as mongoose.Types.ObjectId);
      }
    }
    return {
      isVendor: false,
      organizationId,
      allowedPropertyIds: propIds,
    };
  }

  if (user.propertyId && mongoose.Types.ObjectId.isValid(user.propertyId)) {
    return {
      isVendor: false,
      organizationId: undefined,
      allowedPropertyIds: [new mongoose.Types.ObjectId(user.propertyId)],
    };
  }

  return { isVendor: false, organizationId: undefined, allowedPropertyIds: [] };
}

/**
 * Returns strict ObjectId[] property filters for queries.
 * If requestedPropertyId is passed, verifies ownership first (403 on mismatch).
 */
export async function resolveScopedPropertyIds(
  user: TokenPayload,
  requestedPropertyId?: string | null
): Promise<mongoose.Types.ObjectId[] | undefined> {
  const scope = await resolveOwnerScope(user);

  if (scope.isVendor) {
    if (requestedPropertyId) {
      if (!mongoose.Types.ObjectId.isValid(requestedPropertyId)) {
        throw new ScopeHttpError('Invalid propertyId.', 400);
      }
      return [new mongoose.Types.ObjectId(requestedPropertyId)];
    }
    return undefined; // Vendor sees all across platform
  }

  if (requestedPropertyId) {
    if (!mongoose.Types.ObjectId.isValid(requestedPropertyId)) {
      throw new ScopeHttpError('Invalid propertyId.', 400);
    }
    const isAllowed = scope.allowedPropertyIds.some(
      (id) => String(id) === String(requestedPropertyId)
    );
    if (!isAllowed) {
      throw new ScopeHttpError('Forbidden: This property does not belong to your account.', 403);
    }
    return [new mongoose.Types.ObjectId(requestedPropertyId)];
  }

  return scope.allowedPropertyIds;
}

export async function assertPropertyOwnership(user: TokenPayload, propertyId: any) {
  if (!propertyId) {
    throw new ScopeHttpError('Property reference is required.', 400);
  }
  const scope = await resolveOwnerScope(user);
  if (scope.isVendor) return;

  const allowed = scope.allowedPropertyIds.some((id) => String(id) === String(propertyId));
  if (!allowed) {
    throw new ScopeHttpError('Forbidden: You do not have access to this PG property.', 403);
  }
}

export async function getScopedResidentIds(
  user: TokenPayload,
  requestedPropertyId?: string | null
): Promise<mongoose.Types.ObjectId[] | undefined> {
  const propertyIds = await resolveScopedPropertyIds(user, requestedPropertyId);
  if (propertyIds === undefined) return undefined;
  if (propertyIds.length === 0) return [];

  const residents = await ResidentProfile.find({ propertyId: { $in: propertyIds } }).select('_id');
  return residents.map((r) => r._id as mongoose.Types.ObjectId);
}

export async function assertResidentOwnership(user: TokenPayload, residentId: any) {
  if (!residentId) {
    throw new ScopeHttpError('Resident reference is required.', 400);
  }
  await connectDB();

  if (user.role === 'resident') {
    if (!user.residentId || String(user.residentId) !== String(residentId)) {
      throw new ScopeHttpError('Forbidden: You can only access your own resident record.', 403);
    }
    return;
  }

  if (user.role === 'vendor') return;

  const resident = await ResidentProfile.findById(residentId).select('propertyId organizationId');
  if (!resident) {
    throw new ScopeHttpError('Resident profile not found.', 404);
  }

  const scope = await resolveOwnerScope(user);
  const propAllowed = scope.allowedPropertyIds.some(
    (id) => String(id) === String(resident.propertyId)
  );
  const orgAllowed =
    scope.organizationId &&
    resident.organizationId &&
    String(scope.organizationId) === String(resident.organizationId);

  if (!propAllowed && !orgAllowed) {
    throw new ScopeHttpError('Forbidden: This resident belongs to another PG owner.', 403);
  }
}
