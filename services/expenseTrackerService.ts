import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import {
  assertPropertyOwnership,
  resolveScopedPropertyIds,
  ScopeHttpError,
} from '@/lib/ownerScope';
import { logAudit } from '@/lib/audit';
import { isValidUpiIdFormat, normalizeUpiId } from '@/lib/upi';
import { Expense, ExpensePaymentStatus } from '@/models/Expense';
import { ExpenseCategory } from '@/models/ExpenseCategory';
import { ExpensePayment, ExpensePaymentMethod } from '@/models/ExpensePayment';
import { PGStaffProfile, SalaryType } from '@/models/PGStaffProfile';
import { ServiceProvider, ProviderPaymentFrequency } from '@/models/ServiceProvider';
import { ExpenseSettings } from '@/models/ExpenseSettings';
import { ExpenseNotificationLog } from '@/models/ExpenseNotificationLog';
import {
  ALLOWED_PAYMENT_METHODS,
  assertExpensePermission,
  assertExpenseSalaryPermission,
  buildBankDetailsPatch,
  createPendingUpiPaymentInternal,
  DEFAULT_SERVICE_CATEGORIES,
  ensureDefaultExpenseCategoriesInternal,
  recomputeExpenseTotalsFromConfirmedPayments,
  recordConfirmedExpensePaymentInternal,
  resolveCanonicalOwnerForScope,
  roundMoney,
  slugifyCategory,
  storeExpenseAttachment,
  sumConfirmedExpensePayments,
} from './expenseShared';

export type UploadedFileInput = {
  originalFileName: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
};

// =========================================================================
// STAFF MANAGEMENT & SALARY DUES / UPI INTENT / PAYROLL
// =========================================================================

function computeSalaryPayloadFromInput(
  staff: any,
  input?: {
    salaryType?: SalaryType;
    baseAmount?: number;
    daysWorked?: number;
    ratePerUnit?: number;
    bonusAmount?: number;
    advanceDeduction?: number;
    otherDeductions?: number;
    adjustmentReason?: string;
    overrideAmount?: number;
  }
) {
  const salaryType: SalaryType = input?.salaryType || staff.salaryType || 'Monthly';
  const rateOrBase = roundMoney(
    Number(
      input?.ratePerUnit !== undefined
        ? input.ratePerUnit
        : input?.baseAmount !== undefined
        ? input.baseAmount
        : staff.monthlySalary || 0
    )
  );
  const daysWorked =
    salaryType === 'Daily'
      ? Math.max(1, Number(input?.daysWorked ?? 30))
      : input?.daysWorked !== undefined
      ? Math.max(0, Number(input.daysWorked))
      : undefined;

  const baseAmount =
    input?.overrideAmount !== undefined && Number(input.overrideAmount) > 0
      ? roundMoney(Number(input.overrideAmount))
      : salaryType === 'Daily' && daysWorked !== undefined
      ? roundMoney(rateOrBase * daysWorked)
      : rateOrBase;

  const bonusAmount = roundMoney(Math.max(0, Number(input?.bonusAmount || 0)));
  const advanceDeduction = roundMoney(Math.max(0, Number(input?.advanceDeduction || 0)));
  const otherDeductions = roundMoney(Math.max(0, Number(input?.otherDeductions || 0)));
  const netPayable = roundMoney(
    Math.max(0, baseAmount + bonusAmount - advanceDeduction - otherDeductions)
  );

  return {
    netPayable,
    salaryAdjustment: {
      salaryType,
      daysWorked,
      ratePerUnit: rateOrBase,
      baseAmount,
      bonusAmount,
      advanceDeduction,
      otherDeductions,
      adjustmentReason: (input?.adjustmentReason || '').trim(),
    },
  };
}

async function ensureStaffSalaryExpenseForMonth(
  user: TokenPayload,
  staff: any,
  salaryMonth: string,
  adjustmentInput?: {
    salaryType?: SalaryType;
    baseAmount?: number;
    daysWorked?: number;
    ratePerUnit?: number;
    bonusAmount?: number;
    advanceDeduction?: number;
    otherDeductions?: number;
    adjustmentReason?: string;
    overrideAmount?: number;
  }
) {
  const ownerId = await ensureDefaultExpenseCategoriesInternal(user, String(staff.propertyId));
  let salaryCat = await ExpenseCategory.findOne({ ownerId, slug: 'staff-salary' });
  if (!salaryCat) {
    salaryCat = await ExpenseCategory.findOne({ ownerId, name: /staff salary/i });
  }
  if (!salaryCat) {
    throw new ScopeHttpError('Staff Salary category unavailable.', 500);
  }

  let expense = await Expense.findOne({
    staffProfileId: staff._id,
    salaryMonth,
    isArchived: false,
  });

  const computed = computeSalaryPayloadFromInput(staff, adjustmentInput);

  if (!expense) {
    const netAmount = roundMoney(Math.max(1, computed.netPayable || Number(staff.monthlySalary || 1)));
    const [y, m] = salaryMonth.split('-').map(Number);
    const expenseDate = new Date(Date.UTC(y, m - 1, Math.min(28, staff.salaryDueDay || 5), 12, 0, 0));

    expense = await Expense.create({
      organizationId: staff.organizationId,
      ownerId: staff.ownerId,
      propertyId: staff.propertyId,
      categoryId: salaryCat._id,
      categoryNameSnapshot: salaryCat.name,
      expenseSection: 'staff_salary',
      title: `${staff.fullName} (${staff.roleTitle}) - Salary (${salaryMonth})`,
      description: `${computed.salaryAdjustment.salaryType} salary ledger for ${staff.fullName}`,
      amount: netAmount,
      amountPaid: 0,
      remainingAmount: netAmount,
      paymentStatus: 'Pending',
      expenseDate,
      dueDate: expenseDate,
      vendorName: `${staff.fullName} · ${staff.roleTitle}`,
      isTaxRecord: false,
      notes: staff.notes || '',
      staffProfileId: staff._id,
      salaryMonth,
      salaryAdjustment: computed.salaryAdjustment,
      requiresConfirmation: false,
      isArchived: false,
      createdBy: new mongoose.Types.ObjectId(user.userId),
      createdByName: user.name || 'Owner',
    });
  } else if (adjustmentInput && Object.keys(adjustmentInput).length > 0) {
    const confirmedPaid = await sumConfirmedExpensePayments(expense._id);
    if (computed.netPayable > 0 && computed.netPayable >= confirmedPaid) {
      expense.amount = computed.netPayable;
      expense.salaryAdjustment = computed.salaryAdjustment;
      await expense.save();
      expense = await recomputeExpenseTotalsFromConfirmedPayments(expense._id);
    } else if (computed.netPayable > 0 && computed.netPayable < confirmedPaid) {
      throw new ScopeHttpError(
        `Adjusted salary (₹${computed.netPayable.toLocaleString('en-IN')}) cannot be lower than already confirmed salary paid (₹${confirmedPaid.toLocaleString('en-IN')}).`,
        400
      );
    }
  }

  return expense;
}

export async function listStaffSalaryTracker(
  user: TokenPayload,
  filters?: {
    propertyId?: string;
    month?: string;
    role?: string;
    status?: 'active' | 'inactive' | 'all';
    includeInactive?: boolean;
    search?: string;
  }
) {
  assertExpenseSalaryPermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, filters?.propertyId || undefined);
  const salaryMonth =
    filters?.month && /^\d{4}-\d{2}$/.test(filters.month)
      ? filters.month
      : new Date().toISOString().slice(0, 7);

  const query: any = {};
  if (propertyIds !== undefined) query.propertyId = { $in: propertyIds };

  if (filters?.status === 'inactive') {
    query.isActive = false;
  } else if (filters?.status === 'all' || filters?.includeInactive) {
    // all statuses included
  } else {
    query.isActive = true;
  }

  if (filters?.role?.trim() && filters.role !== 'all') {
    query.roleTitle = new RegExp(`^${filters.role.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  }
  if (filters?.search?.trim()) {
    const q = filters.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { fullName: { $regex: q, $options: 'i' } },
      { phone: { $regex: q, $options: 'i' } },
      { roleTitle: { $regex: q, $options: 'i' } },
      { email: { $regex: q, $options: 'i' } },
    ];
  }

  const staffList = await PGStaffProfile.find(query)
    .populate('propertyId', 'name')
    .sort({ isActive: -1, roleTitle: 1, fullName: 1 })
    .lean();

  const staffIds = staffList.map((s: any) => s._id);
  const monthExpenses = staffIds.length
    ? await Expense.find({
        staffProfileId: { $in: staffIds },
        salaryMonth,
        isArchived: false,
      }).lean()
    : [];

  const expenseIds = monthExpenses.map((e: any) => e._id);
  const monthPayments = expenseIds.length
    ? await ExpensePayment.find({ expenseId: { $in: expenseIds } })
        .sort({ paymentDate: -1, createdAt: -1 })
        .lean()
    : [];

  const expByStaff = new Map(monthExpenses.map((e: any) => [String(e.staffProfileId), e]));
  const paymentsByExp = new Map<string, any[]>();
  for (const p of monthPayments as any[]) {
    const key = String(p.expenseId);
    const arr = paymentsByExp.get(key) || [];
    arr.push(p);
    paymentsByExp.set(key, arr);
  }

  let totalMonthlyPayroll = 0;
  let totalPaidThisMonth = 0;
  let totalRemainingThisMonth = 0;
  let pendingUpiConfirmations = 0;

  const items = staffList.map((staff: any) => {
    const exp: any = expByStaff.get(String(staff._id));
    const defaultExpected =
      staff.salaryType === 'Daily'
        ? roundMoney(Number(staff.monthlySalary || 0) * 30)
        : Number(staff.monthlySalary || 0);
    const expectedSalary = exp ? Number(exp.amount || 0) : defaultExpected;
    const paidAmount = exp ? Number(exp.amountPaid || 0) : 0;
    const remainingAmount = exp ? Number(exp.remainingAmount || 0) : expectedSalary;
    const paymentStatus: ExpensePaymentStatus = exp ? exp.paymentStatus : 'Pending';
    const payments = exp ? paymentsByExp.get(String(exp._id)) || [] : [];
    const pendingUpiCount = payments.filter(
      (p: any) => p.paymentMethod === 'UPI' && p.paymentStatus === 'PENDING'
    ).length;
    pendingUpiConfirmations += pendingUpiCount;

    if (staff.isActive) {
      totalMonthlyPayroll = roundMoney(totalMonthlyPayroll + expectedSalary);
      totalPaidThisMonth = roundMoney(totalPaidThisMonth + paidAmount);
      totalRemainingThisMonth = roundMoney(totalRemainingThisMonth + remainingAmount);
    }

    return {
      ...staff,
      salaryMonth,
      expectedSalary,
      paidAmount,
      remainingAmount,
      paymentStatus,
      salaryAdjustment: exp?.salaryAdjustment || null,
      dueGenerated: Boolean(exp),
      expenseId: exp ? String(exp._id) : null,
      pendingUpiCount,
      payments,
    };
  });

  return {
    salaryMonth,
    summary: {
      totalStaffCount: staffList.filter((s: any) => s.isActive).length,
      inactiveStaffCount: staffList.filter((s: any) => !s.isActive).length,
      totalMonthlyPayroll,
      totalPaidThisMonth,
      totalRemainingThisMonth,
      pendingUpiConfirmations,
    },
    staff: items,
  };
}

export async function createStaffProfile(
  user: TokenPayload,
  input: {
    propertyId: string;
    fullName: string;
    roleTitle?: string;
    phone?: string;
    email?: string;
    address?: string;
    joiningDate?: string | Date;
    salaryType?: SalaryType;
    monthlySalary: number;
    salaryDueDay?: number;
    defaultPaymentMethod?: ExpensePaymentMethod;
    upiId?: string;
    bankDetails?: {
      accountName?: string;
      bankName?: string;
      accountNumber?: string;
      ifscCode?: string;
    };
    emergencyContact?: { name?: string; phone?: string; relation?: string };
    notes?: string;
  },
  files?: { photo?: UploadedFileInput | null; document?: UploadedFileInput | null }
) {
  assertExpenseSalaryPermission(user, 'manage');
  await connectDB();

  await assertPropertyOwnership(user, input.propertyId);
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(user, input.propertyId);

  const cleanName = (input.fullName || '').trim();
  if (cleanName.length < 2) {
    throw new ScopeHttpError('Staff name must be at least 2 characters.', 400);
  }

  const salary = roundMoney(Number(input.monthlySalary));
  if (!Number.isFinite(salary) || salary <= 0) {
    throw new ScopeHttpError('Salary amount / rate must be greater than ₹0.', 400);
  }

  const cleanUpi = normalizeUpiId(input.upiId);
  if (cleanUpi && !isValidUpiIdFormat(cleanUpi)) {
    throw new ScopeHttpError('Invalid staff UPI ID format (e.g. name@upi).', 400);
  }

  const salaryType: SalaryType =
    input.salaryType && ['Monthly', 'Daily', 'Custom'].includes(input.salaryType)
      ? input.salaryType
      : 'Monthly';

  const defaultPaymentMethod: ExpensePaymentMethod =
    input.defaultPaymentMethod && ALLOWED_PAYMENT_METHODS.includes(input.defaultPaymentMethod)
      ? input.defaultPaymentMethod
      : 'Cash';

  const joiningDate = input.joiningDate ? new Date(input.joiningDate) : undefined;
  if (joiningDate && Number.isNaN(joiningDate.getTime())) {
    throw new ScopeHttpError('Invalid joining date.', 400);
  }

  const bankDetails = buildBankDetailsPatch(input.bankDetails);

  let profilePhoto;
  if (files?.photo) {
    const stored = await storeExpenseAttachment(user.userId, files.photo, 'staff_photos');
    profilePhoto = {
      url: stored.cloudinaryUrl || `/api/expenses/files?path=${encodeURIComponent(stored.filePath)}`,
      filePath: stored.filePath,
      cloudinaryPublicId: stored.cloudinaryPublicId,
    };
  }

  const documents = [];
  if (files?.document) {
    const docStored = await storeExpenseAttachment(user.userId, files.document, 'staff_docs');
    documents.push({
      title: 'Staff ID / Document',
      originalFileName: docStored.originalFileName,
      filePath: docStored.filePath,
      cloudinaryUrl: docStored.cloudinaryUrl,
      cloudinaryPublicId: docStored.cloudinaryPublicId,
      mimeType: docStored.mimeType,
      fileSize: docStored.fileSize,
      uploadedAt: new Date(),
    });
  }

  const staff = await PGStaffProfile.create({
    organizationId,
    ownerId,
    propertyId: new mongoose.Types.ObjectId(input.propertyId),
    fullName: cleanName,
    profilePhoto,
    roleTitle: (input.roleTitle || 'Housekeeper').trim(),
    phone: (input.phone || '').trim(),
    email: (input.email || '').trim().toLowerCase(),
    address: (input.address || '').trim(),
    joiningDate,
    salaryType,
    monthlySalary: salary,
    salaryDueDay: Math.max(1, Math.min(31, Number(input.salaryDueDay || 5))),
    defaultPaymentMethod,
    upiId: cleanUpi,
    bankDetails,
    emergencyContact: input.emergencyContact
      ? {
          name: (input.emergencyContact.name || '').trim(),
          phone: (input.emergencyContact.phone || '').trim(),
          relation: (input.emergencyContact.relation || '').trim(),
        }
      : undefined,
    documents,
    notes: (input.notes || '').trim(),
    isActive: true,
    createdBy: new mongoose.Types.ObjectId(user.userId),
  });

  await logAudit({
    action: 'CREATE_STAFF_SALARY_PROFILE',
    module: 'PGStaffProfile',
    recordId: String(staff._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      fullName: staff.fullName,
      roleTitle: staff.roleTitle,
      salaryType: staff.salaryType,
      monthlySalary: staff.monthlySalary,
    },
  });

  return PGStaffProfile.findById(staff._id).populate('propertyId', 'name').lean();
}

export async function updateStaffProfile(
  user: TokenPayload,
  staffId: string,
  input: {
    propertyId?: string;
    fullName?: string;
    roleTitle?: string;
    phone?: string;
    email?: string;
    address?: string;
    joiningDate?: string | Date | null;
    salaryType?: SalaryType;
    monthlySalary?: number;
    salaryDueDay?: number;
    defaultPaymentMethod?: ExpensePaymentMethod;
    upiId?: string;
    bankDetails?: {
      accountName?: string;
      bankName?: string;
      accountNumber?: string;
      ifscCode?: string;
    };
    emergencyContact?: { name?: string; phone?: string; relation?: string };
    notes?: string;
    isActive?: boolean;
    documentTitle?: string;
  },
  files?: { photo?: UploadedFileInput | null; document?: UploadedFileInput | null }
) {
  assertExpenseSalaryPermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(staffId)) {
    throw new ScopeHttpError('Invalid staff ID.', 400);
  }
  const staff = await PGStaffProfile.findById(staffId).select('+bankDetails.accountNumberEncrypted');
  if (!staff) throw new ScopeHttpError('Staff profile not found.', 404);
  await assertPropertyOwnership(user, staff.propertyId);

  if (input.propertyId && String(input.propertyId) !== String(staff.propertyId)) {
    await assertPropertyOwnership(user, input.propertyId);
    staff.propertyId = new mongoose.Types.ObjectId(input.propertyId);
  }
  if (input.fullName !== undefined) {
    const clean = input.fullName.trim();
    if (clean.length < 2) throw new ScopeHttpError('Staff name is too short.', 400);
    staff.fullName = clean;
  }
  if (input.roleTitle !== undefined && input.roleTitle.trim()) {
    staff.roleTitle = input.roleTitle.trim();
  }
  if (input.phone !== undefined) staff.phone = input.phone.trim();
  if (input.email !== undefined) staff.email = input.email.trim().toLowerCase();
  if (input.address !== undefined) staff.address = input.address.trim();
  if (input.joiningDate !== undefined) {
    if (!input.joiningDate) {
      staff.joiningDate = undefined;
    } else {
      const jd = new Date(input.joiningDate);
      if (Number.isNaN(jd.getTime())) throw new ScopeHttpError('Invalid joining date.', 400);
      staff.joiningDate = jd;
    }
  }
  if (input.salaryType && ['Monthly', 'Daily', 'Custom'].includes(input.salaryType)) {
    staff.salaryType = input.salaryType;
  }
  if (input.monthlySalary !== undefined) {
    const salary = roundMoney(Number(input.monthlySalary));
    if (!Number.isFinite(salary) || salary <= 0) {
      throw new ScopeHttpError('Salary amount / rate must be greater than ₹0.', 400);
    }
    staff.monthlySalary = salary;
  }
  if (input.salaryDueDay !== undefined) {
    staff.salaryDueDay = Math.max(1, Math.min(31, Number(input.salaryDueDay)));
  }
  if (input.defaultPaymentMethod && ALLOWED_PAYMENT_METHODS.includes(input.defaultPaymentMethod)) {
    staff.defaultPaymentMethod = input.defaultPaymentMethod;
  }
  if (input.upiId !== undefined) {
    const cleanUpi = normalizeUpiId(input.upiId);
    if (cleanUpi && !isValidUpiIdFormat(cleanUpi)) {
      throw new ScopeHttpError('Invalid UPI ID format.', 400);
    }
    staff.upiId = cleanUpi;
  }
  if (input.bankDetails) {
    staff.bankDetails = buildBankDetailsPatch(input.bankDetails, staff.bankDetails);
  }
  if (input.emergencyContact) {
    staff.emergencyContact = {
      name: (input.emergencyContact.name || '').trim(),
      phone: (input.emergencyContact.phone || '').trim(),
      relation: (input.emergencyContact.relation || '').trim(),
    };
  }
  if (input.notes !== undefined) staff.notes = input.notes.trim();
  if (input.isActive !== undefined) staff.isActive = Boolean(input.isActive);

  if (files?.photo) {
    const stored = await storeExpenseAttachment(user.userId, files.photo, 'staff_photos');
    staff.profilePhoto = {
      url: stored.cloudinaryUrl || `/api/expenses/files?path=${encodeURIComponent(stored.filePath)}`,
      filePath: stored.filePath,
      cloudinaryPublicId: stored.cloudinaryPublicId,
    };
  }
  if (files?.document) {
    const docStored = await storeExpenseAttachment(user.userId, files.document, 'staff_docs');
    staff.documents.push({
      title: (input.documentTitle || docStored.originalFileName || 'Staff Document').trim(),
      originalFileName: docStored.originalFileName,
      filePath: docStored.filePath,
      cloudinaryUrl: docStored.cloudinaryUrl,
      cloudinaryPublicId: docStored.cloudinaryPublicId,
      mimeType: docStored.mimeType,
      fileSize: docStored.fileSize,
      uploadedAt: new Date(),
    });
  }

  staff.updatedBy = new mongoose.Types.ObjectId(user.userId);
  await staff.save();

  return PGStaffProfile.findById(staff._id).populate('propertyId', 'name').lean();
}

export async function getStaffDetailsWithHistory(user: TokenPayload, staffId: string) {
  assertExpenseSalaryPermission(user, 'view');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(staffId)) {
    throw new ScopeHttpError('Invalid staff ID.', 400);
  }

  const staff: any = await PGStaffProfile.findById(staffId).populate('propertyId', 'name').lean();
  if (!staff) throw new ScopeHttpError('Staff profile not found.', 404);
  await assertPropertyOwnership(user, staff.propertyId?._id || staff.propertyId);

  const [salaryLedgers, payments] = await Promise.all([
    Expense.find({ staffProfileId: staff._id, isArchived: false })
      .sort({ salaryMonth: -1, expenseDate: -1 })
      .lean(),
    ExpensePayment.find({ staffProfileId: staff._id })
      .sort({ paymentDate: -1, createdAt: -1 })
      .lean(),
  ]);

  const totalPaidLifetime = roundMoney(
    payments
      .filter((p: any) => !['PENDING', 'FAILED', 'REVERSED'].includes(p.paymentStatus))
      .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0)
  );

  return {
    staff,
    salaryLedgers,
    payments,
    totalPaidLifetime,
  };
}

export async function generateMonthlySalaryDues(
  user: TokenPayload,
  input: {
    month?: string;
    propertyId?: string;
    staffIds?: string[];
    adjustments?: Record<
      string,
      {
        daysWorked?: number;
        bonusAmount?: number;
        advanceDeduction?: number;
        otherDeductions?: number;
        adjustmentReason?: string;
        overrideAmount?: number;
      }
    >;
  }
) {
  assertExpenseSalaryPermission(user, 'manage');
  await connectDB();

  const salaryMonth =
    input.month && /^\d{4}-\d{2}$/.test(input.month)
      ? input.month
      : new Date().toISOString().slice(0, 7);

  const propertyIds = await resolveScopedPropertyIds(user, input.propertyId || undefined);
  const query: any = { isActive: true };
  if (propertyIds !== undefined) query.propertyId = { $in: propertyIds };
  if (Array.isArray(input.staffIds) && input.staffIds.length > 0) {
    query._id = { $in: input.staffIds.filter((id) => mongoose.Types.ObjectId.isValid(id)) };
  }

  const staffList = await PGStaffProfile.find(query);
  let createdCount = 0;
  let skippedExistingCount = 0;
  const generatedExpenses: any[] = [];

  for (const staff of staffList) {
    const existing = await Expense.findOne({
      staffProfileId: staff._id,
      salaryMonth,
      isArchived: false,
    });
    if (existing) {
      skippedExistingCount += 1;
      continue;
    }

    const adj = input.adjustments?.[String(staff._id)];
    const created = await ensureStaffSalaryExpenseForMonth(user, staff, salaryMonth, adj);
    createdCount += 1;
    generatedExpenses.push(created);
  }

  return {
    salaryMonth,
    createdCount,
    skippedExistingCount,
    expenses: generatedExpenses,
  };
}

export async function createStaffSalaryUpiIntent(
  user: TokenPayload,
  staffId: string,
  input: {
    month?: string;
    amount?: number;
    daysWorked?: number;
    bonusAmount?: number;
    advanceDeduction?: number;
    otherDeductions?: number;
    adjustmentReason?: string;
    overridePayableAmount?: number;
    notes?: string;
  }
) {
  assertExpenseSalaryPermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(staffId)) {
    throw new ScopeHttpError('Invalid staff ID.', 400);
  }
  const staff = await PGStaffProfile.findById(staffId);
  if (!staff) throw new ScopeHttpError('Staff profile not found.', 404);
  await assertPropertyOwnership(user, staff.propertyId);

  if (!isValidUpiIdFormat(staff.upiId)) {
    throw new ScopeHttpError(
      `Staff "${staff.fullName}" does not have a valid UPI ID saved. Edit their staff profile to add a UPI ID first.`,
      400
    );
  }

  const salaryMonth =
    input.month && /^\d{4}-\d{2}$/.test(input.month)
      ? input.month
      : new Date().toISOString().slice(0, 7);

  const hasAdj =
    input.daysWorked !== undefined ||
    input.bonusAmount !== undefined ||
    input.advanceDeduction !== undefined ||
    input.otherDeductions !== undefined ||
    input.overridePayableAmount !== undefined;

  const expense = await ensureStaffSalaryExpenseForMonth(
    user,
    staff,
    salaryMonth,
    hasAdj
      ? {
          daysWorked: input.daysWorked,
          bonusAmount: input.bonusAmount,
          advanceDeduction: input.advanceDeduction,
          otherDeductions: input.otherDeductions,
          adjustmentReason: input.adjustmentReason,
          overrideAmount: input.overridePayableAmount,
        }
      : undefined
  );

  const payableAmount =
    input.amount !== undefined && Number(input.amount) > 0
      ? roundMoney(Number(input.amount))
      : Number(expense.remainingAmount || expense.amount);

  return createPendingUpiPaymentInternal(user, expense, {
    payeeUpiId: staff.upiId,
    payeeName: staff.fullName,
    amount: payableAmount,
    transactionNote: `Salary ${salaryMonth} - ${staff.fullName}`,
    notes: input.notes || `UPI Salary Intent (${salaryMonth})`,
  });
}

export async function recordStaffSalaryPayment(
  user: TokenPayload,
  staffId: string,
  input: {
    month?: string;
    amount: number;
    paymentMethod?: ExpensePaymentMethod;
    paymentReference?: string;
    paymentDate?: string | Date;
    notes?: string;
    idempotencyKey?: string;
    daysWorked?: number;
    bonusAmount?: number;
    advanceDeduction?: number;
    otherDeductions?: number;
    adjustmentReason?: string;
    overridePayableAmount?: number;
    isAdvance?: boolean;
  },
  proofFile?: UploadedFileInput | null
) {
  assertExpenseSalaryPermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(staffId)) {
    throw new ScopeHttpError('Invalid staff ID.', 400);
  }
  const staff = await PGStaffProfile.findById(staffId);
  if (!staff) throw new ScopeHttpError('Staff profile not found.', 404);
  await assertPropertyOwnership(user, staff.propertyId);

  const salaryMonth =
    input.month && /^\d{4}-\d{2}$/.test(input.month)
      ? input.month
      : new Date().toISOString().slice(0, 7);

  const payAmount = roundMoney(Number(input.amount));
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new ScopeHttpError('Salary payment amount must be greater than ₹0.', 400);
  }

  const hasAdj =
    input.daysWorked !== undefined ||
    input.bonusAmount !== undefined ||
    input.advanceDeduction !== undefined ||
    input.otherDeductions !== undefined ||
    input.overridePayableAmount !== undefined;

  const expense = await ensureStaffSalaryExpenseForMonth(
    user,
    staff,
    salaryMonth,
    hasAdj
      ? {
          daysWorked: input.daysWorked,
          bonusAmount: input.bonusAmount,
          advanceDeduction: input.advanceDeduction,
          otherDeductions: input.otherDeductions,
          adjustmentReason: input.adjustmentReason,
          overrideAmount: input.overridePayableAmount,
        }
      : undefined
  );

  // If no explicit override was set and advance/payment exceeds ledger amount, prevent confusion clearly
  if (payAmount > Number(expense.remainingAmount || 0) && !input.overridePayableAmount) {
    throw new ScopeHttpError(
      `Payment amount (₹${payAmount.toLocaleString('en-IN')}) exceeds remaining salary balance (₹${Number(expense.remainingAmount || 0).toLocaleString('en-IN')}). Adjust payable amount with reason if paying bonus/extra.`,
      400
    );
  }

  const prefix = input.isAdvance ? `[Salary Advance ${salaryMonth}]` : `Salary payment (${salaryMonth})`;
  return recordConfirmedExpensePaymentInternal(user, expense, {
    amount: payAmount,
    paymentMethod: input.paymentMethod || staff.defaultPaymentMethod || 'Cash',
    paymentReference: input.paymentReference,
    paymentDate: input.paymentDate,
    notes: input.notes ? `${prefix} · ${input.notes}` : prefix,
    idempotencyKey: input.idempotencyKey,
    proofFile,
  });
}

// =========================================================================
// SERVICE PROVIDER MANAGEMENT (CONTRACTORS, HOUSEKEEPING, PLUMBER, ETC.)
// =========================================================================

export async function listServiceProviders(
  user: TokenPayload,
  filters?: {
    propertyId?: string;
    categoryName?: string;
    status?: 'active' | 'inactive' | 'all';
    search?: string;
    month?: string;
  }
) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, filters?.propertyId || undefined);
  const query: any = {};
  if (propertyIds !== undefined) query.propertyId = { $in: propertyIds };

  if (filters?.status === 'inactive') query.isActive = false;
  else if (filters?.status !== 'all') query.isActive = true;

  if (filters?.categoryName?.trim() && filters.categoryName !== 'all') {
    query.serviceCategoryName = new RegExp(
      `^${filters.categoryName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      'i'
    );
  }
  if (filters?.search?.trim()) {
    const q = filters.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { providerName: { $regex: q, $options: 'i' } },
      { companyName: { $regex: q, $options: 'i' } },
      { serviceCategoryName: { $regex: q, $options: 'i' } },
      { phone: { $regex: q, $options: 'i' } },
    ];
  }

  const providers = await ServiceProvider.find(query)
    .populate('propertyId', 'name')
    .sort({ isActive: -1, providerName: 1 })
    .lean();

  const providerIds = providers.map((p: any) => p._id);
  const monthKey =
    filters?.month && /^\d{4}-\d{2}$/.test(filters.month)
      ? filters.month
      : new Date().toISOString().slice(0, 7);

  const [expenses, payments] = providerIds.length
    ? await Promise.all([
        Expense.find({ serviceProviderId: { $in: providerIds }, isArchived: false })
          .sort({ expenseDate: -1 })
          .lean(),
        ExpensePayment.find({ serviceProviderId: { $in: providerIds } })
          .sort({ paymentDate: -1 })
          .lean(),
      ])
    : [[], []];

  const customCats = await ExpenseCategory.find({
    ...(propertyIds !== undefined && propertyIds.length > 0 ? {} : {}),
    ownerId: (await resolveCanonicalOwnerForScope(user, filters?.propertyId)).ownerId,
    categoryScope: 'service_provider',
    isActive: true,
  })
    .select('name')
    .lean();

  const serviceCategories = Array.from(
    new Set([
      ...DEFAULT_SERVICE_CATEGORIES,
      ...customCats.map((c: any) => c.name),
      ...providers.map((p: any) => p.serviceCategoryName).filter(Boolean),
    ])
  );

  const items = providers.map((prov: any) => {
    const provExpenses = (expenses as any[]).filter(
      (e) => String(e.serviceProviderId) === String(prov._id)
    );
    const provPayments = (payments as any[]).filter(
      (p) => String(p.serviceProviderId) === String(prov._id)
    );

    const pendingAmount = roundMoney(
      provExpenses.reduce((sum, e) => sum + Number(e.remainingAmount || 0), 0)
    );
    const totalPaidAllTime = roundMoney(
      provPayments
        .filter((p) => !['PENDING', 'FAILED', 'REVERSED'].includes(p.paymentStatus))
        .reduce((sum, p) => sum + Number(p.amount || 0), 0)
    );
    const paidThisMonth = roundMoney(
      provPayments
        .filter(
          (p) =>
            !['PENDING', 'FAILED', 'REVERSED'].includes(p.paymentStatus) &&
            new Date(p.paymentDate).toISOString().slice(0, 7) === monthKey
        )
        .reduce((sum, p) => sum + Number(p.amount || 0), 0)
    );
    const pendingUpiCount = provPayments.filter(
      (p) => p.paymentMethod === 'UPI' && p.paymentStatus === 'PENDING'
    ).length;

    return {
      ...prov,
      pendingAmount,
      totalPaidAllTime,
      paidThisMonth,
      pendingUpiCount,
      openExpenseId: provExpenses.find((e) => Number(e.remainingAmount || 0) > 0)?._id
        ? String(provExpenses.find((e) => Number(e.remainingAmount || 0) > 0)._id)
        : null,
      recentExpenses: provExpenses.slice(0, 5),
      recentPayments: provPayments.slice(0, 5),
    };
  });

  return {
    serviceCategories,
    summary: {
      activeCount: items.filter((p: any) => p.isActive).length,
      totalPendingPayables: roundMoney(items.reduce((s: number, p: any) => s + p.pendingAmount, 0)),
      totalPaidThisMonth: roundMoney(items.reduce((s: number, p: any) => s + p.paidThisMonth, 0)),
    },
    providers: items,
  };
}

export async function createServiceProvider(
  user: TokenPayload,
  input: {
    propertyId: string;
    providerName: string;
    companyName?: string;
    phone: string;
    email?: string;
    serviceCategoryName: string;
    address?: string;
    agreedAmount?: number;
    paymentFrequency?: ProviderPaymentFrequency;
    paymentDueDay?: number;
    upiId?: string;
    bankDetails?: {
      accountName?: string;
      bankName?: string;
      accountNumber?: string;
      ifscCode?: string;
    };
    notes?: string;
  },
  documentFile?: UploadedFileInput | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  await assertPropertyOwnership(user, input.propertyId);
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(user, input.propertyId);
  await ensureDefaultExpenseCategoriesInternal(user, input.propertyId);

  const cleanName = (input.providerName || '').trim();
  if (cleanName.length < 2) {
    throw new ScopeHttpError('Provider / person name is required.', 400);
  }
  const cleanPhone = (input.phone || '').trim();
  if (cleanPhone.length < 7) {
    throw new ScopeHttpError('Valid contact phone number is required.', 400);
  }
  const cleanCat = (input.serviceCategoryName || '').trim();
  if (cleanCat.length < 2) {
    throw new ScopeHttpError('Service category is required.', 400);
  }

  const cleanUpi = normalizeUpiId(input.upiId);
  if (cleanUpi && !isValidUpiIdFormat(cleanUpi)) {
    throw new ScopeHttpError('Invalid UPI ID format.', 400);
  }

  // Link or auto-create ExpenseCategory for service provider category
  const catSlug = slugifyCategory(cleanCat);
  let catDoc = await ExpenseCategory.findOne({ ownerId, slug: catSlug });
  if (!catDoc) {
    catDoc = await ExpenseCategory.create({
      ownerId,
      organizationId,
      name: cleanCat,
      slug: catSlug,
      description: `${cleanCat} service provider expenses`,
      categoryScope: 'service_provider',
      isDefault: false,
      isActive: true,
      createdBy: new mongoose.Types.ObjectId(user.userId),
    });
  }

  const documents = [];
  if (documentFile) {
    const docStored = await storeExpenseAttachment(user.userId, documentFile, 'provider_docs');
    documents.push({
      title: 'Service Agreement / ID',
      originalFileName: docStored.originalFileName,
      filePath: docStored.filePath,
      cloudinaryUrl: docStored.cloudinaryUrl,
      mimeType: docStored.mimeType,
      fileSize: docStored.fileSize,
      uploadedAt: new Date(),
    });
  }

  const provider = await ServiceProvider.create({
    organizationId,
    ownerId,
    propertyId: new mongoose.Types.ObjectId(input.propertyId),
    providerName: cleanName,
    companyName: (input.companyName || '').trim(),
    phone: cleanPhone,
    email: (input.email || '').trim().toLowerCase(),
    serviceCategoryId: catDoc._id,
    serviceCategoryName: cleanCat,
    address: (input.address || '').trim(),
    agreedAmount: roundMoney(Math.max(0, Number(input.agreedAmount || 0))),
    paymentFrequency:
      input.paymentFrequency &&
      ['One-time', 'Weekly', 'Monthly', 'Yearly', 'Custom'].includes(input.paymentFrequency)
        ? input.paymentFrequency
        : 'Monthly',
    paymentDueDay: input.paymentDueDay
      ? Math.max(1, Math.min(31, Number(input.paymentDueDay)))
      : undefined,
    upiId: cleanUpi,
    bankDetails: buildBankDetailsPatch(input.bankDetails),
    documents,
    notes: (input.notes || '').trim(),
    isActive: true,
    createdBy: new mongoose.Types.ObjectId(user.userId),
  });

  await logAudit({
    action: 'CREATE_SERVICE_PROVIDER',
    module: 'ServiceProvider',
    recordId: String(provider._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: { providerName: provider.providerName, category: provider.serviceCategoryName },
  });

  return ServiceProvider.findById(provider._id).populate('propertyId', 'name').lean();
}

export async function updateServiceProvider(
  user: TokenPayload,
  providerId: string,
  input: {
    propertyId?: string;
    providerName?: string;
    companyName?: string;
    phone?: string;
    email?: string;
    serviceCategoryName?: string;
    address?: string;
    agreedAmount?: number;
    paymentFrequency?: ProviderPaymentFrequency;
    paymentDueDay?: number | null;
    upiId?: string;
    bankDetails?: {
      accountName?: string;
      bankName?: string;
      accountNumber?: string;
      ifscCode?: string;
    };
    notes?: string;
    isActive?: boolean;
  },
  documentFile?: UploadedFileInput | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(providerId)) {
    throw new ScopeHttpError('Invalid service provider ID.', 400);
  }
  const provider = await ServiceProvider.findById(providerId).select('+bankDetails.accountNumberEncrypted');
  if (!provider) throw new ScopeHttpError('Service provider not found.', 404);
  await assertPropertyOwnership(user, provider.propertyId);

  if (input.propertyId && String(input.propertyId) !== String(provider.propertyId)) {
    await assertPropertyOwnership(user, input.propertyId);
    provider.propertyId = new mongoose.Types.ObjectId(input.propertyId);
  }
  if (input.providerName !== undefined) provider.providerName = input.providerName.trim();
  if (input.companyName !== undefined) provider.companyName = input.companyName.trim();
  if (input.phone !== undefined) provider.phone = input.phone.trim();
  if (input.email !== undefined) provider.email = input.email.trim().toLowerCase();
  if (input.address !== undefined) provider.address = input.address.trim();
  if (input.serviceCategoryName !== undefined && input.serviceCategoryName.trim()) {
    const cleanCat = input.serviceCategoryName.trim();
    const catSlug = slugifyCategory(cleanCat);
    let catDoc = await ExpenseCategory.findOne({ ownerId: provider.ownerId, slug: catSlug });
    if (!catDoc) {
      catDoc = await ExpenseCategory.create({
        ownerId: provider.ownerId,
        organizationId: provider.organizationId,
        name: cleanCat,
        slug: catSlug,
        description: `${cleanCat} service provider expenses`,
        categoryScope: 'service_provider',
        isDefault: false,
        isActive: true,
        createdBy: new mongoose.Types.ObjectId(user.userId),
      });
    }
    provider.serviceCategoryId = catDoc._id;
    provider.serviceCategoryName = cleanCat;
  }
  if (input.agreedAmount !== undefined) {
    provider.agreedAmount = roundMoney(Math.max(0, Number(input.agreedAmount)));
  }
  if (
    input.paymentFrequency &&
    ['One-time', 'Weekly', 'Monthly', 'Yearly', 'Custom'].includes(input.paymentFrequency)
  ) {
    provider.paymentFrequency = input.paymentFrequency;
  }
  if (input.paymentDueDay !== undefined) {
    provider.paymentDueDay = input.paymentDueDay
      ? Math.max(1, Math.min(31, Number(input.paymentDueDay)))
      : undefined;
  }
  if (input.upiId !== undefined) {
    const cleanUpi = normalizeUpiId(input.upiId);
    if (cleanUpi && !isValidUpiIdFormat(cleanUpi)) {
      throw new ScopeHttpError('Invalid UPI ID format.', 400);
    }
    provider.upiId = cleanUpi;
  }
  if (input.bankDetails) {
    provider.bankDetails = buildBankDetailsPatch(input.bankDetails, provider.bankDetails);
  }
  if (input.notes !== undefined) provider.notes = input.notes.trim();
  if (input.isActive !== undefined) provider.isActive = Boolean(input.isActive);

  if (documentFile) {
    const docStored = await storeExpenseAttachment(user.userId, documentFile, 'provider_docs');
    provider.documents.push({
      title: docStored.originalFileName,
      originalFileName: docStored.originalFileName,
      filePath: docStored.filePath,
      cloudinaryUrl: docStored.cloudinaryUrl,
      mimeType: docStored.mimeType,
      fileSize: docStored.fileSize,
      uploadedAt: new Date(),
    });
  }

  provider.updatedBy = new mongoose.Types.ObjectId(user.userId);
  await provider.save();

  return ServiceProvider.findById(provider._id).populate('propertyId', 'name').lean();
}

export async function getServiceProviderDetails(user: TokenPayload, providerId: string) {
  assertExpensePermission(user, 'view');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(providerId)) {
    throw new ScopeHttpError('Invalid service provider ID.', 400);
  }
  const provider: any = await ServiceProvider.findById(providerId).populate('propertyId', 'name').lean();
  if (!provider) throw new ScopeHttpError('Service provider not found.', 404);
  await assertPropertyOwnership(user, provider.propertyId?._id || provider.propertyId);

  const [expenses, payments] = await Promise.all([
    Expense.find({ serviceProviderId: provider._id, isArchived: false })
      .sort({ expenseDate: -1 })
      .lean(),
    ExpensePayment.find({ serviceProviderId: provider._id })
      .sort({ paymentDate: -1, createdAt: -1 })
      .lean(),
  ]);

  return { provider, expenses, payments };
}

async function resolveOrCreateProviderExpense(
  user: TokenPayload,
  provider: any,
  input: {
    expenseId?: string;
    totalBillAmount?: number;
    amount?: number;
    title?: string;
    billingPeriod?: string;
    paymentDate?: string | Date;
    notes?: string;
  }
) {
  if (input.expenseId && mongoose.Types.ObjectId.isValid(input.expenseId)) {
    const exp = await Expense.findOne({
      _id: input.expenseId,
      serviceProviderId: provider._id,
      isArchived: false,
    });
    if (!exp) throw new ScopeHttpError('Linked provider bill not found.', 404);
    return exp;
  }

  await ensureDefaultExpenseCategoriesInternal(user, String(provider.propertyId));
  let catDoc = provider.serviceCategoryId
    ? await ExpenseCategory.findById(provider.serviceCategoryId)
    : null;
  if (!catDoc) {
    catDoc = await ExpenseCategory.findOne({
      ownerId: provider.ownerId,
      slug: slugifyCategory(provider.serviceCategoryName || 'housekeeping'),
    });
  }
  if (!catDoc) {
    catDoc = await ExpenseCategory.findOne({ ownerId: provider.ownerId, slug: 'housekeeping' });
  }
  if (!catDoc) {
    throw new ScopeHttpError('Service provider expense category not found.', 500);
  }

  const totalBill = roundMoney(
    Number(input.totalBillAmount || input.amount || provider.agreedAmount || 0)
  );
  if (!Number.isFinite(totalBill) || totalBill <= 0) {
    throw new ScopeHttpError('Bill / payable amount must be greater than zero.', 400);
  }

  const expenseDate = input.paymentDate ? new Date(input.paymentDate) : new Date();
  const displayVendor = provider.companyName
    ? `${provider.providerName} (${provider.companyName})`
    : provider.providerName;

  return Expense.create({
    organizationId: provider.organizationId,
    ownerId: provider.ownerId,
    propertyId: provider.propertyId,
    categoryId: catDoc._id,
    categoryNameSnapshot: catDoc.name,
    expenseSection: 'service_provider',
    serviceProviderId: provider._id,
    title:
      (input.title || '').trim() ||
      `${provider.serviceCategoryName} - ${provider.providerName}`,
    description: `${provider.serviceCategoryName} service payment to ${displayVendor}`,
    amount: totalBill,
    amountPaid: 0,
    remainingAmount: totalBill,
    paymentStatus: 'Pending',
    expenseDate,
    billingPeriod: input.billingPeriod?.trim() || undefined,
    vendorName: displayVendor,
    isTaxRecord: false,
    notes: (input.notes || '').trim(),
    requiresConfirmation: false,
    isArchived: false,
    createdBy: new mongoose.Types.ObjectId(user.userId),
    createdByName: user.name || 'Owner',
  });
}

export async function recordServiceProviderPayment(
  user: TokenPayload,
  providerId: string,
  input: {
    expenseId?: string;
    totalBillAmount?: number;
    amount: number;
    title?: string;
    billingPeriod?: string;
    paymentMethod?: ExpensePaymentMethod;
    paymentReference?: string;
    paymentDate?: string | Date;
    notes?: string;
    idempotencyKey?: string;
  },
  proofFile?: UploadedFileInput | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(providerId)) {
    throw new ScopeHttpError('Invalid service provider ID.', 400);
  }
  const provider = await ServiceProvider.findById(providerId);
  if (!provider) throw new ScopeHttpError('Service provider not found.', 404);
  await assertPropertyOwnership(user, provider.propertyId);

  const expense = await resolveOrCreateProviderExpense(user, provider, input);
  return recordConfirmedExpensePaymentInternal(user, expense, {
    amount: input.amount,
    paymentMethod: input.paymentMethod || 'Cash',
    paymentReference: input.paymentReference,
    paymentDate: input.paymentDate,
    notes: input.notes || `Service payment to ${provider.providerName}`,
    idempotencyKey: input.idempotencyKey,
    proofFile,
  });
}

export async function createServiceProviderUpiIntent(
  user: TokenPayload,
  providerId: string,
  input: {
    expenseId?: string;
    totalBillAmount?: number;
    amount: number;
    title?: string;
    billingPeriod?: string;
    notes?: string;
  }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(providerId)) {
    throw new ScopeHttpError('Invalid service provider ID.', 400);
  }
  const provider = await ServiceProvider.findById(providerId);
  if (!provider) throw new ScopeHttpError('Service provider not found.', 404);
  await assertPropertyOwnership(user, provider.propertyId);

  if (!isValidUpiIdFormat(provider.upiId)) {
    throw new ScopeHttpError(
      `Provider "${provider.providerName}" does not have a valid UPI ID saved.`,
      400
    );
  }

  const expense = await resolveOrCreateProviderExpense(user, provider, input);
  const payAmount = roundMoney(
    Number(input.amount || expense.remainingAmount || provider.agreedAmount || 0)
  );

  return createPendingUpiPaymentInternal(user, expense, {
    payeeUpiId: provider.upiId,
    payeeName: provider.providerName,
    amount: payAmount,
    transactionNote: `${provider.serviceCategoryName} - ${provider.providerName}`,
    notes: input.notes || `UPI Intent to ${provider.providerName}`,
  });
}

// =========================================================================
// EXPENSE NOTIFICATION SETTINGS & REMINDER LOGS
// =========================================================================

export async function getExpenseSettings(user: TokenPayload, propertyId?: string) {
  assertExpensePermission(user, 'view');
  await connectDB();

  if (propertyId) {
    await assertPropertyOwnership(user, propertyId);
  }
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(user, propertyId);
  const propObjId = propertyId && mongoose.Types.ObjectId.isValid(propertyId)
    ? new mongoose.Types.ObjectId(propertyId)
    : null;

  let settings = await ExpenseSettings.findOne({ ownerId, propertyId: propObjId }).lean();
  if (!settings && propObjId) {
    settings = await ExpenseSettings.findOne({ ownerId, propertyId: null }).lean();
  }
  if (!settings) {
    settings = await ExpenseSettings.create({
      ownerId,
      organizationId,
      propertyId: propObjId,
      updatedBy: new mongoose.Types.ObjectId(user.userId),
    });
  }

  return settings;
}

export async function updateExpenseSettings(
  user: TokenPayload,
  input: {
    propertyId?: string | null;
    remindDaysBeforeSalary?: number;
    remindDaysBeforeBill?: number;
    notifyOnDueDate?: boolean;
    notifyOnOverdue?: boolean;
    notifyOnRecurring?: boolean;
    sendMonthEndSummary?: boolean;
    channels?: {
      inApp?: boolean;
      email?: boolean;
      push?: boolean;
    };
  }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (input.propertyId) {
    await assertPropertyOwnership(user, input.propertyId);
  }
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(
    user,
    input.propertyId || undefined
  );
  const propObjId =
    input.propertyId && mongoose.Types.ObjectId.isValid(input.propertyId)
      ? new mongoose.Types.ObjectId(input.propertyId)
      : null;

  const updateFields: any = {
    organizationId,
    updatedBy: new mongoose.Types.ObjectId(user.userId),
  };

  if (input.remindDaysBeforeSalary !== undefined) {
    updateFields.remindDaysBeforeSalary = Math.max(0, Math.min(15, Number(input.remindDaysBeforeSalary)));
  }
  if (input.remindDaysBeforeBill !== undefined) {
    updateFields.remindDaysBeforeBill = Math.max(0, Math.min(15, Number(input.remindDaysBeforeBill)));
  }
  if (input.notifyOnDueDate !== undefined) updateFields.notifyOnDueDate = Boolean(input.notifyOnDueDate);
  if (input.notifyOnOverdue !== undefined) updateFields.notifyOnOverdue = Boolean(input.notifyOnOverdue);
  if (input.notifyOnRecurring !== undefined) {
    updateFields.notifyOnRecurring = Boolean(input.notifyOnRecurring);
  }
  if (input.sendMonthEndSummary !== undefined) {
    updateFields.sendMonthEndSummary = Boolean(input.sendMonthEndSummary);
  }
  if (input.channels) {
    if (input.channels.inApp !== undefined) updateFields['channels.inApp'] = Boolean(input.channels.inApp);
    if (input.channels.email !== undefined) updateFields['channels.email'] = Boolean(input.channels.email);
    if (input.channels.push !== undefined) updateFields['channels.push'] = Boolean(input.channels.push);
  }

  return ExpenseSettings.findOneAndUpdate(
    { ownerId, propertyId: propObjId },
    { $set: updateFields, $setOnInsert: { ownerId, propertyId: propObjId } },
    { upsert: true, new: true }
  ).lean();
}

export async function listExpenseNotificationLogs(
  user: TokenPayload,
  filters?: { propertyId?: string; monthKey?: string; limit?: number }
) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, filters?.propertyId || undefined);
  const { ownerId } = await resolveCanonicalOwnerForScope(user, filters?.propertyId);

  const query: any = { ownerId };
  if (filters?.propertyId && propertyIds && propertyIds.length > 0) {
    query.$or = [{ propertyId: { $in: propertyIds } }, { propertyId: null }];
  }
  if (filters?.monthKey && /^\d{4}-\d{2}$/.test(filters.monthKey)) {
    query.monthKey = filters.monthKey;
  }

  return ExpenseNotificationLog.find(query)
    .populate('propertyId', 'name')
    .sort({ sentAt: -1 })
    .limit(Math.min(100, Math.max(1, Number(filters?.limit || 30))))
    .lean();
}
