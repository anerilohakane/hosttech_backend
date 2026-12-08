import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import {
  extractSafeRazorpayError,
  getRazorpayClient,
  getRazorpayKeyId,
  sanitizeRazorpayPaymentSnapshot,
  verifyRazorpayPaymentSignature,
} from '@/lib/razorpay';
import { calculatePeriod } from '@/lib/paymentPlans';
import { addMonthsCalendar, makeCalendarDate, parseISTCalendarDate, getCycleForBillingMonth } from '@/lib/rentCycle';
import { createInAppNotification } from '@/lib/notifications';
import { logAudit } from '@/lib/audit';
import { generateReceiptPDF } from '@/lib/pdf';
import {
  sendAdminPaymentNotificationEmail,
  sendTenantPaymentConfirmationEmail,
} from '@/lib/emailService';
import { PaymentTransaction, IPaymentTransaction, PaymentPurpose } from '@/models/PaymentTransaction';
import { WebhookEventLog } from '@/models/WebhookEventLog';
import { ResidentProfile } from '@/models/ResidentProfile';
import { RentRecord } from '@/models/RentRecord';
import { SecurityDeposit } from '@/models/SecurityDeposit';
import { PGProperty } from '@/models/PGProperty';
import { Organization } from '@/models/Organization';
import { User } from '@/models/User';
import { AppSettings } from '@/models/AppSettings';
import { PaymentSubmission } from '@/models/PaymentSubmission';
import { PaymentReceipt } from '@/models/PaymentReceipt';
import '@/models/Room';
import '@/models/Bed';

export class PaymentHttpError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function normalizePurpose(purpose?: string, planType?: string): PaymentPurpose {
  if (purpose === 'SECURITY_DEPOSIT' || purpose === 'RENT_AND_DEPOSIT' || purpose === 'OTHER') {
    return purpose;
  }
  if (purpose === 'YEARLY_RENT' || planType === 'yearly') return 'YEARLY_RENT';
  if (purpose === 'QUARTERLY_RENT' || planType === 'quarterly') return 'QUARTERLY_RENT';
  if (purpose === 'MONTHLY_RENT' || planType === 'monthly') return 'MONTHLY_RENT';
  return 'MONTHLY_RENT';
}

function normalizePlanType(planType?: string, purpose?: string): 'monthly' | 'quarterly' | 'yearly' {
  if (planType === 'yearly' || purpose === 'YEARLY_RENT') return 'yearly';
  if (planType === 'quarterly' || purpose === 'QUARTERLY_RENT') return 'quarterly';
  return 'monthly';
}

async function resolveOwnerAndOrganization(propertyId: any, residentOrgId?: any) {
  const property = await PGProperty.findById(propertyId);
  const organizationId = property?.organizationId || residentOrgId || undefined;
  let organization: any = null;
  let pgOwnerId: any = undefined;

  if (organizationId) {
    organization = await Organization.findById(organizationId);
    if (organization?.ownerId) {
      pgOwnerId = organization.ownerId;
    }
  }

  if (!pgOwnerId) {
    const adminQuery: any = { role: 'admin', isActive: true };
    if (organizationId) adminQuery.organizationId = organizationId;
    else if (propertyId) adminQuery.propertyId = propertyId;
    const ownerAdmin = await User.findOne(adminQuery).select('_id email name');
    if (ownerAdmin) {
      pgOwnerId = ownerAdmin._id;
    }
  }

  return { property, organization, organizationId, pgOwnerId };
}

async function getAdminContactForProperty(propertyId?: any, organizationId?: any) {
  try {
    let admin = null;
    if (propertyId) {
      admin = await User.findOne({ propertyId, role: 'admin', isActive: true }).select('email name');
    }
    if (!admin && organizationId) {
      admin = await User.findOne({ organizationId, role: 'admin', isActive: true }).select('email name');
    }
    if (!admin && organizationId) {
      const org = await Organization.findById(organizationId).select('ownerId');
      if (org?.ownerId) {
        admin = await User.findById(org.ownerId).select('email name');
      }
    }
    if (admin?.email) {
      return { email: admin.email, name: admin.name || 'PG Admin' };
    }
  } catch (err) {
    console.error('[Razorpay Admin Email Lookup Error]:', err);
  }
  return null;
}

function computePaidUntil(
  cycleStartDate: Date | string | undefined,
  joiningDate: Date | string | undefined,
  startRentMonth: string,
  durationMonths: number
): Date {
  const start = cycleStartDate
    ? parseISTCalendarDate(cycleStartDate)
    : parseISTCalendarDate(getCycleForBillingMonth(joiningDate || new Date(), startRentMonth).cycleStartDate);
  const endCal = addMonthsCalendar(start, durationMonths);
  return makeCalendarDate(endCal);
}

/**
 * Validates that the authenticated caller owns or manages the target resident & organization.
 */
function assertCallerOwnership({
  user,
  resident,
  property,
  organizationId,
}: {
  user: TokenPayload;
  resident: any;
  property: any;
  organizationId?: any;
}) {
  if (user.role === 'resident') {
    if (!user.residentId || String(user.residentId) !== String(resident._id)) {
      throw new PaymentHttpError('Unauthorized: You can only pay for your own tenancy.', 403);
    }
    if (String(resident.userId) !== String(user.userId)) {
      throw new PaymentHttpError('Unauthorized: Account mismatch for this resident profile.', 403);
    }
    if (user.organizationId && organizationId && String(user.organizationId) !== String(organizationId)) {
      throw new PaymentHttpError('Unauthorized: Cross-organization payment access denied.', 403);
    }
    if (user.propertyId && property && String(user.propertyId) !== String(property._id)) {
      throw new PaymentHttpError('Unauthorized: Property mismatch for this tenant.', 403);
    }
    return;
  }

  if (user.role === 'admin') {
    if (user.organizationId && organizationId && String(user.organizationId) !== String(organizationId)) {
      throw new PaymentHttpError('Forbidden: You cannot manage payments belonging to another PG owner.', 403);
    }
    if (user.propertyId && property && String(user.propertyId) !== String(property._id)) {
      throw new PaymentHttpError('Forbidden: Property belongs to a different PG owner.', 403);
    }
    return;
  }

  throw new PaymentHttpError('Forbidden: Role not permitted to initiate payments.', 403);
}

/**
 * Authoritatively computes payable amount from MongoDB records.
 * Never trusts amounts provided by the client.
 */
async function computeAuthoritativeOrderDetails({
  resident,
  rentRecordId,
  securityDepositId,
  requestedPlanType,
  purposeInput,
  callerRole,
}: {
  resident: any;
  rentRecordId?: string;
  securityDepositId?: string;
  requestedPlanType?: 'monthly' | 'quarterly' | 'yearly';
  purposeInput?: string;
  callerRole?: string;
}) {
  const initialPurpose = normalizePurpose(purposeInput, requestedPlanType);
  if (initialPurpose === 'SECURITY_DEPOSIT') {
    const depQuery: any = securityDepositId
      ? { _id: securityDepositId, residentId: resident._id }
      : { residentId: resident._id };
    const deposit = await SecurityDeposit.findOne(depQuery);
    if (!deposit) {
      throw new PaymentHttpError('Security deposit record not found for this resident.', 404);
    }
    const outstanding = Math.max(0, Number(deposit.depositRequired || 0) - Number(deposit.depositReceived || 0));
    if (outstanding <= 0) {
      throw new PaymentHttpError('Security deposit is already fully paid.', 409);
    }
    return {
      payableRupees: Math.round(outstanding),
      rentRecord: null as any,
      securityDeposit: deposit,
      durationMonths: 1,
      periodCovered: 'Security Deposit',
      description: `Security Deposit for ${resident.fullName}`,
      planDetailsToApply: null as any,
    };
  }

  if (!rentRecordId) {
    throw new PaymentHttpError('Rent record reference (rentRecordId) is required.', 400);
  }

  const rentRecord = await RentRecord.findById(rentRecordId);
  if (!rentRecord) {
    throw new PaymentHttpError('Rent record not found.', 404);
  }

  if (String(rentRecord.residentId) !== String(resident._id)) {
    throw new PaymentHttpError('Unauthorized: Rent record does not belong to this tenant.', 403);
  }

  if (rentRecord.status === 'Paid' || Number(rentRecord.outstandingAmount || 0) <= 0) {
    throw new PaymentHttpError('This rent record is already paid.', 409);
  }

  if (rentRecord.status === 'Verification Pending') {
    throw new PaymentHttpError('A manual payment proof verification is already pending for this rent record.', 409);
  }

  const ownerAssignedPlan = (rentRecord.planType || resident.paymentPlan || 'monthly') as
    | 'monthly'
    | 'quarterly'
    | 'yearly';

  if (callerRole === 'resident' && requestedPlanType && requestedPlanType !== ownerAssignedPlan) {
    throw new PaymentHttpError(
      'Rent payment plan is set by your PG owner and cannot be changed by the tenant.',
      403
    );
  }

  const effectivePlanType: 'monthly' | 'quarterly' | 'yearly' =
    callerRole === 'resident' ? ownerAssignedPlan : requestedPlanType || ownerAssignedPlan;
  const effectivePurpose = normalizePurpose(purposeInput, effectivePlanType);

  const durationMonths = effectivePlanType === 'yearly' ? 12 : effectivePlanType === 'quarterly' ? 6 : 1;
  const period = calculatePeriod(rentRecord.rentMonth, durationMonths);
  const periodCovered = `${period.start} to ${period.end}`;

  const currentRecordPlan = rentRecord.planType || 'monthly';
  let payableRupees = Number(rentRecord.outstandingAmount || 0);
  let planDetailsToApply: {
    planType: 'monthly' | 'quarterly' | 'yearly';
    durationMonths: number;
    periodStart: string;
    periodEnd: string;
    discountAmount: number;
    rentAmount: number;
    totalPayable: number;
    outstandingAmount: number;
  } | null = null;

  // Only PG admin/staff can adjust the billing plan on an unpaid record
  if (callerRole !== 'resident' && effectivePlanType !== currentRecordPlan) {
    if (Number(rentRecord.amountPaid || 0) > 0) {
      throw new PaymentHttpError(
        'Cannot switch billing plan after a partial payment has been made on this record. Please pay the remaining balance.',
        400
      );
    }

    const room: any = resident.roomId;
    const actualMonthlyRent = Number(resident.monthlyRent || room?.defaultRent || 0);
    if (actualMonthlyRent <= 0) {
      throw new PaymentHttpError('Assigned room monthly rent is invalid. Please contact PG management.', 400);
    }

    const settings = await AppSettings.findOne(
      resident.organizationId ? { organizationId: resident.organizationId } : {}
    );
    const discountsAllowed = settings?.planDiscounts?.enablePlanDiscounts === true;
    const discountPct = discountsAllowed
      ? effectivePlanType === 'yearly'
        ? settings?.planDiscounts?.yearlyDiscountPercent || 0
        : effectivePlanType === 'quarterly'
        ? settings?.planDiscounts?.quarterlyDiscountPercent || 0
        : settings?.planDiscounts?.monthlyDiscountPercent || 0
      : 0;

    const basePlanSubtotal = actualMonthlyRent * durationMonths;
    const discountAmount = Math.round((basePlanSubtotal * discountPct) / 100);
    const lightBill = Number(rentRecord.electricityAmount || 0);
    const prevOut = Number(rentRecord.previousOutstanding || 0);
    const adj = Number(rentRecord.adjustmentAmount || 0);
    const totalPayable = Math.max(0, basePlanSubtotal - discountAmount + lightBill + prevOut + adj);

    payableRupees = totalPayable;
    planDetailsToApply = {
      planType: effectivePlanType,
      durationMonths,
      periodStart: period.start,
      periodEnd: period.end,
      discountAmount,
      rentAmount: basePlanSubtotal,
      totalPayable,
      outstandingAmount: totalPayable,
    };
  }

  if (payableRupees <= 0) {
    throw new PaymentHttpError('Calculated payable amount must be greater than zero.', 400);
  }

  return {
    payableRupees: Math.round(payableRupees),
    rentRecord,
    securityDeposit: null as any,
    planType: effectivePlanType,
    purpose: effectivePurpose,
    durationMonths,
    periodCovered,
    description: `${effectivePlanType.toUpperCase()} Rent (${periodCovered}) - ${rentRecord.rentMonth}`,
    planDetailsToApply,
  };
}

export async function createRazorpayOrderForUser({
  user,
  residentIdInput,
  rentRecordId,
  securityDepositId,
  purposeInput,
  planTypeInput,
}: {
  user: TokenPayload;
  residentIdInput?: string;
  rentRecordId?: string;
  securityDepositId?: string;
  purposeInput?: string;
  planTypeInput?: string;
}) {
  await connectDB();

  let targetResidentId = residentIdInput;
  if (user.role === 'resident') {
    if (residentIdInput && String(residentIdInput) !== String(user.residentId)) {
      throw new PaymentHttpError('Unauthorized: Cannot create payment order for another tenant.', 403);
    }
    targetResidentId = user.residentId;
  }

  if (!targetResidentId || !mongoose.Types.ObjectId.isValid(targetResidentId)) {
    throw new PaymentHttpError('Valid residentId is required.', 400);
  }

  const resident = await ResidentProfile.findById(targetResidentId).populate('roomId');
  if (!resident) {
    throw new PaymentHttpError('Resident profile not found.', 404);
  }

  const { property, organization, organizationId, pgOwnerId } = await resolveOwnerAndOrganization(
    resident.propertyId,
    resident.organizationId
  );

  if (!property) {
    throw new PaymentHttpError('Associated PG property not found.', 404);
  }

  assertCallerOwnership({ user, resident, property, organizationId });

  if (organization?.settings?.allowOnlinePayments === false) {
    throw new PaymentHttpError('Online payments are currently disabled for this PG property.', 403);
  }

  const requestedPlanType = planTypeInput ? normalizePlanType(planTypeInput, purposeInput) : undefined;

  const orderData = await computeAuthoritativeOrderDetails({
    resident,
    rentRecordId,
    securityDepositId,
    requestedPlanType,
    purposeInput,
    callerRole: user.role,
  });

  const planType: 'monthly' | 'quarterly' | 'yearly' = (orderData as any).planType || requestedPlanType || 'monthly';
  const purpose = (orderData as any).purpose || normalizePurpose(purposeInput, planType);

  // Check for existing active/completed transaction on this obligation to prevent duplicate orders
  const dupFilter: any = {
    residentId: resident._id,
    paymentPurpose: purpose,
  };
  if (orderData.rentRecord) dupFilter.rentRecordId = orderData.rentRecord._id;
  if (orderData.securityDeposit) dupFilter.securityDepositId = orderData.securityDeposit._id;

  const settledOrAuthorized = await PaymentTransaction.findOne({
    ...dupFilter,
    status: { $in: ['AUTHORIZED', 'SUCCESS'] },
  });
  if (settledOrAuthorized) {
    throw new PaymentHttpError(
      'Duplicate payment blocked: a payment for this record is already authorized or completed.',
      409
    );
  }

  // Reuse recent open CREATED order if amount and plan match exactly (prevents duplicate Razorpay orders)
  const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
  const existingOpenOrder = await PaymentTransaction.findOne({
    ...dupFilter,
    planType,
    amount: orderData.payableRupees,
    status: 'CREATED',
    createdAt: { $gte: fifteenMinsAgo },
  }).sort({ createdAt: -1 });

  const keyId = getRazorpayKeyId();

  if (existingOpenOrder) {
    return {
      reusedOrder: true,
      orderId: existingOpenOrder.razorpayOrderId,
      transactionId: existingOpenOrder._id.toString(),
      amount: existingOpenOrder.amountInPaise,
      amountInRupees: existingOpenOrder.amount,
      currency: existingOpenOrder.currency,
      keyId,
      receipt: existingOpenOrder.receiptNumberRef,
      description: existingOpenOrder.description,
      paymentPurpose: existingOpenOrder.paymentPurpose,
      planType: existingOpenOrder.planType,
      prefill: {
        name: resident.fullName,
        email: resident.email,
        contact: resident.phone,
      },
      propertyName: property.name,
      pgOwnerId: existingOpenOrder.pgOwnerId?.toString(),
    };
  }

  // Create new Razorpay order via SDK
  const amountInPaise = Math.round(orderData.payableRupees * 100);
  const receiptRef = `HT_${String(resident._id).slice(-6)}_${Date.now().toString(36).toUpperCase()}`;

  const razorpay = getRazorpayClient();
  let rzpOrder: any;
  try {
    rzpOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: receiptRef,
      notes: {
        residentId: String(resident._id),
        propertyId: String(property._id),
        ...(organizationId ? { organizationId: String(organizationId) } : {}),
        ...(pgOwnerId ? { pgOwnerId: String(pgOwnerId) } : {}),
        ...(orderData.rentRecord ? { rentRecordId: String(orderData.rentRecord._id) } : {}),
        paymentPurpose: purpose,
        planType,
      },
    });
  } catch (rzpErr: any) {
    const safeMsg = extractSafeRazorpayError(rzpErr);
    console.error('[Razorpay Order Create Error]:', safeMsg);
    const httpStatus = rzpErr?.statusCode === 429 ? 429 : 502;
    throw new PaymentHttpError(safeMsg, httpStatus);
  }

  const tx = await PaymentTransaction.create({
    residentId: resident._id,
    userId: user.userId,
    organizationId,
    pgOwnerId,
    propertyId: property._id,
    rentRecordId: orderData.rentRecord?._id,
    securityDepositId: orderData.securityDeposit?._id,
    razorpayOrderId: rzpOrder.id,
    receiptNumberRef: receiptRef,
    amount: orderData.payableRupees,
    amountInPaise,
    currency: rzpOrder.currency || 'INR',
    paymentPurpose: purpose,
    planType,
    planDurationMonths: orderData.durationMonths,
    periodCovered: orderData.periodCovered,
    description: orderData.description,
    status: 'CREATED',
    settlementMetadata: {
      mode: 'DIRECT_PLATFORM',
      pgOwnerId,
    },
    gatewaySnapshot: {
      orderStatus: rzpOrder.status,
      orderCreatedAt: rzpOrder.created_at,
    },
  });

  return {
    reusedOrder: false,
    orderId: tx.razorpayOrderId,
    transactionId: tx._id.toString(),
    amount: tx.amountInPaise,
    amountInRupees: tx.amount,
    currency: tx.currency,
    keyId,
    receipt: tx.receiptNumberRef,
    description: tx.description,
    paymentPurpose: tx.paymentPurpose,
    planType: tx.planType,
    prefill: {
      name: resident.fullName,
      email: resident.email,
      contact: resident.phone,
    },
    propertyName: property.name,
    pgOwnerId: tx.pgOwnerId?.toString(),
  };
}

/**
 * Atomically settles a verified/captured PaymentTransaction once and only once.
 * Safe against concurrent verify + webhook race conditions.
 */
export async function settleRazorpayPaymentSuccess({
  txId,
  paymentId,
  signature,
  signatureVerified,
  paymentMethod,
  gatewaySnapshot,
  webhookEventId,
  webhookEventType,
}: {
  txId: mongoose.Types.ObjectId | string;
  paymentId: string;
  signature?: string;
  signatureVerified: boolean;
  paymentMethod?: string;
  gatewaySnapshot?: Record<string, any>;
  webhookEventId?: string;
  webhookEventType?: string;
}): Promise<{ transaction: IPaymentTransaction; alreadySettled: boolean; receipt?: any }> {
  await connectDB();

  const updateSet: Record<string, any> = {
    status: 'SUCCESS',
    razorpayPaymentId: paymentId,
    paidAt: new Date(),
  };
  if (signature) updateSet.razorpaySignature = signature;
  if (signatureVerified) {
    updateSet.signatureVerified = true;
    updateSet.signatureVerifiedAt = new Date();
  }
  if (paymentMethod) updateSet.paymentMethod = paymentMethod;
  if (gatewaySnapshot) updateSet.gatewaySnapshot = gatewaySnapshot;
  if (webhookEventType) {
    updateSet.webhookProcessed = true;
    updateSet.lastWebhookEvent = webhookEventType;
    updateSet.lastWebhookAt = new Date();
  }

  const atomicUpdate: any = { $set: updateSet };
  if (webhookEventId) {
    atomicUpdate.$addToSet = { processedWebhookEventIds: webhookEventId };
  }

  // Atomic lock: only one caller can transition status -> SUCCESS
  const claimedTx = await PaymentTransaction.findOneAndUpdate(
    {
      _id: txId,
      status: { $in: ['CREATED', 'PENDING', 'AUTHORIZED', 'FAILED'] },
    },
    atomicUpdate,
    { new: true }
  );

  if (!claimedTx) {
    // Already SUCCESS or REFUNDED — update audit/webhook markers without re-settling ledgers
    const followUpSet: Record<string, any> = {};
    if (signatureVerified) {
      followUpSet.signatureVerified = true;
      followUpSet.signatureVerifiedAt = new Date();
      if (signature) followUpSet.razorpaySignature = signature;
    }
    if (webhookEventType) {
      followUpSet.webhookProcessed = true;
      followUpSet.lastWebhookEvent = webhookEventType;
      followUpSet.lastWebhookAt = new Date();
    }
    if (paymentMethod) followUpSet.paymentMethod = paymentMethod;

    const existingUpdate: any = {};
    if (Object.keys(followUpSet).length > 0) existingUpdate.$set = followUpSet;
    if (webhookEventId) existingUpdate.$addToSet = { processedWebhookEventIds: webhookEventId };

    const existing =
      Object.keys(existingUpdate).length > 0
        ? await PaymentTransaction.findByIdAndUpdate(txId, existingUpdate, { new: true })
        : await PaymentTransaction.findById(txId);

    if (!existing) {
      throw new PaymentHttpError('Payment transaction not found.', 404);
    }

    const existingReceipt = existing.paymentReceiptId
      ? await PaymentReceipt.findById(existing.paymentReceiptId)
      : await PaymentReceipt.findOne({ razorpayOrderId: existing.razorpayOrderId });

    return { transaction: existing, alreadySettled: true, receipt: existingReceipt };
  }

  // Apply ledger updates for RentRecord or SecurityDeposit
  const resident = await ResidentProfile.findById(claimedTx.residentId).populate('roomId').populate('bedId');
  const property = await PGProperty.findById(claimedTx.propertyId);

  let receipt: any = await PaymentReceipt.findOne({ razorpayOrderId: claimedTx.razorpayOrderId });
  let submission: any = await PaymentSubmission.findOne({ razorpayOrderId: claimedTx.razorpayOrderId });

  if (claimedTx.rentRecordId && !receipt) {
    const rentRecord = await RentRecord.findById(claimedTx.rentRecordId);
    if (rentRecord) {
      const planType = claimedTx.planType || 'monthly';
      const durationMonths = claimedTx.planDurationMonths || 1;
      const period = calculatePeriod(rentRecord.rentMonth, durationMonths);
      const periodCovered = claimedTx.periodCovered || `${period.start} to ${period.end}`;

      if (planType !== (rentRecord.planType || 'monthly') && Number(rentRecord.amountPaid || 0) === 0 && resident) {
        const room: any = resident.roomId;
        const monthlyRent = Number(resident.monthlyRent || room?.defaultRent || 0);
        const settings = await AppSettings.findOne();
        const discountsAllowed = settings?.planDiscounts?.enablePlanDiscounts === true;
        const discountPct = discountsAllowed
          ? planType === 'yearly'
            ? settings?.planDiscounts?.yearlyDiscountPercent || 0
            : planType === 'quarterly'
            ? settings?.planDiscounts?.quarterlyDiscountPercent || 0
            : settings?.planDiscounts?.monthlyDiscountPercent || 0
          : 0;
        const baseSubtotal = monthlyRent * durationMonths;
        const discountAmount = Math.round((baseSubtotal * discountPct) / 100);
        const lightBill = Number(rentRecord.electricityAmount || 0);
        const prevOut = Number(rentRecord.previousOutstanding || 0);
        const adj = Number(rentRecord.adjustmentAmount || 0);

        rentRecord.planType = planType;
        rentRecord.planDurationMonths = durationMonths;
        rentRecord.periodCoveredStart = period.start;
        rentRecord.periodCoveredEnd = period.end;
        rentRecord.planDiscountAmount = discountAmount;
        rentRecord.rentAmount = baseSubtotal;
        rentRecord.totalPayable = Math.max(0, baseSubtotal - discountAmount + lightBill + prevOut + adj);
      }

      rentRecord.amountPaid = Number(rentRecord.amountPaid || 0) + Number(claimedTx.amount);
      rentRecord.outstandingAmount = Math.max(0, Number(rentRecord.totalPayable || 0) - rentRecord.amountPaid);
      rentRecord.status = rentRecord.outstandingAmount === 0 ? 'Paid' : 'Partially Paid';
      await rentRecord.save();

      if (!submission) {
        submission = await PaymentSubmission.create({
          residentId: claimedTx.residentId,
          rentRecordId: rentRecord._id,
          rentMonth: rentRecord.rentMonth,
          planType,
          planDurationMonths: durationMonths,
          periodCovered,
          amount: claimedTx.amount,
          paymentMethod: 'Razorpay',
          paymentDate: claimedTx.paidAt || new Date(),
          transactionId: paymentId,
          razorpayOrderId: claimedTx.razorpayOrderId,
          razorpayPaymentId: paymentId,
          remarks: `Online payment via Razorpay (${paymentMethod || 'Online'})`,
          status: 'Approved',
          verifiedBy: claimedTx.userId,
          verifiedAt: new Date(),
        });
      }

      const settings = await AppSettings.findOne();
      const prefix = settings?.receiptPrefix || 'REC';
      const receiptNumber = `${prefix}-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

      receipt = await PaymentReceipt.create({
        receiptNumber,
        propertyId: rentRecord.propertyId,
        residentId: claimedTx.residentId,
        rentRecordId: rentRecord._id,
        paymentSubmissionId: submission._id,
        rentMonth: rentRecord.rentMonth,
        planType,
        planDurationMonths: durationMonths,
        periodCovered,
        amount: claimedTx.amount,
        paymentMethod: 'Razorpay',
        paymentDate: claimedTx.paidAt || new Date(),
        transactionReference: paymentId,
        razorpayOrderId: claimedTx.razorpayOrderId,
        razorpayPaymentId: paymentId,
        remainingBalance: rentRecord.outstandingAmount,
        receivedBy: claimedTx.pgOwnerId || claimedTx.userId,
        notes: `Razorpay Order ${claimedTx.razorpayOrderId}`,
      });

      claimedTx.paymentSubmissionId = submission._id;
      claimedTx.paymentReceiptId = receipt._id;
      await claimedTx.save();

      if (resident) {
        resident.paymentPlan = planType;
        resident.lastPaymentDate = claimedTx.paidAt || new Date();
        resident.lastPaymentAmount = claimedTx.amount;
        if (rentRecord.status === 'Paid') {
          resident.paidUntilDate = computePaidUntil(
            rentRecord.cycleStartDate,
            resident.joiningDate,
            rentRecord.rentMonth,
            durationMonths
          );
        }
        await resident.save();

        await createInAppNotification({
          recipientId: resident.userId,
          title: 'Online Payment Successful',
          message: `Your Razorpay payment of ₹${claimedTx.amount.toLocaleString('en-IN')} for ${rentRecord.rentMonth} (${periodCovered}) is confirmed. Receipt ${receiptNumber} generated.`,
          type: 'Payment',
          referenceId: receipt._id.toString(),
        });

        await logAudit({
          action: 'Razorpay Payment Settled',
          module: 'Payments',
          recordId: claimedTx._id.toString(),
          adminId: String(claimedTx.userId),
          adminName: resident.fullName,
          newValues: {
            razorpayOrderId: claimedTx.razorpayOrderId,
            razorpayPaymentId: paymentId,
            amount: claimedTx.amount,
            receiptNumber,
            rentRecordStatus: rentRecord.status,
          },
        });

        const baseUrl = process.env.BASE_URL || 'https://hosttechbackend.vercel.app';
        const receiptDownloadUrl = `${baseUrl}/api/receipts/${receipt._id}/pdf`;
        let pdfBuffer: Buffer | undefined;
        try {
          pdfBuffer = generateReceiptPDF({ receipt, property, resident });
        } catch (pdfErr) {
          console.error('[Razorpay PDF Generation Error]:', pdfErr);
        }

        if (resident.email) {
          const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
          sendTenantPaymentConfirmationEmail({
            toEmail: resident.email,
            tenantName: resident.fullName,
            pgName: property?.name || 'HostTech PG',
            roomNumber,
            rentMonth: `${rentRecord.rentMonth} (${planType} plan: ${periodCovered})`,
            amountPaid: claimedTx.amount,
            paymentMethod: 'Razorpay',
            transactionId: paymentId,
            receiptNumber,
            remainingBalance: rentRecord.outstandingAmount,
            receiptDownloadUrl,
            pdfBuffer,
          }).catch((err) => console.error('[Razorpay Tenant Email Error]:', err));
        }

        const adminContact = await getAdminContactForProperty(rentRecord.propertyId, claimedTx.organizationId);
        if (adminContact) {
          const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
          sendAdminPaymentNotificationEmail({
            toEmail: adminContact.email,
            adminName: adminContact.name,
            tenantName: resident.fullName,
            tenantPhone: resident.phone,
            pgName: property?.name || 'HostTech PG',
            roomNumber,
            rentMonth: `${rentRecord.rentMonth} (${planType})`,
            amountPaid: claimedTx.amount,
            paymentMethod: 'Razorpay',
            transactionId: paymentId,
            receiptNumber,
            remainingBalance: rentRecord.outstandingAmount,
            isApprovalAction: true,
          }).catch((err) => console.error('[Razorpay Admin Email Error]:', err));
        }
      }
    }
  } else if (claimedTx.securityDepositId) {
    const deposit = await SecurityDeposit.findById(claimedTx.securityDepositId);
    if (deposit) {
      deposit.depositReceived = Number(deposit.depositReceived || 0) + Number(claimedTx.amount);
      deposit.depositOutstanding = Math.max(0, Number(deposit.depositRequired || 0) - deposit.depositReceived);
      await deposit.save();

      if (resident) {
        resident.securityDepositPaid = Number(resident.securityDepositPaid || 0) + Number(claimedTx.amount);
        await resident.save();

        await createInAppNotification({
          recipientId: resident.userId,
          title: 'Security Deposit Paid Online',
          message: `Your Razorpay security deposit payment of ₹${claimedTx.amount.toLocaleString('en-IN')} has been confirmed.`,
          type: 'Payment',
          referenceId: claimedTx._id.toString(),
        });
      }
    }
  } else if (claimedTx.pendingRegistrationId) {
    const { completePgSubscriptionFromPending } = await import('@/services/subscriptionPaymentService');
    await completePgSubscriptionFromPending({
      pendingRegistrationId: claimedTx.pendingRegistrationId,
      orderId: claimedTx.razorpayOrderId,
      paymentId,
      paymentMethod,
      transactionId: String(claimedTx._id),
    });
  } else if (claimedTx.paymentPurpose === 'SUBSCRIPTION' && claimedTx.organizationId) {
    const { completeSubscriptionRenewalByTx } = await import('@/services/subscriptionRenewalService');
    await completeSubscriptionRenewalByTx({
      txId: String(claimedTx._id),
      paymentId,
      signatureVerified: claimedTx.signatureVerified,
      paymentMethod,
      gatewaySnapshot,
      webhookEventId,
      webhookEventType,
    });
  }

  return { transaction: claimedTx, alreadySettled: false, receipt };
}

export async function verifyAndSettleRazorpayPayment({
  user,
  orderId,
  paymentId,
  signature,
}: {
  user: TokenPayload;
  orderId: string;
  paymentId: string;
  signature: string;
}) {
  await connectDB();

  if (!orderId || !paymentId || !signature) {
    throw new PaymentHttpError('razorpay_order_id, razorpay_payment_id, and razorpay_signature are required.', 400);
  }

  const tx = await PaymentTransaction.findOne({ razorpayOrderId: orderId });
  if (!tx) {
    throw new PaymentHttpError('Payment order not found.', 404);
  }

  // Ownership check
  if (user.role === 'resident') {
    if (!user.residentId || String(tx.residentId) !== String(user.residentId)) {
      throw new PaymentHttpError('Unauthorized: This payment order belongs to another resident.', 403);
    }
  } else if (user.role === 'admin') {
    if (user.organizationId && tx.organizationId && String(tx.organizationId) !== String(user.organizationId)) {
      throw new PaymentHttpError('Forbidden: This payment order belongs to another PG owner.', 403);
    }
  } else {
    throw new PaymentHttpError('Forbidden: Insufficient permissions.', 403);
  }

  // Check if order was already completed with a DIFFERENT payment ID
  if (tx.status === 'SUCCESS' && tx.razorpayPaymentId && tx.razorpayPaymentId !== paymentId) {
    throw new PaymentHttpError('Duplicate payment rejected: this order is already settled with another payment.', 409);
  }

  // Verify HMAC SHA256 signature on backend
  const isValidSig = verifyRazorpayPaymentSignature({ orderId, paymentId, signature });
  if (!isValidSig) {
    if (tx.status !== 'SUCCESS' && tx.status !== 'REFUNDED') {
      tx.failureCode = 'INVALID_SIGNATURE';
      tx.failureReason = 'Payment signature verification failed.';
      await tx.save();
    }
    throw new PaymentHttpError('Invalid Razorpay payment signature.', 400);
  }

  // Best-effort fetch from Razorpay API for payment method and extra validation
  let paymentMethod = tx.paymentMethod;
  let gatewaySnapshot = tx.gatewaySnapshot;
  try {
    const razorpay = getRazorpayClient();
    const fetchedPayment: any = await razorpay.payments.fetch(paymentId);
    if (fetchedPayment) {
      if (fetchedPayment.order_id && fetchedPayment.order_id !== orderId) {
        throw new PaymentHttpError('Payment does not belong to the expected Razorpay order.', 400);
      }
      if (Number(fetchedPayment.amount) !== Number(tx.amountInPaise)) {
        throw new PaymentHttpError('Payment amount mismatch detected with gateway.', 400);
      }
      if (fetchedPayment.status === 'failed') {
        throw new PaymentHttpError('Gateway reports this payment failed.', 400);
      }
      paymentMethod = fetchedPayment.method || paymentMethod;
      gatewaySnapshot = sanitizeRazorpayPaymentSnapshot(fetchedPayment);
    }
  } catch (fetchErr: any) {
    if (fetchErr instanceof PaymentHttpError) throw fetchErr;
    const keyId = getRazorpayKeyId();
    // In live mode, require gateway payment fetch if non-transient error; in test mode allow cryptographic HMAC verification
    if (!keyId.startsWith('rzp_test_')) {
      console.error('[Razorpay Live Payment Fetch Error]:', extractSafeRazorpayError(fetchErr));
      throw new PaymentHttpError('Unable to verify payment status with payment gateway.', 502);
    }
  }

  const settled = await settleRazorpayPaymentSuccess({
    txId: tx._id,
    paymentId,
    signature,
    signatureVerified: true,
    paymentMethod,
    gatewaySnapshot,
  });

  return {
    verified: true,
    alreadyProcessed: settled.alreadySettled,
    status: settled.transaction.status,
    transaction: {
      id: settled.transaction._id.toString(),
      razorpayOrderId: settled.transaction.razorpayOrderId,
      razorpayPaymentId: settled.transaction.razorpayPaymentId,
      amount: settled.transaction.amount,
      currency: settled.transaction.currency,
      status: settled.transaction.status,
      paymentMethod: settled.transaction.paymentMethod,
      paidAt: settled.transaction.paidAt,
    },
    receipt: settled.receipt
      ? {
          id: settled.receipt._id.toString(),
          receiptNumber: settled.receipt.receiptNumber,
          amount: settled.receipt.amount,
          remainingBalance: settled.receipt.remainingBalance,
        }
      : null,
  };
}

export async function recordCheckoutCancellationOrFailure({
  user,
  orderId,
  reason,
  code,
  paymentId,
}: {
  user: TokenPayload;
  orderId: string;
  reason?: string;
  code?: string;
  paymentId?: string;
}) {
  await connectDB();
  const tx = await PaymentTransaction.findOne({ razorpayOrderId: orderId });
  if (!tx) {
    throw new PaymentHttpError('Payment order not found.', 404);
  }
  if (user.role === 'resident' && String(tx.residentId) !== String(user.residentId)) {
    throw new PaymentHttpError('Unauthorized order access.', 403);
  }

  // Never overwrite settled/authorized orders
  if (['SUCCESS', 'AUTHORIZED', 'REFUNDED'].includes(tx.status)) {
    return { updated: false, status: tx.status };
  }

  tx.status = 'FAILED';
  tx.failedAt = new Date();
  tx.failureCode = code || 'CHECKOUT_CANCELLED';
  tx.failureReason = reason || 'Payment cancelled or failed in checkout.';
  if (paymentId && !tx.razorpayPaymentId) {
    tx.razorpayPaymentId = paymentId;
  }
  await tx.save();

  return { updated: true, status: tx.status };
}

/**
 * Handles verified Razorpay webhook events idempotently using WebhookEventLog + atomic transitions.
 */
export async function processRazorpayWebhookEvent({
  eventId,
  payload,
}: {
  eventId: string;
  payload: any;
}) {
  await connectDB();

  const eventType: string = payload?.event || 'unknown';
  const paymentEntity = payload?.payload?.payment?.entity;
  const orderEntity = payload?.payload?.order?.entity;
  const refundEntity = payload?.payload?.refund?.entity;

  const resolvedOrderId: string | undefined =
    paymentEntity?.order_id || orderEntity?.id || undefined;
  const resolvedPaymentId: string | undefined =
    paymentEntity?.id || refundEntity?.payment_id || undefined;

  // Idempotency lock at collection level using unique index on eventId
  let eventLog: any;
  try {
    eventLog = await WebhookEventLog.create({
      eventId,
      eventType,
      razorpayOrderId: resolvedOrderId,
      razorpayPaymentId: resolvedPaymentId,
      status: 'PROCESSING',
      attempts: 1,
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      const existingLog = await WebhookEventLog.findOne({ eventId });
      if (existingLog && existingLog.status === 'PROCESSED') {
        return { duplicate: true, eventId, eventType, message: 'Webhook event already processed.' };
      }
      if (existingLog && existingLog.status === 'PROCESSING') {
        return { duplicate: true, eventId, eventType, message: 'Webhook event is currently being processed.' };
      }
      if (existingLog && existingLog.status === 'IGNORED') {
        return { duplicate: true, eventId, eventType, message: 'Webhook event already acknowledged.' };
      }
      // If previous attempt FAILED, allow retry safely
      if (existingLog) {
        existingLog.status = 'PROCESSING';
        existingLog.attempts = (existingLog.attempts || 1) + 1;
        await existingLog.save();
        eventLog = existingLog;
      }
    } else {
      throw err;
    }
  }

  try {
    // Find transaction by orderId first, then by paymentId
    let tx: IPaymentTransaction | null = null;
    if (resolvedOrderId) {
      tx = await PaymentTransaction.findOne({ razorpayOrderId: resolvedOrderId });
    }
    if (!tx && resolvedPaymentId) {
      tx = await PaymentTransaction.findOne({ razorpayPaymentId: resolvedPaymentId });
    }

    if (!tx) {
      eventLog.status = 'IGNORED';
      eventLog.processedAt = new Date();
      await eventLog.save();
      return { duplicate: false, ignored: true, eventId, eventType, reason: 'Transaction not found in database.' };
    }

    // Secondary transaction-level idempotency check
    if (tx.processedWebhookEventIds?.includes(eventId)) {
      eventLog.status = 'PROCESSED';
      eventLog.processedAt = new Date();
      await eventLog.save();
      return { duplicate: true, eventId, eventType, message: 'Event already recorded on transaction.' };
    }

    const markEventTracked = async (extraSet: Record<string, any> = {}, filter?: Record<string, any>) => {
      const query = filter ? { _id: tx!._id, ...filter } : { _id: tx!._id };
      await PaymentTransaction.findOneAndUpdate(query, {
        $set: {
          webhookProcessed: true,
          lastWebhookEvent: eventType,
          lastWebhookAt: new Date(),
          ...extraSet,
        },
        $addToSet: { processedWebhookEventIds: eventId },
      });
    };

    switch (eventType) {
      case 'payment.authorized': {
        // Transition CREATED/PENDING -> AUTHORIZED only (never downgrade SUCCESS/REFUNDED)
        const updated = await PaymentTransaction.findOneAndUpdate(
          { _id: tx._id, status: { $in: ['CREATED', 'PENDING', 'FAILED'] } },
          {
            $set: {
              status: 'AUTHORIZED',
              razorpayPaymentId: resolvedPaymentId,
              paymentMethod: paymentEntity?.method || tx.paymentMethod,
              gatewaySnapshot: sanitizeRazorpayPaymentSnapshot(paymentEntity),
              webhookProcessed: true,
              lastWebhookEvent: eventType,
              lastWebhookAt: new Date(),
            },
            $addToSet: { processedWebhookEventIds: eventId },
          },
          { new: true }
        );
        if (!updated) await markEventTracked();
        break;
      }

      case 'payment.captured':
      case 'order.paid': {
        const paidAmountPaise = Number(paymentEntity?.amount || orderEntity?.amount_paid || orderEntity?.amount || 0);
        if (paidAmountPaise > 0 && paidAmountPaise !== Number(tx.amountInPaise)) {
          throw new Error(`Captured amount mismatch: expected ${tx.amountInPaise}, got ${paidAmountPaise}`);
        }
        await settleRazorpayPaymentSuccess({
          txId: String(tx._id),
          paymentId: resolvedPaymentId || tx.razorpayPaymentId || `rzp_ord_paid_${tx.razorpayOrderId}`,
          signatureVerified: tx.signatureVerified,
          paymentMethod: paymentEntity?.method || tx.paymentMethod,
          gatewaySnapshot: sanitizeRazorpayPaymentSnapshot(paymentEntity || orderEntity),
          webhookEventId: eventId,
          webhookEventType: eventType,
        });
        break;
      }

      case 'payment.failed': {
        // Prevent invalid transition: never mark SUCCESS or REFUNDED as FAILED
        const updated = await PaymentTransaction.findOneAndUpdate(
          { _id: tx._id, status: { $in: ['CREATED', 'PENDING', 'AUTHORIZED'] } },
          {
            $set: {
              status: 'FAILED',
              razorpayPaymentId: resolvedPaymentId || tx.razorpayPaymentId,
              paymentMethod: paymentEntity?.method || tx.paymentMethod,
              failedAt: new Date(),
              failureCode: paymentEntity?.error_code || 'PAYMENT_FAILED',
              failureReason:
                paymentEntity?.error_description || paymentEntity?.error_reason || 'Payment failed at gateway.',
              gatewaySnapshot: sanitizeRazorpayPaymentSnapshot(paymentEntity),
              webhookProcessed: true,
              lastWebhookEvent: eventType,
              lastWebhookAt: new Date(),
            },
            $addToSet: { processedWebhookEventIds: eventId },
          },
          { new: true }
        );
        if (!updated) await markEventTracked();
        break;
      }

      case 'refund.processed': {
        // Only transition SUCCESS -> REFUNDED
        const refundRupees = refundEntity?.amount ? Math.round(Number(refundEntity.amount) / 100) : tx.amount;
        const updated = await PaymentTransaction.findOneAndUpdate(
          { _id: tx._id, status: 'SUCCESS' },
          {
            $set: {
              status: 'REFUNDED',
              refundId: refundEntity?.id,
              refundAmount: refundRupees,
              refundedAt: new Date(),
              webhookProcessed: true,
              lastWebhookEvent: eventType,
              lastWebhookAt: new Date(),
            },
            $addToSet: { processedWebhookEventIds: eventId },
          },
          { new: true }
        );
        if (updated) {
          // Reflect refund note / revert RentRecord if full refund
          if (updated.rentRecordId) {
            const rentRecord = await RentRecord.findById(updated.rentRecordId);
            if (rentRecord) {
              rentRecord.amountPaid = Math.max(0, Number(rentRecord.amountPaid || 0) - refundRupees);
              rentRecord.outstandingAmount = Math.max(0, Number(rentRecord.totalPayable || 0) - rentRecord.amountPaid);
              rentRecord.status = rentRecord.amountPaid > 0 ? 'Partially Paid' : 'Unpaid';
              await rentRecord.save();
            }
          }
          const resident = await ResidentProfile.findById(updated.residentId);
          if (resident) {
            await createInAppNotification({
              recipientId: resident.userId,
              title: 'Payment Refunded',
              message: `Your payment of ₹${refundRupees.toLocaleString('en-IN')} (Order ${updated.razorpayOrderId}) has been refunded.`,
              type: 'Payment',
              referenceId: updated._id.toString(),
            });
          }
        } else {
          await markEventTracked();
        }
        break;
      }

      case 'refund.failed': {
        await markEventTracked({
          failureCode: 'REFUND_FAILED',
          failureReason: refundEntity?.status === 'failed' ? 'Refund processing failed at gateway.' : undefined,
        });
        break;
      }

      default: {
        await markEventTracked();
        break;
      }
    }

    eventLog.status = 'PROCESSED';
    eventLog.processedAt = new Date();
    await eventLog.save();

    return { duplicate: false, ignored: false, eventId, eventType, orderId: tx.razorpayOrderId };
  } catch (err: any) {
    eventLog.status = 'FAILED';
    eventLog.lastError = err?.message || 'Unknown error';
    await eventLog.save().catch(() => {});
    throw err;
  }
}
