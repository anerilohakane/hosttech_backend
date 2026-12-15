import { connectDB } from '@/lib/db';
import { PaymentSubmission } from '@/models/PaymentSubmission';
import { RentRecord } from '@/models/RentRecord';
import { PaymentReceipt } from '@/models/PaymentReceipt';
import { ResidentProfile } from '@/models/ResidentProfile';
import { PGProperty } from '@/models/PGProperty';
import { Room } from '@/models/Room';
import { User } from '@/models/User';
import { AppSettings } from '@/models/AppSettings';
import { createInAppNotification, notifyPropertyOwnersAndStaff } from '@/lib/notifications';
import { logAudit } from '@/lib/audit';
import { generateReceiptPDF } from '@/lib/pdf';
import {
  sendTenantPaymentConfirmationEmail,
  sendAdminPaymentNotificationEmail,
} from '@/lib/emailService';
import { calculatePeriod, computeResidentPlanCharges } from '@/lib/paymentPlans';
import {
  addMonthsCalendar,
  evaluateCycleRentStatus,
  getCycleForBillingMonth,
  makeCalendarDate,
  parseISTCalendarDate,
} from '@/lib/rentCycle';

// Helper to find the Admin's email for a given property or organization
async function getAdminEmailForProperty(propertyId?: any, organizationId?: any): Promise<{ email: string; name: string } | null> {
  try {
    let admin = null;
    if (propertyId) {
      admin = await User.findOne({ propertyId, role: 'admin', isActive: true });
    }
    if (!admin && organizationId) {
      admin = await User.findOne({ organizationId, role: 'admin', isActive: true });
    }
    if (!admin) {
      admin = await User.findOne({ role: 'admin', isActive: true });
    }
    if (admin && admin.email) {
      return { email: admin.email, name: admin.name || 'Property Admin' };
    }
  } catch (err) {
    console.error('[Admin Email Lookup Error]:', err);
  }
  return null;
}

// Calculate the paidUntilDate (cycle coverage end date) after approving a plan
function computePaidUntilDate(
  cycleStartDate: Date | string | undefined,
  joiningDate: Date | string | undefined,
  startRentMonth: string,
  durationMonths: number
): Date {
  const start = cycleStartDate
    ? parseISTCalendarDate(cycleStartDate)
    : parseISTCalendarDate(getCycleForBillingMonth(joiningDate || new Date(), startRentMonth).cycleStartDate);

  // Covers durationMonths cycles starting from cycleStart -> paid until end of final cycle
  const endCal = addMonthsCalendar(start, durationMonths);
  return makeCalendarDate(endCal);
}

export async function submitPayment({
  residentId,
  rentRecordId,
  amount,
  paymentMethod,
  transactionId,
  screenshotPath,
  remarks,
  planType,
  callerRole,
}: {
  residentId: string;
  rentRecordId: string;
  amount: number;
  paymentMethod: 'UPI' | 'Bank Transfer' | 'Cash';
  transactionId?: string;
  screenshotPath?: string;
  remarks?: string;
  planType?: 'monthly' | 'quarterly' | 'yearly';
  callerRole?: string;
}) {
  await connectDB();
  const rentRecord = await RentRecord.findById(rentRecordId);
  if (!rentRecord) throw new Error('Rent record not found');

  const resident = await ResidentProfile.findById(residentId).populate('roomId');
  if (!resident) throw new Error('Resident not found');

  if (!resident.roomId) {
    throw new Error('Resident does not have an assigned room. Cannot make payment.');
  }

  // 1. DYNAMIC SERVER-SIDE CALCULATION & VALIDATION
  // Important: Fetch actual monthly rent from tenant's assigned room. Never trust frontend amount.
  const room: any = resident.roomId;
  const actualMonthlyRent = resident.monthlyRent || room.defaultRent || 0;
  if (actualMonthlyRent <= 0) {
    throw new Error('Assigned room rent is invalid. Please contact management.');
  }

  const ownerAssignedPlan: 'monthly' | 'quarterly' | 'yearly' =
    (rentRecord.planType as any) || (resident.paymentPlan as any) || 'monthly';

  if (callerRole === 'resident' && planType && planType !== ownerAssignedPlan) {
    throw new Error('Billing plan is assigned by your PG owner and cannot be changed by the tenant.');
  }

  const effectivePlanType: 'monthly' | 'quarterly' | 'yearly' =
    callerRole === 'resident' ? ownerAssignedPlan : planType || ownerAssignedPlan;

  const durationMonths = effectivePlanType === 'yearly' ? 12 : effectivePlanType === 'quarterly' ? 6 : 1;
  const period = calculatePeriod(rentRecord.rentMonth, durationMonths);
  const periodCovered = `${period.start} to ${period.end}`;

  const settings = await AppSettings.findOne(
    resident.organizationId ? { organizationId: resident.organizationId } : {}
  );
  const discountsAllowed = settings?.planDiscounts?.enablePlanDiscounts === true;
  const discountPct = discountsAllowed
    ? (effectivePlanType === 'yearly'
        ? settings?.planDiscounts?.yearlyDiscountPercent || 0
        : effectivePlanType === 'quarterly'
        ? settings?.planDiscounts?.quarterlyDiscountPercent || 0
        : settings?.planDiscounts?.monthlyDiscountPercent || 0)
    : 0;

  const basePlanSubtotal = actualMonthlyRent * durationMonths;
  const discountAmount = Math.round((basePlanSubtotal * discountPct) / 100);
  const lightBillAmount = rentRecord.electricityAmount || 0;
  const expectedTotalPayable = basePlanSubtotal - discountAmount + lightBillAmount;

  // Strict check on amount
  if (amount <= 0) {
    throw new Error('Payment amount must be greater than zero.');
  }

  // UPI requires transaction reference and proof
  if (paymentMethod === 'UPI') {
    const cleanTxn = (transactionId || '').trim();
    if (!cleanTxn || cleanTxn.length < 6) {
      throw new Error('A valid Transaction UTR / Reference ID (minimum 6 characters) is mandatory for UPI.');
    }

    // Check for duplicate transaction ID
    const duplicateTxn = await PaymentSubmission.findOne({
      transactionId: cleanTxn,
      status: { $in: ['Pending', 'Approved'] },
    });
    if (duplicateTxn) {
      throw new Error(`This transaction UTR (${cleanTxn}) has already been submitted and is currently ${duplicateTxn.status}.`);
    }
  }

  // Only allow admin caller to override an unpaid rent record's billing plan
  if (callerRole !== 'resident' && effectivePlanType !== (rentRecord.planType || 'monthly')) {
    rentRecord.planType = effectivePlanType;
    rentRecord.planDurationMonths = durationMonths;
    rentRecord.periodCoveredStart = period.start;
    rentRecord.periodCoveredEnd = period.end;
    rentRecord.planDiscountAmount = discountAmount;
    rentRecord.rentAmount = basePlanSubtotal;
    rentRecord.totalPayable = expectedTotalPayable;
    rentRecord.outstandingAmount = Math.max(0, expectedTotalPayable - rentRecord.amountPaid);
  }

  const submission = await PaymentSubmission.create({
    residentId,
    rentRecordId,
    rentMonth: rentRecord.rentMonth,
    planType: effectivePlanType,
    planDurationMonths: durationMonths,
    periodCovered,
    amount,
    paymentMethod,
    paymentDate: new Date(),
    transactionId: (transactionId || '').trim(),
    screenshotPath: screenshotPath || '',
    remarks: remarks || '',
    status: 'Pending',
  });

  // Update rent record status to Verification Pending
  rentRecord.status = 'Verification Pending';
  await rentRecord.save();

  // Send immediate payment alert email to Admin
  const property = await PGProperty.findById(rentRecord.propertyId);
  const adminContact = await getAdminEmailForProperty(rentRecord.propertyId, resident?.organizationId);

  if (adminContact) {
    const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
    sendAdminPaymentNotificationEmail({
      toEmail: adminContact.email,
      adminName: adminContact.name,
      tenantName: resident.fullName,
      tenantPhone: resident.phone,
      pgName: property?.name || 'HostTech PG',
      roomNumber,
      rentMonth: `${rentRecord.rentMonth} (${effectivePlanType.toUpperCase()} - ${periodCovered})`,
      amountPaid: amount,
      paymentMethod,
      transactionId: transactionId || '',
      remainingBalance: Math.max(0, rentRecord.outstandingAmount - amount),
      isApprovalAction: false,
    }).catch(err => {
      console.error('[SubmitPayment Admin Email Alert Error]:', err);
    });
  }

  await notifyPropertyOwnersAndStaff({
    propertyId: rentRecord.propertyId,
    organizationId: resident.organizationId,
    title: 'New Rent Payment Proof Submitted',
    message: `${resident.fullName} submitted ₹${amount.toLocaleString('en-IN')} (${paymentMethod}) for ${rentRecord.rentMonth}. Review & verify in Payments.`,
    type: 'Payment',
    referenceId: String(submission._id),
    staffPermission: 'payments',
  });

  return submission;
}

export async function approvePayment({
  submissionId,
  adminId,
  adminName,
}: {
  submissionId: string;
  adminId: string;
  adminName: string;
}) {
  await connectDB();
  const submission = await PaymentSubmission.findById(submissionId);
  if (!submission) throw new Error('Payment submission not found');
  if (submission.status === 'Approved') {
    throw new Error('This payment submission is already approved.');
  }

  const rentRecord = await RentRecord.findById(submission.rentRecordId);
  if (!rentRecord) throw new Error('Linked rent record not found');

  // Mark submission approved
  submission.status = 'Approved';
  submission.verifiedBy = adminId as any;
  submission.verifiedAt = new Date();
  await submission.save();

  // Update RentRecord Ledger
  rentRecord.amountPaid += submission.amount;
  rentRecord.outstandingAmount = Math.max(0, rentRecord.totalPayable - rentRecord.amountPaid);
  if (rentRecord.outstandingAmount === 0) {
    rentRecord.status = 'Paid';
  } else {
    rentRecord.status = 'Partially Paid';
  }
  await rentRecord.save();

  // Generate Unique Receipt Number
  const settings = await AppSettings.findOne();
  const prefix = settings?.receiptPrefix || 'REC';
  const receiptNumber = `${prefix}-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const receipt = await PaymentReceipt.create({
    receiptNumber,
    propertyId: rentRecord.propertyId,
    residentId: submission.residentId,
    rentRecordId: rentRecord._id,
    paymentSubmissionId: submission._id,
    rentMonth: rentRecord.rentMonth,
    planType: submission.planType || 'monthly',
    planDurationMonths: submission.planDurationMonths || 1,
    periodCovered: submission.periodCovered || rentRecord.rentMonth,
    amount: submission.amount,
    paymentMethod: submission.paymentMethod,
    paymentDate: submission.paymentDate,
    transactionReference: submission.transactionId,
    remainingBalance: rentRecord.outstandingAmount,
    receivedBy: adminId,
  });

  // Update ResidentProfile Payment Plan, Last Payment, and Paid Until Date
  const resident = await ResidentProfile.findById(submission.residentId).populate('roomId').populate('bedId');
  if (resident) {
    resident.paymentPlan = submission.planType || 'monthly';
    resident.lastPaymentDate = submission.paymentDate || new Date();
    resident.lastPaymentAmount = submission.amount;

    // If fully paid or substantial payment on plan, advance paidUntilDate
    if (rentRecord.status === 'Paid') {
      const duration = submission.planDurationMonths || 1;
      const paidUntil = computePaidUntilDate(
        rentRecord.cycleStartDate,
        resident.joiningDate,
        rentRecord.rentMonth,
        duration
      );
      resident.paidUntilDate = paidUntil;
    }
    await resident.save();

    await createInAppNotification({
      recipientId: resident.userId,
      title: 'Payment Approved & Receipt Issued',
      message: `Your ${submission.planType || 'monthly'} payment of ₹${submission.amount.toLocaleString('en-IN')} for ${rentRecord.rentMonth} (${submission.periodCovered || rentRecord.rentMonth}) has been approved. Receipt ${receiptNumber} generated. Outstanding balance: ₹${rentRecord.outstandingAmount}.`,
      type: 'Payment',
      referenceId: receipt._id.toString(),
    });
  }

  // Audit Log
  await logAudit({
    action: 'Payment Approved',
    module: 'Payments',
    recordId: submissionId,
    adminId,
    adminName,
    newValues: {
      amount: submission.amount,
      planType: submission.planType,
      receiptNumber,
      rentRecordStatus: rentRecord.status,
    },
  });

  // Generate PDF Receipt Buffer & send emails to BOTH Tenant and Admin
  const property = await PGProperty.findById(rentRecord.propertyId);
  const baseUrl = process.env.BASE_URL || 'https://hosttechbackend.vercel.app';
  const receiptDownloadUrl = `${baseUrl}/api/receipts/${receipt._id}/pdf`;

  let pdfBuffer: Buffer | undefined;
  try {
    pdfBuffer = generateReceiptPDF({ receipt, property, resident });
  } catch (pdfErr) {
    console.error('[Receipt PDF Generation Error]:', pdfErr);
  }

  // 1. Send receipt confirmation email to Tenant with PDF download link & attachment
  if (resident && resident.email) {
    const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
    sendTenantPaymentConfirmationEmail({
      toEmail: resident.email,
      tenantName: resident.fullName,
      pgName: property?.name || 'HostTech PG',
      roomNumber,
      rentMonth: `${rentRecord.rentMonth} (${submission.planType || 'monthly'} plan: ${submission.periodCovered || rentRecord.rentMonth})`,
      amountPaid: submission.amount,
      paymentMethod: submission.paymentMethod,
      transactionId: submission.transactionId,
      receiptNumber,
      remainingBalance: rentRecord.outstandingAmount,
      receiptDownloadUrl,
      pdfBuffer,
    }).catch(err => {
      console.error('[ApprovePayment Tenant Email Error]:', err);
    });
  }

  // 2. Send confirmation notice to PG Admin
  const adminContact = await getAdminEmailForProperty(rentRecord.propertyId, resident?.organizationId);
  if (adminContact && resident) {
    const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
    sendAdminPaymentNotificationEmail({
      toEmail: adminContact.email,
      adminName: adminContact.name,
      tenantName: resident.fullName,
      tenantPhone: resident.phone,
      pgName: property?.name || 'HostTech PG',
      roomNumber,
      rentMonth: `${rentRecord.rentMonth} (${submission.planType || 'monthly'})`,
      amountPaid: submission.amount,
      paymentMethod: submission.paymentMethod,
      transactionId: submission.transactionId,
      receiptNumber,
      remainingBalance: rentRecord.outstandingAmount,
      isApprovalAction: true,
    }).catch(err => {
      console.error('[ApprovePayment Admin Email Error]:', err);
    });
  }

  return { submission, receipt, rentRecord };
}

export async function rejectPayment({
  submissionId,
  rejectionReason,
  adminId,
  adminName,
}: {
  submissionId: string;
  rejectionReason: string;
  adminId: string;
  adminName: string;
}) {
  await connectDB();
  const submission = await PaymentSubmission.findById(submissionId);
  if (!submission) throw new Error('Payment submission not found');
  if (submission.status === 'Approved') {
    throw new Error('Approved payment cannot be rejected.');
  }

  submission.status = 'Rejected';
  submission.rejectionReason = rejectionReason;
  submission.verifiedBy = adminId as any;
  submission.verifiedAt = new Date();
  await submission.save();

  const rentRecord = await RentRecord.findById(submission.rentRecordId);
  if (rentRecord) {
    rentRecord.status = evaluateCycleRentStatus({
      asOfDate: new Date(),
      reminderStartDate: rentRecord.reminderStartDate,
      dueDate: rentRecord.dueDate,
      amountPaid: rentRecord.amountPaid || 0,
      totalPayable: rentRecord.totalPayable || 0,
      currentStatus: 'Unpaid',
    });
    await rentRecord.save();
  }

  const resident = await ResidentProfile.findById(submission.residentId);
  if (resident) {
    await createInAppNotification({
      recipientId: resident.userId,
      title: 'Payment Proof Rejected',
      message: `Your payment submission of ₹${submission.amount} for ${submission.rentMonth} was rejected. Reason: ${rejectionReason}. Please re-submit valid payment proof.`,
      type: 'Payment',
      referenceId: submission._id.toString(),
    });
  }

  await logAudit({
    action: 'Payment Rejected',
    module: 'Payments',
    recordId: submissionId,
    adminId,
    adminName,
    newValues: { rejectionReason },
  });

  return submission;
}

export async function recordCashPayment({
  residentId,
  rentRecordId,
  rentMonth,
  paymentDate,
  amount,
  remarks,
  adminId,
  adminName,
  planType = 'monthly',
}: {
  residentId: string;
  rentRecordId?: string;
  rentMonth?: string;
  paymentDate?: string;
  amount: number;
  remarks?: string;
  adminId: string;
  adminName: string;
  planType?: 'monthly' | 'quarterly' | 'yearly';
}) {
  await connectDB();
  const resident = await ResidentProfile.findById(residentId).populate('roomId').populate('bedId');
  if (!resident) throw new Error('Resident not found');

  let rentRecord = rentRecordId ? await RentRecord.findById(rentRecordId) : null;
  if (!rentRecord && rentMonth) {
    if (!/^\d{4}-\d{2}$/.test(rentMonth)) {
      throw new Error('Invalid rentMonth format. Expected YYYY-MM');
    }
    rentRecord = await RentRecord.findOne({ residentId, rentMonth });
    if (!rentRecord) {
      const cycle = getCycleForBillingMonth(resident.joiningDate || new Date(), rentMonth);
      const room: any = resident.roomId;
      const monthlyRent = Number(resident.monthlyRent || room?.defaultRent || 0);
      const settings = await AppSettings.findOne(
        resident.organizationId ? { organizationId: resident.organizationId } : {}
      );
      const planCharges = computeResidentPlanCharges({
        monthlyRent,
        planType,
        appSettings: settings,
        startMonth: rentMonth,
      });
      const totalPayable = planCharges.netRentPayable;
      const now = new Date();
      const initialStatus = evaluateCycleRentStatus({
        asOfDate: now,
        reminderStartDate: cycle.reminderStartDate,
        dueDate: cycle.dueDate,
        amountPaid: 0,
        totalPayable,
        currentStatus: 'Unpaid',
      });

      rentRecord = await RentRecord.create({
        residentId: resident._id,
        propertyId: resident.propertyId,
        roomId: resident.roomId?._id || resident.roomId,
        bedId: resident.bedId?._id || resident.bedId,
        rentMonth,
        planType: planCharges.planType,
        planDurationMonths: planCharges.durationMonths,
        periodCoveredStart: planCharges.periodStart,
        periodCoveredEnd: planCharges.periodEnd,
        planDiscountAmount: planCharges.discountAmount,
        cycleStartDate: cycle.cycleStartDate,
        cycleEndDate: cycle.cycleEndDate,
        reminderStartDate: cycle.reminderStartDate,
        rentAmount: planCharges.subtotal,
        dueDate: cycle.dueDate,
        previousOutstanding: 0,
        totalPayable,
        amountPaid: 0,
        outstandingAmount: totalPayable,
        status: initialStatus,
      });
    }
  }
  if (!rentRecord) throw new Error('Rent record not found');
  const resolvedRentRecordId = String(rentRecord._id);

  const durationMonths = planType === 'yearly' ? 12 : planType === 'quarterly' ? 6 : 1;
  const period = calculatePeriod(rentRecord.rentMonth, durationMonths);
  const periodCovered = `${period.start} to ${period.end}`;

  // If changing plan on cash recording
  if (planType !== 'monthly') {
    const room: any = resident.roomId;
    const actualMonthlyRent = resident.monthlyRent || room?.defaultRent || 0;
    const basePlanSubtotal = actualMonthlyRent * durationMonths;
    const settings = await AppSettings.findOne();
    const discountsAllowed = settings?.planDiscounts?.enablePlanDiscounts === true;
    const discountPct = discountsAllowed
      ? (planType === 'yearly'
          ? settings?.planDiscounts?.yearlyDiscountPercent || 0
          : settings?.planDiscounts?.quarterlyDiscountPercent || 0)
      : 0;
    const discountAmount = Math.round((basePlanSubtotal * discountPct) / 100);
    const lightBill = rentRecord.electricityAmount || 0;
    const expectedTotal = basePlanSubtotal - discountAmount + lightBill;

    rentRecord.planType = planType;
    rentRecord.planDurationMonths = durationMonths;
    rentRecord.periodCoveredStart = period.start;
    rentRecord.periodCoveredEnd = period.end;
    rentRecord.planDiscountAmount = discountAmount;
    rentRecord.rentAmount = basePlanSubtotal;
    rentRecord.totalPayable = expectedTotal;
  }

  const resolvedPaymentDate = (() => {
    if (paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
      const parsed = new Date(`${paymentDate}T12:00:00.000Z`);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    if (paymentDate) {
      const parsed = new Date(paymentDate);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return new Date();
  })();

  // Create submission auto-approved for cash
  const submission = await PaymentSubmission.create({
    residentId,
    rentRecordId: resolvedRentRecordId,
    rentMonth: rentRecord.rentMonth,
    planType,
    planDurationMonths: durationMonths,
    periodCovered,
    amount,
    paymentMethod: 'Cash',
    paymentDate: resolvedPaymentDate,
    transactionId: 'CASH-' + Date.now().toString().slice(-6),
    remarks: remarks || 'Cash collected by admin',
    status: 'Approved',
    verifiedBy: adminId,
    verifiedAt: new Date(),
  });

  // Update RentRecord
  rentRecord.amountPaid += amount;
  rentRecord.outstandingAmount = Math.max(0, rentRecord.totalPayable - rentRecord.amountPaid);
  if (rentRecord.outstandingAmount === 0) {
    rentRecord.status = 'Paid';
  } else {
    rentRecord.status = 'Partially Paid';
  }
  await rentRecord.save();

  // Generate Receipt
  const settings = await AppSettings.findOne();
  const prefix = settings?.receiptPrefix || 'REC';
  const receiptNumber = `${prefix}-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const receipt = await PaymentReceipt.create({
    receiptNumber,
    propertyId: rentRecord.propertyId,
    residentId,
    rentRecordId: rentRecord._id,
    paymentSubmissionId: submission._id,
    rentMonth: rentRecord.rentMonth,
    planType,
    planDurationMonths: durationMonths,
    periodCovered,
    amount,
    paymentMethod: 'Cash',
    paymentDate: resolvedPaymentDate,
    transactionReference: submission.transactionId,
    remainingBalance: rentRecord.outstandingAmount,
    receivedBy: adminId,
    notes: remarks || '',
  });

  // Update ResidentProfile
  resident.paymentPlan = planType;
  resident.lastPaymentDate = resolvedPaymentDate;
  resident.lastPaymentAmount = amount;
  if (rentRecord.status === 'Paid') {
    const paidUntil = computePaidUntilDate(
      rentRecord.cycleStartDate,
      resident.joiningDate,
      rentRecord.rentMonth,
      durationMonths
    );
    resident.paidUntilDate = paidUntil;
  }
  await resident.save();

  await createInAppNotification({
    recipientId: resident.userId,
    title: 'Cash Payment Recorded',
    message: `Cash payment of ₹${amount.toLocaleString('en-IN')} for ${rentRecord.rentMonth} (${periodCovered}) has been received. Receipt ${receiptNumber} generated.`,
    type: 'Payment',
    referenceId: receipt._id.toString(),
  });

  await logAudit({
    action: 'Cash Payment Recorded',
    module: 'Payments',
    recordId: receipt._id.toString(),
    adminId,
    adminName,
    newValues: { amount, planType, receiptNumber },
  });

  // Generate Receipt PDF & send confirmation to resident and admin
  const property = await PGProperty.findById(rentRecord.propertyId);
  const baseUrl = process.env.BASE_URL || 'https://hosttechbackend.vercel.app';
  const receiptDownloadUrl = `${baseUrl}/api/receipts/${receipt._id}/pdf`;

  let pdfBuffer: Buffer | undefined;
  try {
    pdfBuffer = generateReceiptPDF({ receipt, property, resident });
  } catch (pdfErr) {
    console.error('[Receipt PDF Generation Error]:', pdfErr);
  }

  if (resident && resident.email) {
    const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
    sendTenantPaymentConfirmationEmail({
      toEmail: resident.email,
      tenantName: resident.fullName,
      pgName: property?.name || 'HostTech PG',
      roomNumber,
      rentMonth: `${rentRecord.rentMonth} (${planType} plan: ${periodCovered})`,
      amountPaid: amount,
      paymentMethod: 'Cash',
      transactionId: submission.transactionId,
      receiptNumber,
      remainingBalance: rentRecord.outstandingAmount,
      receiptDownloadUrl,
      pdfBuffer,
    }).catch(err => {
      console.error('[RecordCashPayment Tenant Email Error]:', err);
    });
  }

  const adminContact = await getAdminEmailForProperty(rentRecord.propertyId, resident?.organizationId);
  if (adminContact && resident) {
    const roomNumber = (resident.roomId as any)?.roomNumber || 'Assigned';
    sendAdminPaymentNotificationEmail({
      toEmail: adminContact.email,
      adminName: adminContact.name,
      tenantName: resident.fullName,
      tenantPhone: resident.phone,
      pgName: property?.name || 'HostTech PG',
      roomNumber,
      rentMonth: `${rentRecord.rentMonth} (${planType})`,
      amountPaid: amount,
      paymentMethod: 'Cash',
      transactionId: submission.transactionId,
      receiptNumber,
      remainingBalance: rentRecord.outstandingAmount,
      isApprovalAction: true,
    }).catch(err => {
      console.error('[RecordCashPayment Admin Email Error]:', err);
    });
  }

  return { submission, receipt, rentRecord };
}
