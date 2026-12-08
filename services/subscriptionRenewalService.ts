import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import { resolveOwnerScope } from '@/lib/ownerScope';
import { parseISTCalendarDate } from '@/lib/rentCycle';
import { createInAppNotification } from '@/lib/notifications';
import { logAudit } from '@/lib/audit';
import {
  sendSubscriptionExpiryEmail,
  sendSubscriptionRenewalConfirmationEmail,
} from '@/lib/emailService';
import {
  extractSafeRazorpayError,
  getRazorpayClient,
  getRazorpayKeyId,
  sanitizeRazorpayPaymentSnapshot,
  verifyRazorpayPaymentSignature,
} from '@/lib/razorpay';
import { DEFAULT_SUBSCRIPTION_PLANS, resolveSubscriptionPlan } from '@/lib/subscriptionPlans';
import { Organization, IOrganization } from '@/models/Organization';
import { User } from '@/models/User';
import { PaymentTransaction } from '@/models/PaymentTransaction';
import { PaymentHttpError } from '@/services/razorpayPaymentService';

function getISTDayKey(d: Date = new Date()): string {
  const cal = parseISTCalendarDate(d);
  return `${cal.year}-${String(cal.month + 1).padStart(2, '0')}-${String(cal.day).padStart(2, '0')}`;
}

export function computeDaysRemaining(endDate?: Date | string | null, asOf: Date = new Date()): number | null {
  if (!endDate) return null;
  const endCal = parseISTCalendarDate(endDate);
  const nowCal = parseISTCalendarDate(asOf);
  const endUtc = Date.UTC(endCal.year, endCal.month, endCal.day);
  const nowUtc = Date.UTC(nowCal.year, nowCal.month, nowCal.day);
  return Math.round((endUtc - nowUtc) / (1000 * 60 * 60 * 24));
}

export async function buildSubscriptionSummary(org: IOrganization | any) {
  if (!org) return null;
  const planId = (org.planId || 'starter').toLowerCase();
  const plan =
    (await resolveSubscriptionPlan(planId)) ||
    DEFAULT_SUBSCRIPTION_PLANS.find((p) => p.planId === 'starter')!;

  const billingCycle: 'monthly' | 'yearly' = org.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const effectiveEndDate: Date | null =
    org.status === 'trial' && org.trialEndsAt
      ? new Date(org.trialEndsAt)
      : org.subscriptionEndDate
      ? new Date(org.subscriptionEndDate)
      : org.trialEndsAt
      ? new Date(org.trialEndsAt)
      : null;

  const daysRemaining = computeDaysRemaining(effectiveEndDate);
  const isExpired =
    org.status === 'expired' || (daysRemaining !== null && daysRemaining < 0);
  const isExpiringSoon =
    !isExpired && daysRemaining !== null && daysRemaining < 7;

  const renewalPrice =
    billingCycle === 'yearly' ? Number(plan.priceYearly) : Number(plan.priceMonthly);

  const recentPayments = await PaymentTransaction.find({
    organizationId: org._id,
    paymentPurpose: 'SUBSCRIPTION',
  })
    .select('razorpayOrderId razorpayPaymentId amount currency status paymentMethod planType description paidAt createdAt')
    .sort({ createdAt: -1 })
    .limit(10);

  return {
    organizationId: String(org._id),
    organizationName: org.name,
    organizationCode: org.code,
    status: isExpired ? 'expired' : org.status,
    planId: plan.planId,
    planName: plan.name,
    billingCycle,
    priceMonthly: Number(plan.priceMonthly),
    priceYearly: Number(plan.priceYearly),
    renewalPrice,
    maxProperties: Number(org.settings?.maxProperties ?? plan.maxProperties ?? 1),
    maxRooms: Number(org.settings?.maxRooms ?? plan.maxRooms ?? 15),
    features: plan.features || [],
    subscriptionStartDate: org.subscriptionStartDate || org.createdAt,
    subscriptionEndDate: effectiveEndDate,
    trialEndsAt: org.trialEndsAt || null,
    daysRemaining,
    isExpiringSoon,
    isExpired,
    shouldNotifyExpiry: daysRemaining !== null && daysRemaining < 7,
    recentPayments,
  };
}

/**
 * Notifies PG owner in-app + by email once per IST day when subscription has < 7 days left (or expired).
 */
export async function ensureOwnerSubscriptionExpiryNotification(
  org: IOrganization,
  options: { forceSend?: boolean } = {}
): Promise<{ notified: boolean; daysRemaining: number | null }> {
  if (!org || ['suspended', 'pending'].includes(org.status)) {
    return { notified: false, daysRemaining: null };
  }

  const effectiveEndDate: Date | null =
    org.status === 'trial' && org.trialEndsAt
      ? new Date(org.trialEndsAt)
      : org.subscriptionEndDate
      ? new Date(org.subscriptionEndDate)
      : org.trialEndsAt
      ? new Date(org.trialEndsAt)
      : null;

  const daysRemaining = computeDaysRemaining(effectiveEndDate);
  if (daysRemaining === null || daysRemaining >= 7) {
    return { notified: false, daysRemaining };
  }

  // If expired past end date, mark organization status as expired cleanly
  if (daysRemaining < 0 && org.status !== 'expired') {
    org.status = 'expired';
  }

  const todayKey = getISTDayKey(new Date());
  if (!options.forceSend && org.lastExpiryReminderDate === todayKey) {
    if (org.isModified()) await org.save();
    return { notified: false, daysRemaining };
  }

  const plan = await resolveSubscriptionPlan(org.planId || 'starter');
  const planName = plan?.name || 'HostTech Plan';
  const billingCycle = org.billingCycle === 'yearly' ? 'Yearly' : 'Monthly';
  const formattedEnd = effectiveEndDate
    ? effectiveEndDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
    : 'soon';

  const title =
    daysRemaining < 0
      ? `Subscription Expired: ${planName}`
      : daysRemaining === 0
      ? `Subscription Expires Today: ${planName}`
      : `Subscription Expiring in ${daysRemaining} Day${daysRemaining === 1 ? '' : 's'}`;

  const message =
    daysRemaining < 0
      ? `Your ${planName} (${billingCycle}) for ${org.name} expired on ${formattedEnd}. Renew now via Admin Profile to continue uninterrupted service.`
      : `Your ${planName} (${billingCycle}) for ${org.name} ends on ${formattedEnd} (${daysRemaining === 0 ? 'today' : `${daysRemaining} day(s) left`}). Renew now from Admin Profile to continue your plan.`;

  await createInAppNotification({
    recipientId: org.ownerId,
    title,
    message,
    type: 'System',
    referenceId: String(org._id),
  });

  const ownerUser = await User.findById(org.ownerId).select('email name');
  const recipientEmail = ownerUser?.email || org.email;
  const recipientName = ownerUser?.name || org.contactPerson || 'PG Owner';

  if (recipientEmail && effectiveEndDate) {
    sendSubscriptionExpiryEmail({
      toEmail: recipientEmail,
      ownerName: recipientName,
      pgName: org.name,
      planName,
      billingCycle,
      daysRemaining,
      expiryDate: effectiveEndDate,
    }).catch((err) => console.error('[Subscription Expiry Email Error]:', err));
  }

  org.lastExpiryReminderDate = todayKey;
  org.lastExpiryReminderAt = new Date();
  await org.save();

  return { notified: true, daysRemaining };
}

export async function getOwnerSubscriptionOverview(user: TokenPayload) {
  await connectDB();
  const scope = await resolveOwnerScope(user);

  let org: any = null;
  if (scope.organizationId) {
    org = await Organization.findById(scope.organizationId);
  }
  if (!org) {
    org = await Organization.findOne({ ownerId: user.userId });
  }
  if (!org) {
    return { subscription: null, availablePlans: DEFAULT_SUBSCRIPTION_PLANS };
  }

  await ensureOwnerSubscriptionExpiryNotification(org);
  const subscription = await buildSubscriptionSummary(org);

  return {
    subscription,
    availablePlans: DEFAULT_SUBSCRIPTION_PLANS,
  };
}

export async function createSubscriptionRenewalOrder({
  user,
  planIdInput,
  billingCycleInput,
}: {
  user: TokenPayload;
  planIdInput?: string;
  billingCycleInput?: 'monthly' | 'yearly';
}) {
  if (user.role !== 'admin') {
    throw new PaymentHttpError('Only PG owners can renew a PG subscription.', 403);
  }

  await connectDB();
  const scope = await resolveOwnerScope(user);
  let org: any = scope.organizationId ? await Organization.findById(scope.organizationId) : null;
  if (!org) {
    org = await Organization.findOne({ ownerId: user.userId });
  }
  if (!org) {
    throw new PaymentHttpError('Organization not found for this PG owner.', 404);
  }

  const chosenPlanId = (planIdInput || org.planId || 'starter').toLowerCase().trim();
  const billingCycle: 'monthly' | 'yearly' =
    billingCycleInput === 'yearly'
      ? 'yearly'
      : billingCycleInput === 'monthly'
      ? 'monthly'
      : org.billingCycle === 'yearly'
      ? 'yearly'
      : 'monthly';

  const plan = await resolveSubscriptionPlan(chosenPlanId);
  if (!plan) {
    throw new PaymentHttpError('Selected subscription plan not found.', 400);
  }

  const payableRupees =
    billingCycle === 'yearly' ? Number(plan.priceYearly) : Number(plan.priceMonthly);
  if (!payableRupees || payableRupees <= 0) {
    throw new PaymentHttpError('Invalid subscription plan price.', 500);
  }

  const amountInPaise = Math.round(payableRupees * 100);
  const receiptRef = `REN_${String(org._id).slice(-6)}_${Date.now().toString(36).toUpperCase()}`;

  const razorpay = getRazorpayClient();
  let rzpOrder: any;
  try {
    rzpOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: receiptRef,
      notes: {
        flow: 'PG_SUBSCRIPTION_RENEWAL',
        organizationId: String(org._id),
        pgOwnerId: String(org.ownerId),
        planId: plan.planId,
        billingCycle,
      },
    });
  } catch (rzpErr: any) {
    const safeMsg = extractSafeRazorpayError(rzpErr);
    throw new PaymentHttpError(safeMsg, rzpErr?.statusCode === 429 ? 429 : 502);
  }

  const primaryPropertyId = scope.allowedPropertyIds?.[0] || user.propertyId;

  const tx = await PaymentTransaction.create({
    userId: user.userId,
    organizationId: org._id,
    pgOwnerId: org.ownerId || user.userId,
    ...(primaryPropertyId ? { propertyId: primaryPropertyId } : {}),
    razorpayOrderId: rzpOrder.id,
    receiptNumberRef: receiptRef,
    amount: payableRupees,
    amountInPaise,
    currency: rzpOrder.currency || 'INR',
    paymentPurpose: 'SUBSCRIPTION',
    planType: billingCycle,
    planDurationMonths: billingCycle === 'yearly' ? 12 : 1,
    description: `Renewal: ${plan.name} (${billingCycle.toUpperCase()}) - ${org.name}`,
    status: 'CREATED',
    settlementMetadata: {
      mode: 'DIRECT_PLATFORM',
      pgOwnerId: org.ownerId || user.userId,
    },
    gatewaySnapshot: {
      flow: 'PG_SUBSCRIPTION_RENEWAL',
      planId: plan.planId,
      billingCycle,
      orderStatus: rzpOrder.status,
      orderCreatedAt: rzpOrder.created_at,
    },
  });

  const ownerUser = await User.findById(user.userId).select('name email phone');

  return {
    orderId: tx.razorpayOrderId,
    transactionId: tx._id.toString(),
    amount: tx.amountInPaise,
    amountInRupees: tx.amount,
    currency: tx.currency,
    keyId: getRazorpayKeyId(),
    receipt: tx.receiptNumberRef,
    planId: plan.planId,
    planName: plan.name,
    billingCycle,
    description: tx.description,
    prefill: {
      name: ownerUser?.name || org.contactPerson || '',
      email: ownerUser?.email || org.email || '',
      contact: ownerUser?.phone || org.phone || '',
    },
  };
}

/**
 * Atomically extends an Organization's subscription once renewal payment succeeds.
 * Preserves any unexpired remaining days by extending from max(now, currentEndDate).
 */
export async function completeSubscriptionRenewalByTx({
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
}) {
  await connectDB();

  const txBefore = await PaymentTransaction.findById(txId);
  if (!txBefore) {
    throw new PaymentHttpError('Subscription renewal transaction not found.', 404);
  }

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
  if (gatewaySnapshot) {
    updateSet.gatewaySnapshot = {
      ...(txBefore.gatewaySnapshot || {}),
      ...gatewaySnapshot,
    };
  }
  if (webhookEventType) {
    updateSet.webhookProcessed = true;
    updateSet.lastWebhookEvent = webhookEventType;
    updateSet.lastWebhookAt = new Date();
  }

  const atomicUpdate: any = { $set: updateSet };
  if (webhookEventId) {
    atomicUpdate.$addToSet = { processedWebhookEventIds: webhookEventId };
  }

  const claimed = await PaymentTransaction.findOneAndUpdate(
    { _id: txId, status: { $in: ['CREATED', 'PENDING', 'AUTHORIZED', 'FAILED'] } },
    atomicUpdate,
    { new: true }
  );

  if (!claimed) {
    const existing = await PaymentTransaction.findById(txId);
    const org = existing?.organizationId ? await Organization.findById(existing.organizationId) : null;
    const subscription = org ? await buildSubscriptionSummary(org) : null;
    return { alreadyProcessed: true, transaction: existing, subscription };
  }

  const org = await Organization.findById(claimed.organizationId);
  if (!org) {
    throw new PaymentHttpError('Associated organization not found.', 404);
  }

  const targetPlanId = (claimed.gatewaySnapshot?.planId || org.planId || 'starter').toLowerCase();
  const billingCycle: 'monthly' | 'yearly' =
    claimed.gatewaySnapshot?.billingCycle === 'yearly' || claimed.planType === 'yearly'
      ? 'yearly'
      : 'monthly';

  const plan = await resolveSubscriptionPlan(targetPlanId);

  const now = new Date();
  const currentEnd =
    org.status === 'trial' && org.trialEndsAt
      ? new Date(org.trialEndsAt)
      : org.subscriptionEndDate
      ? new Date(org.subscriptionEndDate)
      : org.trialEndsAt
      ? new Date(org.trialEndsAt)
      : now;

  // Stack new period onto remaining active period (if still valid) or start from today if already expired
  const anchorDate = currentEnd.getTime() > now.getTime() ? new Date(currentEnd) : new Date(now);
  const newEndDate = new Date(anchorDate);
  if (billingCycle === 'yearly') {
    newEndDate.setFullYear(newEndDate.getFullYear() + 1);
  } else {
    newEndDate.setMonth(newEndDate.getMonth() + 1);
  }

  org.status = 'active';
  org.planId = plan?.planId || targetPlanId;
  org.billingCycle = billingCycle;
  if (!org.subscriptionStartDate) org.subscriptionStartDate = now;
  org.subscriptionEndDate = newEndDate;
  org.lastExpiryReminderDate = undefined;
  org.lastExpiryReminderAt = undefined;
  org.paymentDetails = {
    ...(org.paymentDetails || {}),
    method: paymentMethod === 'card' ? 'card' : 'upi',
  };
  if (plan) {
    org.settings = {
      ...(org.settings || {}),
      maxProperties: plan.maxProperties,
      maxRooms: plan.maxRooms,
    };
  }
  await org.save();

  const formattedEnd = newEndDate.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  await createInAppNotification({
    recipientId: org.ownerId,
    title: 'Subscription Renewed Successfully',
    message: `Your ${plan?.name || targetPlanId} (${billingCycle}) payment of ₹${claimed.amount.toLocaleString('en-IN')} is confirmed. Active until ${formattedEnd}.`,
    type: 'Payment',
    referenceId: String(claimed._id),
  });

  await logAudit({
    action: 'Subscription Renewed',
    module: 'Subscription',
    recordId: String(org._id),
    adminId: String(org.ownerId),
    adminName: org.contactPerson || 'PG Owner',
    newValues: {
      planId: org.planId,
      billingCycle,
      amount: claimed.amount,
      paymentId,
      newEndDate,
    },
  });

  const ownerUser = await User.findById(org.ownerId).select('email name');
  if (ownerUser?.email || org.email) {
    sendSubscriptionRenewalConfirmationEmail({
      toEmail: ownerUser?.email || org.email,
      ownerName: ownerUser?.name || org.contactPerson || 'PG Owner',
      pgName: org.name,
      planName: plan?.name || targetPlanId,
      billingCycle,
      amountPaid: claimed.amount,
      paymentId,
      newEndDate,
    }).catch((err) => console.error('[Subscription Renewal Confirmation Email Error]:', err));
  }

  const subscription = await buildSubscriptionSummary(org);
  return { alreadyProcessed: false, transaction: claimed, subscription };
}

export async function verifyAndCompleteSubscriptionRenewal({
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
  if (user.role !== 'admin') {
    throw new PaymentHttpError('Forbidden: Only PG owners can verify subscription payments.', 403);
  }

  await connectDB();
  const scope = await resolveOwnerScope(user);
  const tx = await PaymentTransaction.findOne({ razorpayOrderId: orderId });
  if (!tx || tx.paymentPurpose !== 'SUBSCRIPTION') {
    throw new PaymentHttpError('Subscription renewal order not found.', 404);
  }

  if (scope.organizationId && tx.organizationId && String(tx.organizationId) !== String(scope.organizationId)) {
    throw new PaymentHttpError('Forbidden: This subscription order belongs to another PG owner.', 403);
  }

  if (tx.status === 'SUCCESS' && tx.razorpayPaymentId && tx.razorpayPaymentId !== paymentId) {
    throw new PaymentHttpError('Duplicate payment rejected: order already settled with another payment.', 409);
  }

  const isValidSig = verifyRazorpayPaymentSignature({ orderId, paymentId, signature });
  if (!isValidSig) {
    if (tx.status !== 'SUCCESS' && tx.status !== 'REFUNDED') {
      tx.failureCode = 'INVALID_SIGNATURE';
      tx.failureReason = 'Subscription renewal payment signature verification failed.';
      await tx.save();
    }
    throw new PaymentHttpError('Invalid Razorpay payment signature.', 400);
  }

  let paymentMethod = tx.paymentMethod;
  let gatewaySnapshot: Record<string, any> | undefined;
  try {
    const razorpay = getRazorpayClient();
    const fetched: any = await razorpay.payments.fetch(paymentId);
    if (fetched) {
      if (fetched.order_id && fetched.order_id !== orderId) {
        throw new PaymentHttpError('Payment does not belong to the expected Razorpay order.', 400);
      }
      if (Number(fetched.amount) !== Number(tx.amountInPaise)) {
        throw new PaymentHttpError('Payment amount mismatch detected with gateway.', 400);
      }
      if (fetched.status === 'failed') {
        throw new PaymentHttpError('Gateway reports this payment failed.', 400);
      }
      paymentMethod = fetched.method || paymentMethod;
      gatewaySnapshot = sanitizeRazorpayPaymentSnapshot(fetched);
    }
  } catch (fetchErr: any) {
    if (fetchErr instanceof PaymentHttpError) throw fetchErr;
    const keyId = getRazorpayKeyId();
    if (!keyId.startsWith('rzp_test_')) {
      throw new PaymentHttpError('Unable to verify payment with payment gateway.', 502);
    }
  }

  const result = await completeSubscriptionRenewalByTx({
    txId: String(tx._id),
    paymentId,
    signature,
    signatureVerified: true,
    paymentMethod,
    gatewaySnapshot,
  });

  return {
    verified: true,
    alreadyProcessed: result.alreadyProcessed,
    status: result.transaction?.status || 'SUCCESS',
    subscription: result.subscription,
  };
}

export async function cancelSubscriptionRenewalOrder({
  user,
  orderId,
  paymentId,
  code,
  reason,
}: {
  user: TokenPayload;
  orderId: string;
  paymentId?: string;
  code?: string;
  reason?: string;
}) {
  await connectDB();
  const scope = await resolveOwnerScope(user);
  const tx = await PaymentTransaction.findOne({ razorpayOrderId: orderId });
  if (!tx) return { updated: false };

  if (scope.organizationId && tx.organizationId && String(tx.organizationId) !== String(scope.organizationId)) {
    throw new PaymentHttpError('Forbidden', 403);
  }

  if (['SUCCESS', 'AUTHORIZED', 'REFUNDED'].includes(tx.status)) {
    return { updated: false, status: tx.status };
  }

  tx.status = 'FAILED';
  tx.failedAt = new Date();
  tx.failureCode = code || 'CHECKOUT_CANCELLED';
  tx.failureReason = reason || 'Subscription renewal cancelled or failed in Checkout.';
  if (paymentId && !tx.razorpayPaymentId) tx.razorpayPaymentId = paymentId;
  await tx.save();

  return { updated: true, status: tx.status };
}
