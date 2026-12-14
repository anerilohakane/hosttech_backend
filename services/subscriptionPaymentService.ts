import crypto from 'crypto';
import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { hashPassword, signToken } from '@/lib/auth';
import { normalizeAndValidateOnboardingBanking } from '@/lib/bank';
import { normalizeLocationFields } from '@/lib/location';
import { sendWelcomeEmail } from '@/lib/emailService';
import {
  extractSafeRazorpayError,
  getRazorpayClient,
  getRazorpayKeyId,
  sanitizeRazorpayPaymentSnapshot,
  verifyRazorpayPaymentSignature,
} from '@/lib/razorpay';
import { resolveSubscriptionPlan } from '@/lib/subscriptionPlans';
import { User } from '@/models/User';
import { Organization } from '@/models/Organization';
import { PGProperty } from '@/models/PGProperty';
import { Room } from '@/models/Room';
import { AppSettings } from '@/models/AppSettings';
import { PendingPgRegistration, IPendingPgRegistration } from '@/models/PendingPgRegistration';
import { PaymentTransaction } from '@/models/PaymentTransaction';
import { PaymentHttpError } from '@/services/razorpayPaymentService';

export interface PgOnboardingInput {
  ownerName: string;
  email: string;
  phone: string;
  password?: string;
  pgName: string;
  pgType?: 'Coliving' | 'Gents' | 'Ladies';
  address?: string;
  city?: string;
  state?: string;
  pincode?: string;
  latitude?: number;
  longitude?: number;
  mapUrl?: string;
  floorsCount?: number;
  roomsPerFloor?: number;
  baseRent?: number;
  rent2Sharing?: number;
  rent3Sharing?: number;
  rent4Sharing?: number;
  chargeElectricity?: boolean;
  electricityRate?: number;
  facilities?: string[];
  bankDetails?: {
    accountName?: string;
    bankName?: string;
    accountNumber?: string;
    ifscCode?: string;
  };
  accountName?: string;
  bankName?: string;
  accountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  planId: string;
  billingCycle: 'monthly' | 'yearly';
}

export async function createPgSubscriptionOrder(input: PgOnboardingInput) {
  await connectDB();

  const cleanEmail = input.email?.toLowerCase().trim();
  const cleanPhone = input.phone?.trim();
  const cleanPgName = input.pgName?.trim();
  const cleanOwnerName = input.ownerName?.trim();

  if (!cleanOwnerName || !cleanEmail || !cleanPhone || !cleanPgName) {
    throw new PaymentHttpError(
      'Missing required fields: Owner Name, Email, Phone, and PG Name are required.',
      400
    );
  }

  // Prevent charging an email/phone that is already registered
  const existingUser = await User.findOne({ $or: [{ email: cleanEmail }, { phone: cleanPhone }] });
  if (existingUser) {
    throw new PaymentHttpError('An account with this email or phone number already exists.', 409);
  }

  const bankingCheck = normalizeAndValidateOnboardingBanking(input, { requireBankDetails: false });
  if (!bankingCheck.ok || !bankingCheck.data) {
    throw new PaymentHttpError(bankingCheck.error || 'Invalid bank details.', 400);
  }
  const { bankDetails: cleanBankDetails, upiId: cleanUpiId } = bankingCheck.data;

  const plan = await resolveSubscriptionPlan(input.planId || 'starter');
  if (!plan) {
    throw new PaymentHttpError('Selected subscription plan does not exist or is inactive.', 400);
  }

  const billingCycle: 'monthly' | 'yearly' = input.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  // Authoritative server-side price lookup — never trust amount from frontend
  const payableRupees = billingCycle === 'yearly' ? Number(plan.priceYearly) : Number(plan.priceMonthly);
  if (!payableRupees || payableRupees <= 0) {
    throw new PaymentHttpError('Invalid subscription plan amount configured on server.', 500);
  }

  const amountInPaise = Math.round(payableRupees * 100);
  const rawPassword =
    input.password && input.password.trim()
      ? input.password.trim()
      : `Host@${crypto.randomBytes(3).toString('hex').toUpperCase()}#${Math.floor(100 + Math.random() * 900)}`;
  const passwordHash = await hashPassword(rawPassword);

  const receiptRef = `SUB_${plan.planId.toUpperCase()}_${Date.now().toString(36).toUpperCase()}`;
  const razorpay = getRazorpayClient();

  let rzpOrder: any;
  try {
    rzpOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: receiptRef,
      notes: {
        flow: 'PG_ONBOARDING_SUBSCRIPTION',
        planId: plan.planId,
        billingCycle,
        email: cleanEmail,
        pgName: cleanPgName,
      },
    });
  } catch (rzpErr: any) {
    const safeMsg = extractSafeRazorpayError(rzpErr);
    console.error('[Razorpay Subscription Order Error]:', safeMsg);
    throw new PaymentHttpError(safeMsg, rzpErr?.statusCode === 429 ? 429 : 502);
  }

  const cleanLoc = normalizeLocationFields(input);

  const pendingReg = await PendingPgRegistration.create({
    razorpayOrderId: rzpOrder.id,
    status: 'CREATED',
    ownerName: cleanOwnerName,
    email: cleanEmail,
    phone: cleanPhone,
    passwordHash,
    plainPasswordForEmail: rawPassword,
    pgName: cleanPgName,
    pgType: input.pgType || 'Coliving',
    address: input.address || 'Main Road',
    city: input.city || 'Bengaluru',
    state: input.state || 'Karnataka',
    pincode: input.pincode || '560001',
    ...cleanLoc,
    floorsCount: Number(input.floorsCount) || 2,
    roomsPerFloor: Number(input.roomsPerFloor) || 7,
    rent2Sharing: Number(input.rent2Sharing) || Number(input.baseRent) || 8000,
    rent3Sharing: Number(input.rent3Sharing) || 6500,
    rent4Sharing: Number(input.rent4Sharing) || 5000,
    chargeElectricity: Boolean(input.chargeElectricity),
    electricityRate: Number(input.electricityRate) || 10,
    facilities:
      Array.isArray(input.facilities) && input.facilities.length > 0
        ? input.facilities
        : ['High Speed Wi-Fi', 'Daily Housekeeping', 'Power Backup'],
    bankDetails: cleanBankDetails,
    upiId: cleanUpiId,
    planId: plan.planId,
    billingCycle,
    amount: payableRupees,
    amountInPaise,
  });

  await PaymentTransaction.create({
    pendingRegistrationId: pendingReg._id,
    razorpayOrderId: rzpOrder.id,
    receiptNumberRef: receiptRef,
    amount: payableRupees,
    amountInPaise,
    currency: rzpOrder.currency || 'INR',
    paymentPurpose: 'SUBSCRIPTION',
    planType: billingCycle === 'yearly' ? 'yearly' : 'monthly',
    planDurationMonths: billingCycle === 'yearly' ? 12 : 1,
    description: `HostTech ${plan.name} (${billingCycle.toUpperCase()}) - ${cleanPgName}`,
    status: 'CREATED',
    settlementMetadata: {
      mode: 'DIRECT_PLATFORM',
    },
    gatewaySnapshot: {
      orderStatus: rzpOrder.status,
      orderCreatedAt: rzpOrder.created_at,
    },
  });

  return {
    orderId: rzpOrder.id,
    pendingRegistrationId: pendingReg._id.toString(),
    amount: amountInPaise,
    amountInRupees: payableRupees,
    currency: rzpOrder.currency || 'INR',
    keyId: getRazorpayKeyId(),
    receipt: receiptRef,
    planName: plan.name,
    planId: plan.planId,
    billingCycle,
    description: `${plan.name} (${billingCycle === 'yearly' ? 'Annual' : 'Monthly'} Subscription)`,
    prefill: {
      name: cleanOwnerName,
      email: cleanEmail,
      contact: cleanPhone,
    },
  };
}

/**
 * Atomically provisions PG Organization, Owner Admin, Property, Rooms & AppSettings
 * once Razorpay subscription payment succeeds (safe across verify + webhook races).
 */
export async function completePgSubscriptionFromPending({
  pendingRegistrationId,
  orderId,
  paymentId,
  paymentMethod,
  transactionId,
}: {
  pendingRegistrationId?: mongoose.Types.ObjectId | string;
  orderId?: string;
  paymentId: string;
  paymentMethod?: string;
  transactionId?: string;
}) {
  await connectDB();

  const filter: any = pendingRegistrationId
    ? { _id: pendingRegistrationId }
    : { razorpayOrderId: orderId };

  const claimed = (await PendingPgRegistration.findOneAndUpdate(
    {
      ...filter,
      status: { $in: ['CREATED', 'FAILED'] },
    },
    {
      $set: {
        status: 'COMPLETED',
        razorpayPaymentId: paymentId,
        completedAt: new Date(),
      },
    },
    { new: true }
  )) as IPendingPgRegistration | null;

  if (!claimed) {
    const existing = await PendingPgRegistration.findOne(filter);
    if (!existing) {
      throw new PaymentHttpError('Subscription registration order not found.', 404);
    }
    if (existing.status === 'COMPLETED' && existing.createdUserId) {
      const org = existing.createdOrganizationId
        ? await Organization.findById(existing.createdOrganizationId)
        : null;
      const user = await User.findById(existing.createdUserId);
      const tokenPayload = user
        ? {
            userId: user._id.toString(),
            email: user.email,
            role: 'admin' as const,
            name: user.name,
            organizationId: org?._id.toString(),
            organizationStatus: org?.status,
            propertyId: user.propertyId?.toString(),
          }
        : null;
      const token = tokenPayload ? signToken(tokenPayload) : undefined;
      return {
        alreadyCompleted: true,
        token,
        user: tokenPayload,
        organization: org
          ? {
              id: org._id,
              name: org.name,
              code: org.code,
              status: org.status,
              subscriptionEndDate: org.subscriptionEndDate,
            }
          : null,
      };
    }
    throw new PaymentHttpError('Unable to finalize registration order.', 409);
  }

  // Ensure user doesn't already exist (defensive check)
  const existingUser = await User.findOne({
    $or: [{ email: claimed.email }, { phone: claimed.phone }],
  });
  if (existingUser) {
    throw new PaymentHttpError('An account with this email or phone number already exists.', 409);
  }

  const plan = await resolveSubscriptionPlan(claimed.planId);
  const now = new Date();
  const subEndDate = new Date(now);
  if (claimed.billingCycle === 'yearly') {
    subEndDate.setFullYear(subEndDate.getFullYear() + 1);
  } else {
    subEndDate.setMonth(subEndDate.getMonth() + 1);
  }

  const baseSlug =
    claimed.pgName
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'pg';
  let code = baseSlug;
  let counter = 1;
  while (await Organization.findOne({ code })) {
    code = `${baseSlug}-${counter}`;
    counter++;
  }

  const normalizedPayMethod: 'upi' | 'card' = paymentMethod === 'card' ? 'card' : 'upi';
  const onboardingUpiId = (claimed.upiId || '').trim().toLowerCase();
  const onboardingBank = claimed.bankDetails || {
    accountName: '',
    bankName: '',
    accountNumber: '',
    ifscCode: '',
  };

  const cleanClaimedLoc = normalizeLocationFields({
    latitude: claimed.latitude,
    longitude: claimed.longitude,
    mapUrl: claimed.mapUrl,
  });

  const org = new Organization({
    name: claimed.pgName,
    code,
    ownerId: new mongoose.Types.ObjectId(),
    contactPerson: claimed.ownerName,
    email: claimed.email,
    phone: claimed.phone,
    address: claimed.address,
    city: claimed.city,
    state: claimed.state,
    pincode: claimed.pincode,
    ...cleanClaimedLoc,
    pgType: claimed.pgType || 'Coliving',
    status: 'active',
    planId: claimed.planId,
    billingCycle: claimed.billingCycle,
    paymentDetails: {
      method: normalizedPayMethod,
      ...(onboardingUpiId ? { upiId: onboardingUpiId } : {}),
    },
    ...(onboardingUpiId
      ? {
          upiDetails: {
            upiId: onboardingUpiId,
            accountHolderName: onboardingBank.accountName || claimed.ownerName,
            verificationStatus: 'FORMAT_VALIDATED',
            updatedAt: now,
          },
        }
      : {}),
    subscriptionStartDate: now,
    subscriptionEndDate: subEndDate,
    settings: {
      maxProperties: plan?.maxProperties || 1,
      maxRooms: plan?.maxRooms || 15,
      allowOnlinePayments: true,
      smsNotifications: false,
    },
  });

  const user = new User({
    name: claimed.ownerName,
    email: claimed.email,
    phone: claimed.phone,
    password: claimed.passwordHash,
    role: 'admin',
    organizationId: org._id,
    isActive: true,
  });
  await user.save();

  org.ownerId = user._id;
  await org.save();

  const property = new PGProperty({
    organizationId: org._id,
    name: claimed.pgName,
    pgType: claimed.pgType || 'Coliving',
    address: claimed.address || 'Main Road',
    city: claimed.city || 'Bengaluru',
    state: claimed.state || 'Karnataka',
    pincode: claimed.pincode || '560001',
    ...cleanClaimedLoc,
    contactPerson: claimed.ownerName,
    contactNumber: claimed.phone,
    facilities:
      claimed.facilities && claimed.facilities.length > 0
        ? claimed.facilities
        : ['High Speed Wi-Fi'],
    rules: ['No smoking', 'Quiet hours after 10 PM'],
    chargeElectricitySeparately: Boolean(claimed.chargeElectricity),
    electricityRatePerUnit: Number(claimed.electricityRate) || 10,
    sharingRates: {
      double: Number(claimed.rent2Sharing) || 8000,
      triple: Number(claimed.rent3Sharing) || 6500,
      four: Number(claimed.rent4Sharing) || 5000,
    },
    isActive: true,
  });
  await property.save();

  user.propertyId = property._id;
  await user.save();

  const parsedFloors = Math.min(Number(claimed.floorsCount) || 2, 5);
  const parsedRoomsPerFloor = Math.min(Number(claimed.roomsPerFloor) || 7, 10);
  const r2Price = Number(claimed.rent2Sharing) || 8000;
  const r3Price = Number(claimed.rent3Sharing) || 6500;
  const r4Price = Number(claimed.rent4Sharing) || 5000;

  const createdRooms: any[] = [];
  for (let f = 1; f <= parsedFloors; f++) {
    for (let r = 1; r <= parsedRoomsPerFloor; r++) {
      const roomNumber = `${f}0${r}`;
      let sharingType: '2-Sharing' | '3-Sharing' | '4-Sharing' = '2-Sharing';
      let capacity = 2;
      let defaultRent = r2Price;

      if (r % 3 === 1) {
        sharingType = '2-Sharing';
        capacity = 2;
        defaultRent = r2Price;
      } else if (r % 3 === 2) {
        sharingType = '3-Sharing';
        capacity = 3;
        defaultRent = r3Price;
      } else {
        sharingType = '4-Sharing';
        capacity = 4;
        defaultRent = r4Price;
      }

      createdRooms.push({
        organizationId: org._id,
        propertyId: property._id,
        roomNumber,
        floor: f,
        roomType: r <= 3 ? 'AC' : 'Non-AC',
        rentalType: 'Sharing',
        sharingType,
        maxCapacity: capacity,
        currentOccupants: 0,
        defaultRent,
        hasElectricityMeter: Boolean(claimed.chargeElectricity),
        electricityRatePerUnit: Number(claimed.electricityRate) || 10,
        status: 'Available',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  }
  if (createdRooms.length > 0) {
    await Room.insertMany(createdRooms);
  }

  await AppSettings.create({
    organizationId: org._id,
    rentDueDay: 5,
    gracePeriodDays: 3,
    reminderSchedule: [-5, -1, 0, 3, 7],
    requirePaymentProof: true,
    allowPartialPayment: true,
    allowAdvancePayment: false,
    autoVerifyDocuments: false,
    upiId: onboardingUpiId || '',
    bankDetails: {
      accountName: onboardingBank.accountName || '',
      accountNumber: onboardingBank.accountNumber || '',
      ifscCode: onboardingBank.ifscCode || '',
      bankName: onboardingBank.bankName || '',
    },
    chargeElectricitySeparately: Boolean(claimed.chargeElectricity),
    electricityRatePerUnit: Number(claimed.electricityRate) || 10,
    complaintCategories: ['Water', 'Electricity', 'Wi-Fi', 'Cleaning', 'Food', 'Maintenance', 'Other'],
    timezone: 'Asia/Kolkata',
    receiptPrefix: code.substring(0, 4).toUpperCase(),
  });

  // Store org/user links on PendingPgRegistration and wipe plaintext temp password
  const emailPassword = claimed.plainPasswordForEmail || '(Your chosen password)';
  await PendingPgRegistration.findByIdAndUpdate(claimed._id, {
    $set: {
      createdOrganizationId: org._id,
      createdUserId: user._id,
    },
    $unset: { plainPasswordForEmail: 1 },
  });

  // Backfill created Organization/User/Property links on PaymentTransaction
  if (transactionId || claimed.razorpayOrderId) {
    await PaymentTransaction.findOneAndUpdate(
      transactionId ? { _id: transactionId } : { razorpayOrderId: claimed.razorpayOrderId },
      {
        $set: {
          userId: user._id,
          organizationId: org._id,
          pgOwnerId: user._id,
          propertyId: property._id,
        },
      }
    );
  }

  const tokenPayload = {
    userId: user._id.toString(),
    email: user.email,
    role: 'admin' as const,
    name: user.name,
    organizationId: org._id.toString(),
    organizationStatus: org.status,
    propertyId: property._id.toString(),
  };
  const token = signToken(tokenPayload);

  let emailSent = false;
  try {
    await sendWelcomeEmail({
      toEmail: claimed.email,
      ownerName: claimed.ownerName,
      pgName: claimed.pgName,
      username: claimed.email,
      systemPassword: emailPassword,
      planName: plan?.name || claimed.planId,
    });
    emailSent = true;
  } catch (emailErr: any) {
    console.error('[Subscription Onboarding Welcome Email Error]:', emailErr?.message || emailErr);
  }

  return {
    alreadyCompleted: false,
    emailSent,
    token,
    user: tokenPayload,
    organization: {
      id: org._id,
      name: org.name,
      code: org.code,
      status: org.status,
      planId: org.planId,
      billingCycle: org.billingCycle,
      subscriptionEndDate: org.subscriptionEndDate,
    },
  };
}

export async function verifyAndCompletePgSubscription({
  orderId,
  paymentId,
  signature,
}: {
  orderId: string;
  paymentId: string;
  signature: string;
}) {
  await connectDB();

  if (!orderId || !paymentId || !signature) {
    throw new PaymentHttpError(
      'razorpay_order_id, razorpay_payment_id, and razorpay_signature are required.',
      400
    );
  }

  const tx = await PaymentTransaction.findOne({ razorpayOrderId: orderId });
  if (!tx || tx.paymentPurpose !== 'SUBSCRIPTION') {
    throw new PaymentHttpError('Subscription payment order not found.', 404);
  }

  if (tx.status === 'SUCCESS' && tx.razorpayPaymentId && tx.razorpayPaymentId !== paymentId) {
    throw new PaymentHttpError('Order is already settled with a different payment ID.', 409);
  }

  const isValidSig = verifyRazorpayPaymentSignature({ orderId, paymentId, signature });
  if (!isValidSig) {
    if (tx.status !== 'SUCCESS' && tx.status !== 'REFUNDED') {
      tx.failureCode = 'INVALID_SIGNATURE';
      tx.failureReason = 'Subscription payment signature verification failed.';
      await tx.save();
    }
    throw new PaymentHttpError('Invalid Razorpay payment signature.', 400);
  }

  let paymentMethod = tx.paymentMethod;
  let gatewaySnapshot = tx.gatewaySnapshot;
  try {
    const razorpay = getRazorpayClient();
    const fetchedPayment: any = await razorpay.payments.fetch(paymentId);
    if (fetchedPayment) {
      if (fetchedPayment.order_id && fetchedPayment.order_id !== orderId) {
        throw new PaymentHttpError('Payment does not match expected Razorpay order.', 400);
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
    if (!keyId.startsWith('rzp_test_')) {
      throw new PaymentHttpError('Unable to verify payment status with payment gateway.', 502);
    }
  }

  await PaymentTransaction.findOneAndUpdate(
    { _id: tx._id, status: { $in: ['CREATED', 'PENDING', 'AUTHORIZED', 'FAILED'] } },
    {
      $set: {
        status: 'SUCCESS',
        razorpayPaymentId: paymentId,
        razorpaySignature: signature,
        signatureVerified: true,
        signatureVerifiedAt: new Date(),
        ...(paymentMethod ? { paymentMethod } : {}),
        ...(gatewaySnapshot ? { gatewaySnapshot } : {}),
        paidAt: new Date(),
      },
    }
  );

  const provisioned = await completePgSubscriptionFromPending({
    pendingRegistrationId: tx.pendingRegistrationId,
    orderId,
    paymentId,
    paymentMethod,
    transactionId: String(tx._id),
  });

  return {
    verified: true,
    status: 'SUCCESS',
    ...provisioned,
  };
}

export async function cancelPgSubscriptionOrder({
  orderId,
  paymentId,
  code,
  reason,
}: {
  orderId: string;
  paymentId?: string;
  code?: string;
  reason?: string;
}) {
  await connectDB();

  const tx = await PaymentTransaction.findOne({ razorpayOrderId: orderId });
  if (tx && !['SUCCESS', 'AUTHORIZED', 'REFUNDED'].includes(tx.status)) {
    tx.status = 'FAILED';
    tx.failedAt = new Date();
    tx.failureCode = code || 'CHECKOUT_CANCELLED';
    tx.failureReason = reason || 'Subscription payment cancelled or failed in Checkout.';
    if (paymentId && !tx.razorpayPaymentId) tx.razorpayPaymentId = paymentId;
    await tx.save();
  }

  await PendingPgRegistration.findOneAndUpdate(
    { razorpayOrderId: orderId, status: 'CREATED' },
    { $set: { status: 'FAILED', ...(paymentId ? { razorpayPaymentId: paymentId } : {}) } }
  );

  return { updated: true };
}
