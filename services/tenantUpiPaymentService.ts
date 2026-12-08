import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import { resolveScopedPropertyIds } from '@/lib/ownerScope';
import { buildUpiIntentUri, generateUpiTransactionRef, isValidUpiIdFormat, normalizeUpiId } from '@/lib/upi';
import { calculatePeriod } from '@/lib/paymentPlans';
import { TenantUpiPayment } from '@/models/TenantUpiPayment';
import { ResidentProfile } from '@/models/ResidentProfile';
import { RentRecord } from '@/models/RentRecord';
import { PGProperty } from '@/models/PGProperty';
import { Organization } from '@/models/Organization';
import { User } from '@/models/User';
import { AppSettings } from '@/models/AppSettings';
import { PaymentHttpError } from '@/services/razorpayPaymentService';

async function resolvePgOwnerDetails(propertyId: any, residentOrgId?: any) {
  const property = await PGProperty.findById(propertyId);
  if (!property) {
    throw new PaymentHttpError('Associated PG property not found.', 404);
  }

  const organizationId = property.organizationId || residentOrgId || undefined;
  const organization = organizationId ? await Organization.findById(organizationId) : null;

  let ownerUser: any = null;
  if (organization?.ownerId) {
    ownerUser = await User.findById(organization.ownerId).select('_id name email');
  }
  if (!ownerUser) {
    const query: any = { role: 'admin', isActive: true };
    if (organizationId) query.organizationId = organizationId;
    else query.propertyId = propertyId;
    ownerUser = await User.findOne(query).select('_id name email');
  }

  if (!ownerUser) {
    throw new PaymentHttpError('PG Owner account could not be resolved for this property.', 404);
  }

  const settings = await AppSettings.findOne(organizationId ? { organizationId } : {});

  // Prioritize explicit Organization.upiDetails; fallback to non-default AppSettings.upiId
  const settingsUpi =
    settings?.upiId && settings.upiId !== 'pgpay@upi' ? normalizeUpiId(settings.upiId) : '';
  const ownerUpiId = normalizeUpiId(organization?.upiDetails?.upiId) || settingsUpi;

  if (!ownerUpiId || !isValidUpiIdFormat(ownerUpiId)) {
    throw new PaymentHttpError(
      'Your PG owner has not configured a valid UPI ID yet. Please ask your PG owner to add their UPI ID in Admin Profile.',
      400
    );
  }

  const ownerUpiName =
    (organization?.upiDetails?.accountHolderName || '').trim() ||
    (settings?.bankDetails?.accountName && settings.bankDetails.accountName !== 'PG Management Ltd'
      ? settings.bankDetails.accountName
      : '') ||
    ownerUser.name ||
    property.name;

  return {
    property,
    organizationId,
    ownerId: ownerUser._id,
    ownerUpiId,
    ownerUpiName,
  };
}

export async function createTenantUpiIntent({
  user,
  bookingId,
}: {
  user: TokenPayload;
  bookingId?: string;
}) {
  if (user.role !== 'resident') {
    throw new PaymentHttpError('Only authenticated tenants can initiate tenant UPI rent payments.', 403);
  }

  await connectDB();

  let resident: any = null;
  if (user.residentId && mongoose.Types.ObjectId.isValid(user.residentId)) {
    resident = await ResidentProfile.findById(user.residentId);
  }
  if (!resident) {
    resident = await ResidentProfile.findOne({ userId: user.userId });
  }
  if (!resident) {
    throw new PaymentHttpError('Resident profile not found for this account.', 404);
  }
  if (String(resident.userId) !== String(user.userId)) {
    throw new PaymentHttpError('Unauthorized: Tenant session mismatch.', 403);
  }

  // Fetch target booking/RentRecord exclusively owned by this resident
  let rentRecord: any = null;
  if (bookingId) {
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      throw new PaymentHttpError('Invalid bookingId / rentRecordId.', 400);
    }
    rentRecord = await RentRecord.findById(bookingId);
    if (!rentRecord) {
      throw new PaymentHttpError('Booking / rent record not found.', 404);
    }
    if (String(rentRecord.residentId) !== String(resident._id)) {
      throw new PaymentHttpError('Unauthorized: You cannot pay for another tenant booking.', 403);
    }
  } else {
    rentRecord = await RentRecord.findOne({
      residentId: resident._id,
      status: { $in: ['Unpaid', 'Partially Paid', 'Overdue', 'Upcoming'] },
      outstandingAmount: { $gt: 0 },
    }).sort({ rentMonth: 1 });
    if (!rentRecord) {
      throw new PaymentHttpError('No pending rent record found to pay.', 404);
    }
  }

  if (rentRecord.status === 'Paid' || Number(rentRecord.outstandingAmount || 0) <= 0) {
    throw new PaymentHttpError('This rent record is already fully paid.', 409);
  }

  if (rentRecord.status === 'Verification Pending') {
    throw new PaymentHttpError('A manual payment verification is already pending for this rent period.', 409);
  }

  const planType: 'monthly' | 'quarterly' | 'yearly' =
    (rentRecord.planType as any) || (resident.paymentPlan as any) || 'monthly';
  const durationMonths = planType === 'yearly' ? 12 : planType === 'quarterly' ? 6 : 1;
  const fallbackPeriod = calculatePeriod(rentRecord.rentMonth, durationMonths);
  const rentPeriod =
    rentRecord.periodCoveredStart && rentRecord.periodCoveredEnd
      ? `${rentRecord.periodCoveredStart} to ${rentRecord.periodCoveredEnd}`
      : durationMonths > 1
      ? `${fallbackPeriod.start} to ${fallbackPeriod.end}`
      : rentRecord.rentMonth;

  // Authoritative payable amount fetched strictly from DB
  const payableAmount = Math.round(Number(rentRecord.outstandingAmount || 0));
  if (payableAmount <= 0) {
    throw new PaymentHttpError('Payable rent amount must be greater than zero.', 400);
  }

  // Resolve tenant's actual PG Owner and current verified-format UPI ID from DB
  const { property, organizationId, ownerId, ownerUpiId, ownerUpiName } =
    await resolvePgOwnerDetails(resident.propertyId, resident.organizationId);

  // Prevent duplicate PAID record for this booking & rentPeriod
  const alreadyPaid = await TenantUpiPayment.findOne({
    tenantId: resident._id,
    bookingId: rentRecord._id,
    rentPeriod,
    status: 'PAID',
  });
  if (alreadyPaid) {
    throw new PaymentHttpError('This rent period has already been paid.', 409);
  }

  // Reuse an open PENDING record if amount & current owner UPI match (prevents duplicate rows),
  // otherwise expire older PENDING attempts so newly updated owner UPI IDs take effect cleanly.
  const openPending = await TenantUpiPayment.findOne({
    tenantId: resident._id,
    bookingId: rentRecord._id,
    rentPeriod,
    status: 'PENDING',
  }).sort({ createdAt: -1 });

  if (
    openPending &&
    openPending.ownerUpiIdSnapshot === ownerUpiId &&
    Number(openPending.amount) === payableAmount
  ) {
    return {
      reused: true,
      payment: {
        id: openPending._id.toString(),
        tenantId: String(openPending.tenantId),
        ownerId: String(openPending.ownerId),
        bookingId: String(openPending.bookingId),
        rentPeriod: openPending.rentPeriod,
        planType: openPending.planType,
        amount: openPending.amount,
        currency: openPending.currency,
        transactionReference: openPending.transactionReference,
        paymentMethod: openPending.paymentMethod,
        ownerUpiIdSnapshot: openPending.ownerUpiIdSnapshot,
        ownerUpiNameSnapshot: openPending.ownerUpiNameSnapshot,
        upiIntentUri: openPending.upiIntentUri,
        status: openPending.status,
        createdAt: openPending.createdAt,
      },
    };
  }

  if (openPending) {
    await TenantUpiPayment.updateMany(
      {
        tenantId: resident._id,
        bookingId: rentRecord._id,
        rentPeriod,
        status: 'PENDING',
      },
      { $set: { status: 'EXPIRED' } }
    );
  }

  const transactionReference = generateUpiTransactionRef();
  const upiIntentUri = buildUpiIntentUri({
    payeeVpa: ownerUpiId,
    payeeName: ownerUpiName,
    transactionRef: transactionReference,
    transactionNote: `${property.name} Rent ${rentPeriod}`.slice(0, 80),
    amountRupees: payableAmount,
    currency: 'INR',
  });

  const payment = await TenantUpiPayment.create({
    tenantId: resident._id,
    userId: user.userId,
    ownerId,
    organizationId,
    propertyId: property._id,
    bookingId: rentRecord._id,
    rentPeriod,
    planType,
    amount: payableAmount,
    currency: 'INR',
    transactionReference,
    paymentMethod: 'UPI_INTENT',
    ownerUpiIdSnapshot: ownerUpiId,
    ownerUpiNameSnapshot: ownerUpiName,
    upiIntentUri,
    status: 'PENDING',
    verificationProvider: 'UNINTEGRATED',
  });

  return {
    reused: false,
    payment: {
      id: payment._id.toString(),
      tenantId: String(payment.tenantId),
      ownerId: String(payment.ownerId),
      bookingId: String(payment.bookingId),
      rentPeriod: payment.rentPeriod,
      planType: payment.planType,
      amount: payment.amount,
      currency: payment.currency,
      transactionReference: payment.transactionReference,
      paymentMethod: payment.paymentMethod,
      ownerUpiIdSnapshot: payment.ownerUpiIdSnapshot,
      ownerUpiNameSnapshot: payment.ownerUpiNameSnapshot,
      upiIntentUri: payment.upiIntentUri,
      status: payment.status,
      createdAt: payment.createdAt,
    },
  };
}

export async function listTenantUpiPayments({
  user,
  bookingId,
}: {
  user: TokenPayload;
  bookingId?: string;
}) {
  await connectDB();

  const query: Record<string, any> = {};
  if (bookingId) query.bookingId = bookingId;

  if (user.role === 'resident') {
    query.tenantId = user.residentId;
  } else {
    const propertyIds = await resolveScopedPropertyIds(user);
    if (propertyIds !== undefined) {
      query.propertyId = { $in: propertyIds };
    }
  }

  return TenantUpiPayment.find(query)
    .populate('tenantId', 'fullName phone')
    .populate('bookingId', 'rentMonth status outstandingAmount')
    .sort({ createdAt: -1 })
    .limit(100);
}
