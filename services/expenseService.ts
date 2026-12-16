import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import {
  assertPropertyOwnership,
  resolveScopedPropertyIds,
  ScopeHttpError,
} from '@/lib/ownerScope';
import { logAudit } from '@/lib/audit';
import { PGProperty } from '@/models/PGProperty';
import { RentRecord } from '@/models/RentRecord';
import { ExpenseCategory } from '@/models/ExpenseCategory';
import { Expense, ExpensePaymentStatus, ExpenseSection } from '@/models/Expense';
import {
  ExpensePayment,
  ExpensePaymentMethod,
  ExpensePaymentRecordStatus,
} from '@/models/ExpensePayment';
import {
  RecurringExpense,
  RecurringCreationMode,
  RecurringFrequency,
  RecurringStatus,
} from '@/models/RecurringExpense';
import { PGStaffProfile } from '@/models/PGStaffProfile';
import { ExpenseSettings } from '@/models/ExpenseSettings';
import {
  ExpenseNotificationLog,
  ExpenseNotificationType,
} from '@/models/ExpenseNotificationLog';
import {
  ALLOWED_PAYMENT_METHODS,
  DEFAULT_EXPENSE_CATEGORIES,
  assertExpensePermission,
  createDeduplicatedExpenseNotification,
  createPendingUpiPaymentInternal,
  ensureDefaultExpenseCategoriesInternal,
  handleExpenseRouteError,
  isTaxCategoryName,
  recomputeExpenseTotalsFromConfirmedPayments,
  recordConfirmedExpensePaymentInternal,
  resolveCanonicalOwnerForScope,
  roundMoney,
  slugifyCategory,
  storeExpenseAttachment,
  sumConfirmedExpensePayments,
  validateInvoiceFile,
} from './expenseShared';

export {
  DEFAULT_EXPENSE_CATEGORIES,
  roundMoney,
  slugifyCategory,
  isTaxCategoryName,
  assertExpensePermission,
  handleExpenseRouteError,
  validateInvoiceFile,
};

export {
  listStaffSalaryTracker,
  createStaffProfile,
  updateStaffProfile,
  getStaffDetailsWithHistory,
  generateMonthlySalaryDues,
  createStaffSalaryUpiIntent,
  recordStaffSalaryPayment,
  listServiceProviders,
  createServiceProvider,
  updateServiceProvider,
  getServiceProviderDetails,
  recordServiceProviderPayment,
  createServiceProviderUpiIntent,
  getExpenseSettings,
  updateExpenseSettings,
  listExpenseNotificationLogs,
} from './expenseTrackerService';

export async function ensureDefaultExpenseCategories(
  user: TokenPayload,
  explicitPropertyId?: string
) {
  return ensureDefaultExpenseCategoriesInternal(user, explicitPropertyId);
}

export async function listExpenseCategories(
  user: TokenPayload,
  options?: { includeInactive?: boolean; propertyId?: string }
) {
  assertExpensePermission(user, 'view');
  if (options?.propertyId) {
    await assertPropertyOwnership(user, options.propertyId);
  }
  const ownerId = await ensureDefaultExpenseCategories(user, options?.propertyId);

  const filter: any = { ownerId };
  if (!options?.includeInactive) {
    filter.isActive = true;
  }

  const categories = await ExpenseCategory.find(filter).sort({ isDefault: -1, name: 1 }).lean();

  // Attach usage count so UI knows which categories have historical expenses
  const usageAgg = await Expense.aggregate([
    { $match: { ownerId, isArchived: false } },
    { $group: { _id: '$categoryId', count: { $sum: 1 } } },
  ]);
  const usageMap = new Map(usageAgg.map((u: any) => [String(u._id), u.count]));

  return categories.map((cat: any) => ({
    ...cat,
    usageCount: usageMap.get(String(cat._id)) || 0,
  }));
}

export async function createExpenseCategory(
  user: TokenPayload,
  input: { name: string; description?: string; categoryScope?: 'general' | 'utility_bill' | 'service_provider' | 'salary' }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  const cleanName = (input.name || '').trim();
  if (cleanName.length < 2) {
    throw new ScopeHttpError('Category name must be at least 2 characters.', 400);
  }

  const ownerId = await ensureDefaultExpenseCategories(user);
  const { organizationId } = await resolveCanonicalOwnerForScope(user);
  const slug = slugifyCategory(cleanName);

  const existing = await ExpenseCategory.findOne({ ownerId, slug });
  if (existing) {
    throw new ScopeHttpError(`Category "${existing.name}" already exists.`, 409);
  }

  const category = await ExpenseCategory.create({
    ownerId,
    organizationId,
    name: cleanName,
    slug,
    description: (input.description || '').trim(),
    categoryScope: input.categoryScope || 'general',
    isDefault: false,
    isActive: true,
    createdBy: new mongoose.Types.ObjectId(user.userId),
  });

  await logAudit({
    action: 'CREATE_EXPENSE_CATEGORY',
    module: 'ExpenseCategory',
    recordId: String(category._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: { name: category.name, slug: category.slug, categoryScope: category.categoryScope },
  });

  return category;
}

export async function updateExpenseCategory(
  user: TokenPayload,
  categoryId: string,
  input: { name?: string; description?: string; isActive?: boolean }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw new ScopeHttpError('Invalid category ID.', 400);
  }
  const { ownerId } = await resolveCanonicalOwnerForScope(user);
  const category = await ExpenseCategory.findOne({ _id: categoryId, ownerId });
  if (!category) {
    throw new ScopeHttpError('Expense category not found.', 404);
  }

  const prev = { name: category.name, description: category.description, isActive: category.isActive };

  if (input.name !== undefined) {
    const cleanName = input.name.trim();
    if (cleanName.length < 2) {
      throw new ScopeHttpError('Category name must be at least 2 characters.', 400);
    }
    const nextSlug = slugifyCategory(cleanName);
    const conflict = await ExpenseCategory.findOne({
      ownerId,
      slug: nextSlug,
      _id: { $ne: category._id },
    });
    if (conflict) {
      throw new ScopeHttpError(`Another category named "${conflict.name}" already exists.`, 409);
    }
    category.name = cleanName;
    if (!category.isDefault) {
      category.slug = nextSlug;
    }
  }

  if (input.description !== undefined) {
    category.description = input.description.trim();
  }
  if (input.isActive !== undefined) {
    category.isActive = Boolean(input.isActive);
  }
  category.updatedBy = new mongoose.Types.ObjectId(user.userId);
  await category.save();

  await logAudit({
    action: 'UPDATE_EXPENSE_CATEGORY',
    module: 'ExpenseCategory',
    recordId: String(category._id),
    adminId: user.userId,
    adminName: user.name,
    previousValues: prev,
    newValues: { name: category.name, description: category.description, isActive: category.isActive },
  });

  return category;
}

export async function deleteExpenseCategory(user: TokenPayload, categoryId: string) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw new ScopeHttpError('Invalid category ID.', 400);
  }
  const { ownerId } = await resolveCanonicalOwnerForScope(user);
  const category = await ExpenseCategory.findOne({ _id: categoryId, ownerId });
  if (!category) {
    throw new ScopeHttpError('Expense category not found.', 404);
  }
  if (category.isDefault) {
    throw new ScopeHttpError('Default categories cannot be deleted. You can deactivate them instead.', 409);
  }

  const [expenseCount, recurringCount] = await Promise.all([
    Expense.countDocuments({ categoryId: category._id }),
    RecurringExpense.countDocuments({ categoryId: category._id }),
  ]);

  if (expenseCount > 0 || recurringCount > 0) {
    throw new ScopeHttpError(
      'Cannot delete a category already used in historical or recurring expense records. Deactivate it instead.',
      409
    );
  }

  await ExpenseCategory.deleteOne({ _id: category._id });

  await logAudit({
    action: 'DELETE_EXPENSE_CATEGORY',
    module: 'ExpenseCategory',
    recordId: String(category._id),
    adminId: user.userId,
    adminName: user.name,
    previousValues: { name: category.name },
  });

  return { deleted: true };
}

export async function createExpense(
  user: TokenPayload,
  input: {
    propertyId: string;
    categoryId: string;
    expenseSection?: ExpenseSection;
    title: string;
    description?: string;
    amount: number;
    expenseDate: string | Date;
    billDate?: string | Date | null;
    billingPeriod?: string;
    consumerAccountNumber?: string;
    isVariableAmount?: boolean;
    serviceProviderId?: string;
    dueDate?: string | Date | null;
    vendorName: string;
    invoiceNumber?: string;
    paymentStatus?: ExpensePaymentStatus;
    initialPaidAmount?: number;
    paymentMethod?: ExpensePaymentMethod;
    paymentReference?: string;
    notes?: string;
    taxAmount?: number;
    isTaxRecord?: boolean;
  },
  attachmentFile?: { originalFileName: string; mimeType: string; size: number; buffer: Buffer } | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  await assertPropertyOwnership(user, input.propertyId);
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(user, input.propertyId);
  await ensureDefaultExpenseCategories(user, input.propertyId);

  if (!mongoose.Types.ObjectId.isValid(input.categoryId)) {
    throw new ScopeHttpError('Invalid expense category.', 400);
  }
  const category = await ExpenseCategory.findOne({ _id: input.categoryId, ownerId });
  if (!category) {
    throw new ScopeHttpError('Expense category not found for your account.', 404);
  }
  if (!category.isActive) {
    throw new ScopeHttpError('Selected expense category is inactive. Please select an active category.', 400);
  }

  const cleanTitle = (input.title || '').trim();
  if (cleanTitle.length < 2) {
    throw new ScopeHttpError('Expense title must be at least 2 characters.', 400);
  }
  const cleanVendor = (input.vendorName || '').trim();
  if (cleanVendor.length < 2) {
    throw new ScopeHttpError('Vendor / Paid To name is required.', 400);
  }

  const amount = roundMoney(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ScopeHttpError('Expense amount must be greater than zero.', 400);
  }

  const expenseDate = new Date(input.expenseDate);
  if (Number.isNaN(expenseDate.getTime())) {
    throw new ScopeHttpError('Valid expense date is required.', 400);
  }

  let billDate: Date | undefined;
  if (input.billDate) {
    const parsedBill = new Date(input.billDate);
    if (Number.isNaN(parsedBill.getTime())) throw new ScopeHttpError('Invalid bill date.', 400);
    billDate = parsedBill;
  }

  let dueDate: Date | undefined;
  if (input.dueDate) {
    const parsedDue = new Date(input.dueDate);
    if (Number.isNaN(parsedDue.getTime())) {
      throw new ScopeHttpError('Invalid due date.', 400);
    }
    dueDate = parsedDue;
  }

  const requestedStatus: ExpensePaymentStatus = input.paymentStatus || 'Pending';
  if (!['Paid', 'Pending', 'Partially Paid'].includes(requestedStatus)) {
    throw new ScopeHttpError('Invalid payment status.', 400);
  }

  let initialPaid = 0;
  if (requestedStatus === 'Paid') {
    initialPaid = amount;
  } else if (requestedStatus === 'Partially Paid') {
    const parsedInitial = roundMoney(Number(input.initialPaidAmount || 0));
    if (!Number.isFinite(parsedInitial) || parsedInitial <= 0 || parsedInitial >= amount) {
      throw new ScopeHttpError(
        'Partially Paid expense requires an initial payment greater than 0 and less than total amount.',
        400
      );
    }
    initialPaid = parsedInitial;
  }

  const remainingAmount = roundMoney(amount - initialPaid);
  const paymentMethod: ExpensePaymentMethod =
    input.paymentMethod && ALLOWED_PAYMENT_METHODS.includes(input.paymentMethod)
      ? input.paymentMethod
      : 'Cash';

  const expenseSection: ExpenseSection =
    input.expenseSection &&
    ['staff_salary', 'service_provider', 'utility_bill', 'other'].includes(input.expenseSection)
      ? input.expenseSection
      : category.categoryScope === 'utility_bill'
      ? 'utility_bill'
      : category.categoryScope === 'service_provider'
      ? 'service_provider'
      : category.categoryScope === 'salary'
      ? 'staff_salary'
      : 'other';

  const taxAmount = input.taxAmount ? roundMoney(Math.max(0, Number(input.taxAmount))) : 0;
  const isTaxRecord =
    typeof input.isTaxRecord === 'boolean'
      ? input.isTaxRecord
      : isTaxCategoryName(category.name, category.slug);

  const attachment = attachmentFile
    ? await storeExpenseAttachment(user.userId, attachmentFile)
    : undefined;

  const expense = await Expense.create({
    organizationId,
    ownerId,
    propertyId: new mongoose.Types.ObjectId(input.propertyId),
    categoryId: category._id,
    categoryNameSnapshot: category.name,
    expenseSection,
    serviceProviderId:
      input.serviceProviderId && mongoose.Types.ObjectId.isValid(input.serviceProviderId)
        ? new mongoose.Types.ObjectId(input.serviceProviderId)
        : undefined,
    title: cleanTitle,
    description: (input.description || '').trim(),
    amount,
    amountPaid: initialPaid,
    remainingAmount,
    paymentStatus: requestedStatus,
    expenseDate,
    billDate: billDate || (expenseSection === 'utility_bill' ? expenseDate : undefined),
    billingPeriod: (input.billingPeriod || '').trim() || undefined,
    consumerAccountNumber: (input.consumerAccountNumber || '').trim(),
    isVariableAmount: Boolean(input.isVariableAmount),
    dueDate,
    vendorName: cleanVendor,
    invoiceNumber: (input.invoiceNumber || '').trim(),
    isTaxRecord,
    taxAmount,
    notes: (input.notes || '').trim(),
    attachment,
    requiresConfirmation: false,
    isArchived: false,
    createdBy: new mongoose.Types.ObjectId(user.userId),
    createdByName: user.name || 'Owner',
  });

  let initialPaymentDoc = null;
  if (initialPaid > 0) {
    initialPaymentDoc = await ExpensePayment.create({
      organizationId,
      ownerId,
      propertyId: expense.propertyId,
      expenseId: expense._id,
      serviceProviderId: expense.serviceProviderId,
      expenseSection,
      amount: initialPaid,
      paymentMethod,
      paymentStatus: 'CONFIRMED',
      paymentReference: (input.paymentReference || '').trim(),
      confirmedBy: new mongoose.Types.ObjectId(user.userId),
      confirmedByName: user.name || 'Owner',
      confirmedAt: new Date(),
      paymentDate: expenseDate,
      notes: requestedStatus === 'Paid' ? 'Full initial payment' : 'Initial partial payment',
      idempotencyKey: `initial:${expense._id}`,
      recordedBy: new mongoose.Types.ObjectId(user.userId),
      recordedByName: user.name || 'Owner',
    });
  }

  await logAudit({
    action: 'CREATE_EXPENSE',
    module: 'Expense',
    recordId: String(expense._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      title: expense.title,
      expenseSection: expense.expenseSection,
      amount: expense.amount,
      amountPaid: expense.amountPaid,
      remainingAmount: expense.remainingAmount,
      paymentStatus: expense.paymentStatus,
      propertyId: String(expense.propertyId),
    },
  });

  return { expense, initialPayment: initialPaymentDoc };
}

function buildExpenseDateFilter(filters: {
  month?: string;
  year?: string;
  startDate?: string;
  endDate?: string;
}) {
  if (filters.startDate || filters.endDate) {
    const range: any = {};
    if (filters.startDate) {
      const sd = new Date(filters.startDate);
      if (!Number.isNaN(sd.getTime())) {
        sd.setHours(0, 0, 0, 0);
        range.$gte = sd;
      }
    }
    if (filters.endDate) {
      const ed = new Date(filters.endDate);
      if (!Number.isNaN(ed.getTime())) {
        ed.setHours(23, 59, 59, 999);
        range.$lte = ed;
      }
    }
    return Object.keys(range).length ? range : undefined;
  }

  if (filters.month && /^\d{4}-\d{2}$/.test(filters.month)) {
    const [y, m] = filters.month.split('-').map(Number);
    const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
    return { $gte: start, $lte: end };
  }

  if (filters.year && /^\d{4}$/.test(filters.year)) {
    const y = Number(filters.year);
    const start = new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));
    return { $gte: start, $lte: end };
  }

  return undefined;
}

export async function listExpenses(
  user: TokenPayload,
  filters: {
    propertyId?: string;
    month?: string;
    year?: string;
    startDate?: string;
    endDate?: string;
    categoryId?: string;
    expenseSection?: ExpenseSection | string;
    serviceProviderId?: string;
    staffProfileId?: string;
    billingPeriod?: string;
    paymentStatus?: string;
    search?: string;
    includeArchived?: boolean;
    page?: number;
    limit?: number;
  }
) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, filters.propertyId || undefined);
  const query: any = {
    isArchived: filters.includeArchived ? { $in: [true, false] } : false,
  };

  if (propertyIds !== undefined) {
    query.propertyId = { $in: propertyIds };
  }

  const dateRange = buildExpenseDateFilter(filters);
  if (dateRange) {
    query.expenseDate = dateRange;
  }

  if (filters.categoryId && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    query.categoryId = new mongoose.Types.ObjectId(filters.categoryId);
  }
  if (
    filters.expenseSection &&
    ['staff_salary', 'service_provider', 'utility_bill', 'other'].includes(filters.expenseSection)
  ) {
    query.expenseSection = filters.expenseSection;
  }
  if (filters.serviceProviderId && mongoose.Types.ObjectId.isValid(filters.serviceProviderId)) {
    query.serviceProviderId = new mongoose.Types.ObjectId(filters.serviceProviderId);
  }
  if (filters.staffProfileId && mongoose.Types.ObjectId.isValid(filters.staffProfileId)) {
    query.staffProfileId = new mongoose.Types.ObjectId(filters.staffProfileId);
  }
  if (filters.billingPeriod?.trim()) {
    query.billingPeriod = filters.billingPeriod.trim();
  }

  if (
    filters.paymentStatus &&
    ['Paid', 'Pending', 'Partially Paid'].includes(filters.paymentStatus)
  ) {
    query.paymentStatus = filters.paymentStatus;
  }

  if (filters.search?.trim()) {
    const q = filters.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { title: { $regex: q, $options: 'i' } },
      { vendorName: { $regex: q, $options: 'i' } },
      { invoiceNumber: { $regex: q, $options: 'i' } },
      { consumerAccountNumber: { $regex: q, $options: 'i' } },
      { billingPeriod: { $regex: q, $options: 'i' } },
      { categoryNameSnapshot: { $regex: q, $options: 'i' } },
    ];
  }

  const page = Math.max(1, Number(filters.page || 1));
  const limit = Math.min(100, Math.max(1, Number(filters.limit || 25)));
  const skip = (page - 1) * limit;

  const [items, total] = await Promise.all([
    Expense.find(query)
      .populate('propertyId', 'name')
      .populate('categoryId', 'name slug isActive categoryScope')
      .sort({ expenseDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Expense.countDocuments(query),
  ]);

  return {
    expenses: items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getPreviousBillsForReview(
  user: TokenPayload,
  filters: {
    propertyId: string;
    categoryId?: string;
    consumerAccountNumber?: string;
    limit?: number;
  }
) {
  assertExpensePermission(user, 'view');
  await connectDB();
  await assertPropertyOwnership(user, filters.propertyId);

  const query: any = {
    propertyId: new mongoose.Types.ObjectId(filters.propertyId),
    isArchived: false,
    expenseSection: 'utility_bill',
  };
  if (filters.categoryId && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    query.categoryId = new mongoose.Types.ObjectId(filters.categoryId);
  }
  if (filters.consumerAccountNumber?.trim()) {
    query.consumerAccountNumber = filters.consumerAccountNumber.trim();
  }

  return Expense.find(query)
    .populate('categoryId', 'name slug')
    .sort({ billDate: -1, expenseDate: -1 })
    .limit(Math.min(12, Math.max(1, Number(filters.limit || 6))))
    .lean();
}

export async function getExpenseDetails(user: TokenPayload, expenseId: string) {
  assertExpensePermission(user, 'view');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw new ScopeHttpError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(expenseId)
    .populate('propertyId', 'name city')
    .populate('categoryId', 'name slug isActive')
    .lean();

  if (!expense) {
    throw new ScopeHttpError('Expense record not found.', 404);
  }

  await assertPropertyOwnership(user, (expense as any).propertyId?._id || (expense as any).propertyId);

  const payments = await ExpensePayment.find({ expenseId: (expense as any)._id })
    .sort({ paymentDate: -1, createdAt: -1 })
    .lean();

  return { expense, payments };
}

export async function updateExpense(
  user: TokenPayload,
  expenseId: string,
  input: {
    propertyId?: string;
    categoryId?: string;
    expenseSection?: ExpenseSection;
    title?: string;
    description?: string;
    amount?: number;
    expenseDate?: string | Date;
    billDate?: string | Date | null;
    billingPeriod?: string;
    consumerAccountNumber?: string;
    isVariableAmount?: boolean;
    dueDate?: string | Date | null;
    vendorName?: string;
    invoiceNumber?: string;
    notes?: string;
    taxAmount?: number;
    isTaxRecord?: boolean;
  },
  attachmentFile?: { originalFileName: string; mimeType: string; size: number; buffer: Buffer } | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw new ScopeHttpError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(expenseId);
  if (!expense) {
    throw new ScopeHttpError('Expense record not found.', 404);
  }

  await assertPropertyOwnership(user, expense.propertyId);

  if (input.propertyId && String(input.propertyId) !== String(expense.propertyId)) {
    await assertPropertyOwnership(user, input.propertyId);
    expense.propertyId = new mongoose.Types.ObjectId(input.propertyId);
  }

  if (input.categoryId) {
    if (!mongoose.Types.ObjectId.isValid(input.categoryId)) {
      throw new ScopeHttpError('Invalid category ID.', 400);
    }
    const category = await ExpenseCategory.findOne({ _id: input.categoryId, ownerId: expense.ownerId });
    if (!category) {
      throw new ScopeHttpError('Expense category not found.', 404);
    }
    expense.categoryId = category._id;
    expense.categoryNameSnapshot = category.name;
    if (input.isTaxRecord === undefined) {
      expense.isTaxRecord = isTaxCategoryName(category.name, category.slug);
    }
  }

  if (
    input.expenseSection &&
    ['staff_salary', 'service_provider', 'utility_bill', 'other'].includes(input.expenseSection)
  ) {
    expense.expenseSection = input.expenseSection;
  }

  if (input.title !== undefined) {
    const cleanTitle = input.title.trim();
    if (cleanTitle.length < 2) throw new ScopeHttpError('Expense title is too short.', 400);
    expense.title = cleanTitle;
  }
  if (input.description !== undefined) expense.description = input.description.trim();
  if (input.vendorName !== undefined) {
    const cleanVendor = input.vendorName.trim();
    if (cleanVendor.length < 2) throw new ScopeHttpError('Vendor name is required.', 400);
    expense.vendorName = cleanVendor;
  }
  if (input.invoiceNumber !== undefined) expense.invoiceNumber = input.invoiceNumber.trim();
  if (input.billingPeriod !== undefined) expense.billingPeriod = input.billingPeriod.trim();
  if (input.consumerAccountNumber !== undefined) {
    expense.consumerAccountNumber = input.consumerAccountNumber.trim();
  }
  if (input.isVariableAmount !== undefined) expense.isVariableAmount = Boolean(input.isVariableAmount);
  if (input.notes !== undefined) expense.notes = input.notes.trim();
  if (input.isTaxRecord !== undefined) expense.isTaxRecord = Boolean(input.isTaxRecord);
  if (input.taxAmount !== undefined) expense.taxAmount = roundMoney(Math.max(0, Number(input.taxAmount)));

  if (input.expenseDate !== undefined) {
    const d = new Date(input.expenseDate);
    if (Number.isNaN(d.getTime())) throw new ScopeHttpError('Invalid expense date.', 400);
    expense.expenseDate = d;
  }
  if (input.billDate !== undefined) {
    if (!input.billDate) {
      expense.billDate = undefined;
    } else {
      const bd = new Date(input.billDate);
      if (Number.isNaN(bd.getTime())) throw new ScopeHttpError('Invalid bill date.', 400);
      expense.billDate = bd;
    }
  }
  if (input.dueDate !== undefined) {
    if (!input.dueDate) {
      expense.dueDate = undefined;
    } else {
      const dd = new Date(input.dueDate);
      if (Number.isNaN(dd.getTime())) throw new ScopeHttpError('Invalid due date.', 400);
      expense.dueDate = dd;
    }
  }

  // Recompute paid & remaining strictly from CONFIRMED payment ledger
  const paidFromLedger = await sumConfirmedExpensePayments(expense._id);

  if (input.amount !== undefined) {
    const nextAmount = roundMoney(Number(input.amount));
    if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
      throw new ScopeHttpError('Amount must be greater than zero.', 400);
    }
    if (nextAmount < paidFromLedger) {
      throw new ScopeHttpError(
        `Amount cannot be less than already confirmed instalments (₹${paidFromLedger.toLocaleString('en-IN')}).`,
        400
      );
    }
    expense.amount = nextAmount;
  }

  expense.amountPaid = paidFromLedger;
  expense.remainingAmount = roundMoney(Math.max(0, expense.amount - paidFromLedger));
  expense.paymentStatus =
    paidFromLedger <= 0
      ? 'Pending'
      : expense.remainingAmount <= 0
      ? 'Paid'
      : 'Partially Paid';

  if (attachmentFile) {
    expense.attachment = await storeExpenseAttachment(user.userId, attachmentFile);
  }

  expense.updatedBy = new mongoose.Types.ObjectId(user.userId);
  expense.updatedByName = user.name || 'Owner';
  await expense.save();

  await logAudit({
    action: 'UPDATE_EXPENSE',
    module: 'Expense',
    recordId: String(expense._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      title: expense.title,
      amount: expense.amount,
      amountPaid: expense.amountPaid,
      remainingAmount: expense.remainingAmount,
      paymentStatus: expense.paymentStatus,
    },
  });

  return expense;
}

export async function archiveOrDeleteExpense(
  user: TokenPayload,
  expenseId: string,
  hardDelete: boolean = false
) {
  assertExpensePermission(user, 'delete');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw new ScopeHttpError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(expenseId);
  if (!expense) {
    throw new ScopeHttpError('Expense record not found.', 404);
  }

  await assertPropertyOwnership(user, expense.propertyId);

  const paymentsCount = await ExpensePayment.countDocuments({ expenseId: expense._id });

  if (hardDelete && paymentsCount === 0 && expense.paymentStatus === 'Pending') {
    await Expense.deleteOne({ _id: expense._id });
    await logAudit({
      action: 'DELETE_EXPENSE',
      module: 'Expense',
      recordId: String(expense._id),
      adminId: user.userId,
      adminName: user.name,
      previousValues: { title: expense.title, amount: expense.amount },
    });
    return { deleted: true, archived: false };
  }

  // Archive preserves payment history & audit trail safely
  expense.isArchived = true;
  expense.archivedAt = new Date();
  expense.archivedBy = new mongoose.Types.ObjectId(user.userId);
  expense.updatedBy = new mongoose.Types.ObjectId(user.userId);
  expense.updatedByName = user.name || 'Owner';
  await expense.save();

  await logAudit({
    action: 'ARCHIVE_EXPENSE',
    module: 'Expense',
    recordId: String(expense._id),
    adminId: user.userId,
    adminName: user.name,
    previousValues: { isArchived: false },
    newValues: { isArchived: true },
  });

  return { deleted: false, archived: true, expense };
}

export async function confirmRecurringGeneratedExpense(user: TokenPayload, expenseId: string) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  const expense = await Expense.findById(expenseId);
  if (!expense) throw new ScopeHttpError('Expense not found.', 404);
  await assertPropertyOwnership(user, expense.propertyId);

  expense.requiresConfirmation = false;
  expense.confirmedAt = new Date();
  expense.confirmedBy = new mongoose.Types.ObjectId(user.userId);
  expense.updatedBy = new mongoose.Types.ObjectId(user.userId);
  expense.updatedByName = user.name || 'Owner';
  await expense.save();

  return expense;
}

export async function recordExpensePayment(
  user: TokenPayload,
  expenseId: string,
  input: {
    amount: number;
    paymentMethod?: ExpensePaymentMethod;
    paymentReference?: string;
    paymentDate?: string | Date;
    notes?: string;
    idempotencyKey?: string;
  },
  proofFile?: { originalFileName: string; mimeType: string; size: number; buffer: Buffer } | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw new ScopeHttpError('Invalid expense ID.', 400);
  }

  const expense = await Expense.findById(expenseId);
  if (!expense || expense.isArchived) {
    throw new ScopeHttpError('Active expense record not found.', 404);
  }

  await assertPropertyOwnership(user, expense.propertyId);

  return recordConfirmedExpensePaymentInternal(user, expense, {
    ...input,
    proofFile,
  });
}

export async function createExpenseUpiIntent(
  user: TokenPayload,
  expenseId: string,
  input: {
    payeeUpiId: string;
    payeeName?: string;
    amount?: number;
    notes?: string;
  }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw new ScopeHttpError('Invalid expense ID.', 400);
  }
  const expense = await Expense.findById(expenseId);
  if (!expense || expense.isArchived) {
    throw new ScopeHttpError('Active expense record not found.', 404);
  }
  await assertPropertyOwnership(user, expense.propertyId);

  const amount =
    input.amount !== undefined && Number(input.amount) > 0
      ? roundMoney(Number(input.amount))
      : Number(expense.remainingAmount || expense.amount);

  return createPendingUpiPaymentInternal(user, expense, {
    payeeUpiId: input.payeeUpiId,
    payeeName: input.payeeName || expense.vendorName,
    amount,
    transactionNote: expense.title,
    notes: input.notes,
  });
}

export async function confirmExpensePayment(
  user: TokenPayload,
  paymentId: string,
  input: {
    action: 'confirm' | 'fail';
    paymentReference?: string;
    notes?: string;
  },
  proofFile?: { originalFileName: string; mimeType: string; size: number; buffer: Buffer } | null
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(paymentId)) {
    throw new ScopeHttpError('Invalid payment ID.', 400);
  }
  const payment = await ExpensePayment.findById(paymentId);
  if (!payment) throw new ScopeHttpError('Payment transaction not found.', 404);
  await assertPropertyOwnership(user, payment.propertyId);

  if (payment.paymentStatus === 'CONFIRMED') {
    const expense = await Expense.findById(payment.expenseId);
    return { payment, expense, idempotentReplay: true };
  }
  if (payment.paymentStatus !== 'PENDING') {
    throw new ScopeHttpError(
      `Cannot update a payment that is already ${payment.paymentStatus}.`,
      400
    );
  }

  if (input.action === 'fail') {
    payment.paymentStatus = 'FAILED';
    if (input.notes?.trim()) {
      payment.notes = [payment.notes, `Marked FAILED: ${input.notes.trim()}`]
        .filter(Boolean)
        .join(' · ');
    }
    await payment.save();
    const expense = await recomputeExpenseTotalsFromConfirmedPayments(payment.expenseId);
    await logAudit({
      action: 'FAIL_EXPENSE_UPI_PAYMENT',
      module: 'ExpensePayment',
      recordId: String(payment._id),
      adminId: user.userId,
      adminName: user.name,
      newValues: { paymentStatus: 'FAILED', reason: input.notes || '' },
    });
    return { payment, expense, idempotentReplay: false };
  }

  const ref = (input.paymentReference || '').trim();
  if (!ref && !proofFile) {
    throw new ScopeHttpError(
      'Please enter the UPI UTR / transaction reference or attach payment proof to confirm payment.',
      400
    );
  }

  const parentExpense = await Expense.findById(payment.expenseId);
  if (!parentExpense || parentExpense.isArchived) {
    throw new ScopeHttpError('Linked expense is not active.', 404);
  }

  const confirmedSoFar = await sumConfirmedExpensePayments(parentExpense._id);
  const remaining = roundMoney(Math.max(0, Number(parentExpense.amount || 0) - confirmedSoFar));
  if (Number(payment.amount) > remaining) {
    throw new ScopeHttpError(
      `Cannot confirm ₹${payment.amount} because only ₹${remaining} remains unpaid on this expense.`,
      400
    );
  }

  if (proofFile) {
    payment.proofAttachment = await storeExpenseAttachment(
      user.userId,
      proofFile,
      'expense_proofs'
    );
  }
  payment.paymentStatus = 'CONFIRMED';
  if (ref) payment.paymentReference = ref;
  if (input.notes?.trim()) {
    payment.notes = [payment.notes, input.notes.trim()].filter(Boolean).join(' · ');
  }
  payment.confirmedBy = new mongoose.Types.ObjectId(user.userId);
  payment.confirmedByName = user.name || 'Owner';
  payment.confirmedAt = new Date();
  await payment.save();

  const updatedExpense = await recomputeExpenseTotalsFromConfirmedPayments(parentExpense._id);

  await logAudit({
    action: 'CONFIRM_EXPENSE_UPI_PAYMENT',
    module: 'ExpensePayment',
    recordId: String(payment._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      paymentStatus: 'CONFIRMED',
      paymentReference: payment.paymentReference,
      amountPaid: updatedExpense.amountPaid,
      remainingAmount: updatedExpense.remainingAmount,
    },
  });

  return { payment, expense: updatedExpense, idempotentReplay: false };
}

export async function correctExpensePayment(
  user: TokenPayload,
  paymentId: string,
  input: {
    amount?: number;
    paymentMethod?: ExpensePaymentMethod;
    paymentReference?: string;
    paymentStatus?: ExpensePaymentRecordStatus;
    reason: string;
  }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(paymentId)) {
    throw new ScopeHttpError('Invalid payment ID.', 400);
  }
  const cleanReason = (input.reason || '').trim();
  if (cleanReason.length < 3) {
    throw new ScopeHttpError('A reason (at least 3 characters) is required for audited payment corrections.', 400);
  }

  const payment = await ExpensePayment.findById(paymentId);
  if (!payment) throw new ScopeHttpError('Payment transaction not found.', 404);
  await assertPropertyOwnership(user, payment.propertyId);

  const parentExpense = await Expense.findById(payment.expenseId);
  if (!parentExpense) throw new ScopeHttpError('Linked expense not found.', 404);

  const prevAmount = Number(payment.amount || 0);
  const prevMethod = payment.paymentMethod;
  const prevRef = payment.paymentReference || '';

  const nextAmount =
    input.amount !== undefined ? roundMoney(Number(input.amount)) : prevAmount;
  if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
    throw new ScopeHttpError('Corrected amount must be greater than zero.', 400);
  }

  const nextMethod: ExpensePaymentMethod =
    input.paymentMethod && ALLOWED_PAYMENT_METHODS.includes(input.paymentMethod)
      ? input.paymentMethod
      : prevMethod;

  const nextRef =
    input.paymentReference !== undefined ? input.paymentReference.trim() : prevRef;

  const nextStatus: ExpensePaymentRecordStatus =
    input.paymentStatus &&
    ['PENDING', 'CONFIRMED', 'FAILED', 'REVERSED'].includes(input.paymentStatus)
      ? input.paymentStatus
      : payment.paymentStatus;

  // Ensure new confirmed total does not exceed parent expense total
  if (nextStatus === 'CONFIRMED') {
    const otherConfirmed = await ExpensePayment.find({
      expenseId: parentExpense._id,
      _id: { $ne: payment._id },
      paymentStatus: { $nin: ['PENDING', 'FAILED', 'REVERSED'] },
    }).select('amount');
    const otherTotal = roundMoney(
      otherConfirmed.reduce((s, p) => s + Number(p.amount || 0), 0)
    );
    if (roundMoney(otherTotal + nextAmount) > Number(parentExpense.amount || 0)) {
      throw new ScopeHttpError(
        `Total confirmed payments cannot exceed expense amount (₹${Number(parentExpense.amount).toLocaleString('en-IN')}).`,
        400
      );
    }
  }

  payment.correctionHistory.push({
    previousAmount: prevAmount,
    newAmount: nextAmount,
    previousMethod: prevMethod,
    newMethod: nextMethod,
    previousReference: prevRef,
    newReference: nextRef,
    reason: cleanReason,
    correctedBy: new mongoose.Types.ObjectId(user.userId),
    correctedByName: user.name || 'Owner',
    correctedAt: new Date(),
  });

  payment.amount = nextAmount;
  payment.paymentMethod = nextMethod;
  payment.paymentReference = nextRef;
  payment.paymentStatus = nextStatus;
  await payment.save();

  const updatedExpense = await recomputeExpenseTotalsFromConfirmedPayments(parentExpense._id);

  await logAudit({
    action: 'CORRECT_EXPENSE_PAYMENT',
    module: 'ExpensePayment',
    recordId: String(payment._id),
    adminId: user.userId,
    adminName: user.name,
    previousValues: { amount: prevAmount, paymentMethod: prevMethod, paymentReference: prevRef },
    newValues: {
      amount: nextAmount,
      paymentMethod: nextMethod,
      paymentReference: nextRef,
      paymentStatus: nextStatus,
      reason: cleanReason,
    },
  });

  return { payment, expense: updatedExpense };
}

export async function listUnifiedPaymentHistory(
  user: TokenPayload,
  filters: {
    propertyId?: string;
    month?: string;
    year?: string;
    startDate?: string;
    endDate?: string;
    categoryId?: string;
    paymentMethod?: string;
    paymentStatus?: string;
    expenseSection?: string;
    page?: number;
    limit?: number;
  }
) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, filters.propertyId || undefined);
  const query: any = {};
  if (propertyIds !== undefined) query.propertyId = { $in: propertyIds };

  const dateRange = buildExpenseDateFilter(filters);
  if (dateRange) query.paymentDate = dateRange;

  if (
    filters.paymentMethod &&
    ALLOWED_PAYMENT_METHODS.includes(filters.paymentMethod as ExpensePaymentMethod)
  ) {
    query.paymentMethod = filters.paymentMethod;
  }

  if (
    filters.paymentStatus &&
    ['PENDING', 'CONFIRMED', 'FAILED', 'REVERSED'].includes(filters.paymentStatus)
  ) {
    query.paymentStatus = filters.paymentStatus;
  }

  if (
    filters.expenseSection &&
    ['staff_salary', 'service_provider', 'utility_bill', 'other'].includes(filters.expenseSection)
  ) {
    query.expenseSection = filters.expenseSection;
  }

  // Restrict salary payments for staff without explicit payroll permission
  if (user.role === 'staff') {
    const perms = Array.isArray(user.permissions) ? user.permissions : [];
    const canSeeSalaries =
      perms.includes('all') ||
      perms.includes('finance') ||
      perms.includes('expenses:manage') ||
      perms.includes('expenses:salaries') ||
      perms.includes('salaries');
    if (!canSeeSalaries) {
      query.expenseSection = { $ne: 'staff_salary' };
    }
  }

  if (filters.categoryId && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    const matchingExpenses = await Expense.find({
      ...(propertyIds !== undefined ? { propertyId: { $in: propertyIds } } : {}),
      categoryId: new mongoose.Types.ObjectId(filters.categoryId),
    }).select('_id');
    query.expenseId = { $in: matchingExpenses.map((e: any) => e._id) };
  }

  const page = Math.max(1, Number(filters.page || 1));
  const limit = Math.min(100, Math.max(1, Number(filters.limit || 30)));
  const skip = (page - 1) * limit;

  const [payments, total, confirmedSummaryAgg] = await Promise.all([
    ExpensePayment.find(query)
      .populate('propertyId', 'name')
      .populate('expenseId', 'title vendorName categoryNameSnapshot expenseSection amount amountPaid remainingAmount paymentStatus')
      .sort({ paymentDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    ExpensePayment.countDocuments(query),
    ExpensePayment.aggregate([
      { $match: query },
      {
        $group: {
          _id: '$paymentStatus',
          totalAmount: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  let totalConfirmedAmount = 0;
  let totalPendingUpiAmount = 0;
  let pendingUpiCount = 0;
  for (const row of confirmedSummaryAgg as any[]) {
    if (!row._id || row._id === 'CONFIRMED') {
      totalConfirmedAmount = roundMoney(totalConfirmedAmount + Number(row.totalAmount || 0));
    } else if (row._id === 'PENDING') {
      totalPendingUpiAmount = roundMoney(totalPendingUpiAmount + Number(row.totalAmount || 0));
      pendingUpiCount += Number(row.count || 0);
    }
  }

  return {
    payments,
    summary: {
      totalConfirmedAmount,
      totalPendingUpiAmount,
      pendingUpiCount,
    },
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getExpensePaymentsHistory(user: TokenPayload, expenseId: string) {
  assertExpensePermission(user, 'view');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw new ScopeHttpError('Invalid expense ID.', 400);
  }
  const expense = await Expense.findById(expenseId);
  if (!expense) {
    throw new ScopeHttpError('Expense record not found.', 404);
  }
  await assertPropertyOwnership(user, expense.propertyId);

  const payments = await ExpensePayment.find({ expenseId: expense._id })
    .sort({ paymentDate: -1, createdAt: -1 })
    .lean();

  return {
    expenseId: String(expense._id),
    originalAmount: expense.amount,
    amountPaid: expense.amountPaid,
    remainingAmount: expense.remainingAmount,
    paymentStatus: expense.paymentStatus,
    payments,
  };
}

// =========================================================================
// RECURRING EXPENSES, REMINDERS & IDEMPOTENT PERIOD ENGINE
// =========================================================================

function getPeriodKeyForDate(date: Date, frequency: RecurringFrequency): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  if (frequency === 'Daily' || frequency === 'Custom') return `${y}-${m}-${d}`;
  if (frequency === 'Monthly') return `${y}-${m}`;
  if (frequency === 'Yearly') return `${y}`;

  // ISO week number for Weekly
  const temp = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = temp.getUTCDay() || 7;
  temp.setUTCDate(temp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(temp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((temp.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${temp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function advanceNextRunDate(
  current: Date,
  frequency: RecurringFrequency,
  customIntervalDays?: number,
  dueDay?: number
): Date {
  const next = new Date(current.getTime());
  if (frequency === 'Daily') {
    next.setUTCDate(next.getUTCDate() + 1);
  } else if (frequency === 'Weekly') {
    next.setUTCDate(next.getUTCDate() + 7);
  } else if (frequency === 'Custom') {
    next.setUTCDate(next.getUTCDate() + Math.max(1, Math.min(365, Number(customIntervalDays || 30))));
  } else if (frequency === 'Monthly') {
    next.setUTCMonth(next.getUTCMonth() + 1);
    if (dueDay && dueDay >= 1 && dueDay <= 31) {
      const daysInMonth = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
      next.setUTCDate(Math.min(dueDay, daysInMonth));
    }
  } else {
    next.setUTCFullYear(next.getUTCFullYear() + 1);
  }
  return next;
}

export async function listRecurringExpenses(user: TokenPayload, propertyId?: string) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, propertyId || undefined);
  const query: any = {};
  if (propertyIds !== undefined) query.propertyId = { $in: propertyIds };

  return RecurringExpense.find(query)
    .populate('propertyId', 'name')
    .populate('categoryId', 'name slug')
    .populate('staffProfileId', 'fullName roleTitle')
    .populate('serviceProviderId', 'providerName serviceCategoryName')
    .sort({ status: 1, nextRunDate: 1 })
    .lean();
}

export async function createRecurringExpense(
  user: TokenPayload,
  input: {
    propertyId: string;
    categoryId: string;
    targetType?: ExpenseSection;
    staffProfileId?: string;
    serviceProviderId?: string;
    title: string;
    description?: string;
    amount: number;
    isVariableAmount?: boolean;
    autoGenerateExpense?: boolean;
    vendorName: string;
    frequency: RecurringFrequency;
    customIntervalDays?: number;
    dueDay?: number;
    startDate: string | Date;
    endDate?: string | Date | null;
    dueDaysAfterGeneration?: number;
    reminderDaysBefore?: number;
    defaultPaymentMethod?: ExpensePaymentMethod;
    creationMode?: RecurringCreationMode;
    notes?: string;
  }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  await assertPropertyOwnership(user, input.propertyId);
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(user, input.propertyId);
  await ensureDefaultExpenseCategories(user, input.propertyId);

  if (!mongoose.Types.ObjectId.isValid(input.categoryId)) {
    throw new ScopeHttpError('Invalid expense category.', 400);
  }
  const category = await ExpenseCategory.findOne({ _id: input.categoryId, ownerId });
  if (!category) {
    throw new ScopeHttpError('Expense category not found.', 404);
  }

  const isVariableAmount = Boolean(input.isVariableAmount);
  const amount = roundMoney(Number(input.amount || 0));
  if (!isVariableAmount && (!Number.isFinite(amount) || amount <= 0)) {
    throw new ScopeHttpError('Recurring amount must be greater than zero for fixed bills.', 400);
  }

  const startDate = new Date(input.startDate);
  if (Number.isNaN(startDate.getTime())) {
    throw new ScopeHttpError('Valid start date is required.', 400);
  }

  let endDate: Date | undefined;
  if (input.endDate) {
    const parsedEnd = new Date(input.endDate);
    if (Number.isNaN(parsedEnd.getTime())) throw new ScopeHttpError('Invalid end date.', 400);
    endDate = parsedEnd;
  }

  if (!['Daily', 'Weekly', 'Monthly', 'Yearly', 'Custom'].includes(input.frequency)) {
    throw new ScopeHttpError('Frequency must be Daily, Weekly, Monthly, Yearly, or Custom.', 400);
  }

  const rule = await RecurringExpense.create({
    organizationId,
    ownerId,
    propertyId: new mongoose.Types.ObjectId(input.propertyId),
    categoryId: category._id,
    categoryNameSnapshot: category.name,
    targetType:
      input.targetType &&
      ['staff_salary', 'service_provider', 'utility_bill', 'other'].includes(input.targetType)
        ? input.targetType
        : category.categoryScope === 'utility_bill'
        ? 'utility_bill'
        : category.categoryScope === 'service_provider'
        ? 'service_provider'
        : category.categoryScope === 'salary'
        ? 'staff_salary'
        : 'other',
    staffProfileId:
      input.staffProfileId && mongoose.Types.ObjectId.isValid(input.staffProfileId)
        ? new mongoose.Types.ObjectId(input.staffProfileId)
        : undefined,
    serviceProviderId:
      input.serviceProviderId && mongoose.Types.ObjectId.isValid(input.serviceProviderId)
        ? new mongoose.Types.ObjectId(input.serviceProviderId)
        : undefined,
    title: input.title.trim(),
    description: (input.description || '').trim(),
    amount: Math.max(0, amount),
    isVariableAmount,
    autoGenerateExpense:
      typeof input.autoGenerateExpense === 'boolean'
        ? input.autoGenerateExpense
        : !isVariableAmount,
    vendorName: input.vendorName.trim(),
    frequency: input.frequency,
    customIntervalDays:
      input.frequency === 'Custom'
        ? Math.max(1, Math.min(365, Number(input.customIntervalDays || 30)))
        : undefined,
    dueDay: input.dueDay ? Math.max(1, Math.min(31, Number(input.dueDay))) : undefined,
    startDate,
    endDate,
    nextRunDate: startDate,
    dueDaysAfterGeneration: Math.max(0, Math.min(90, Number(input.dueDaysAfterGeneration ?? 7))),
    reminderDaysBefore: Math.max(0, Math.min(30, Number(input.reminderDaysBefore ?? 3))),
    defaultPaymentMethod:
      input.defaultPaymentMethod && ALLOWED_PAYMENT_METHODS.includes(input.defaultPaymentMethod)
        ? input.defaultPaymentMethod
        : 'Bank Transfer',
    creationMode: input.creationMode === 'RequireConfirmation' ? 'RequireConfirmation' : 'Pending',
    status: 'Active',
    notes: (input.notes || '').trim(),
    createdBy: new mongoose.Types.ObjectId(user.userId),
    createdByName: user.name || 'Owner',
  });

  await logAudit({
    action: 'CREATE_RECURRING_EXPENSE',
    module: 'RecurringExpense',
    recordId: String(rule._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      title: rule.title,
      frequency: rule.frequency,
      amount: rule.amount,
      isVariableAmount: rule.isVariableAmount,
    },
  });

  // Immediately generate if startDate is today or earlier
  await processRecurringExpensesAndDueAlerts({ propertyIds: [rule.propertyId] });

  return RecurringExpense.findById(rule._id)
    .populate('propertyId', 'name')
    .populate('categoryId', 'name slug')
    .lean();
}

export async function updateRecurringExpense(
  user: TokenPayload,
  recurringId: string,
  input: {
    title?: string;
    description?: string;
    amount?: number;
    isVariableAmount?: boolean;
    autoGenerateExpense?: boolean;
    vendorName?: string;
    frequency?: RecurringFrequency;
    customIntervalDays?: number;
    dueDay?: number | null;
    categoryId?: string;
    dueDaysAfterGeneration?: number;
    reminderDaysBefore?: number;
    creationMode?: RecurringCreationMode;
    status?: RecurringStatus;
    endDate?: string | Date | null;
    notes?: string;
  }
) {
  assertExpensePermission(user, 'manage');
  await connectDB();

  if (!mongoose.Types.ObjectId.isValid(recurringId)) {
    throw new ScopeHttpError('Invalid recurring expense ID.', 400);
  }
  const rule = await RecurringExpense.findById(recurringId);
  if (!rule) throw new ScopeHttpError('Recurring expense rule not found.', 404);
  await assertPropertyOwnership(user, rule.propertyId);

  if (input.title !== undefined) rule.title = input.title.trim();
  if (input.description !== undefined) rule.description = input.description.trim();
  if (input.vendorName !== undefined) rule.vendorName = input.vendorName.trim();
  if (input.isVariableAmount !== undefined) rule.isVariableAmount = Boolean(input.isVariableAmount);
  if (input.autoGenerateExpense !== undefined) {
    rule.autoGenerateExpense = Boolean(input.autoGenerateExpense);
  }
  if (input.amount !== undefined) {
    const amt = roundMoney(Number(input.amount));
    if (!rule.isVariableAmount && (!Number.isFinite(amt) || amt <= 0)) {
      throw new ScopeHttpError('Amount must be > 0 for fixed recurring rules.', 400);
    }
    rule.amount = Math.max(0, amt);
  }
  if (
    input.frequency &&
    ['Daily', 'Weekly', 'Monthly', 'Yearly', 'Custom'].includes(input.frequency)
  ) {
    rule.frequency = input.frequency;
  }
  if (input.customIntervalDays !== undefined) {
    rule.customIntervalDays = Math.max(1, Math.min(365, Number(input.customIntervalDays)));
  }
  if (input.dueDay !== undefined) {
    rule.dueDay = input.dueDay ? Math.max(1, Math.min(31, Number(input.dueDay))) : undefined;
  }
  if (input.categoryId && mongoose.Types.ObjectId.isValid(input.categoryId)) {
    const cat = await ExpenseCategory.findOne({ _id: input.categoryId, ownerId: rule.ownerId });
    if (cat) {
      rule.categoryId = cat._id;
      rule.categoryNameSnapshot = cat.name;
    }
  }
  if (input.dueDaysAfterGeneration !== undefined) {
    rule.dueDaysAfterGeneration = Math.max(0, Math.min(90, Number(input.dueDaysAfterGeneration)));
  }
  if (input.reminderDaysBefore !== undefined) {
    rule.reminderDaysBefore = Math.max(0, Math.min(30, Number(input.reminderDaysBefore)));
  }
  if (input.creationMode && ['Pending', 'RequireConfirmation'].includes(input.creationMode)) {
    rule.creationMode = input.creationMode;
  }
  if (input.status && ['Active', 'Paused', 'Stopped'].includes(input.status)) {
    rule.status = input.status;
  }
  if (input.endDate !== undefined) {
    rule.endDate = input.endDate ? new Date(input.endDate) : undefined;
  }
  if (input.notes !== undefined) rule.notes = input.notes.trim();

  rule.updatedBy = new mongoose.Types.ObjectId(user.userId);
  rule.updatedByName = user.name || 'Owner';
  await rule.save();

  return rule;
}

async function logAndNotifyExpenseEvent(params: {
  ownerId: any;
  propertyId?: any;
  organizationId?: any;
  expenseId?: any;
  recurringExpenseId?: any;
  notificationType: ExpenseNotificationType;
  referenceKey: string;
  monthKey: string;
  title: string;
  message: string;
  inAppEnabled?: boolean;
}) {
  const existingLog = await ExpenseNotificationLog.exists({ referenceKey: params.referenceKey });
  if (existingLog) return false;

  try {
    await ExpenseNotificationLog.create({
      ownerId: params.ownerId,
      organizationId: params.organizationId,
      propertyId: params.propertyId,
      expenseId: params.expenseId,
      recurringExpenseId: params.recurringExpenseId,
      notificationType: params.notificationType,
      referenceKey: params.referenceKey,
      monthKey: params.monthKey,
      title: params.title,
      message: params.message,
      channel: 'IN_APP',
      sentAt: new Date(),
    });
  } catch (err: any) {
    if (err?.code === 11000) return false;
    throw err;
  }

  if (params.inAppEnabled !== false && params.propertyId) {
    await createDeduplicatedExpenseNotification({
      propertyId: params.propertyId,
      organizationId: params.organizationId,
      title: params.title,
      message: params.message,
      referenceId: params.referenceKey,
    });
  }

  return true;
}

export async function processRecurringExpensesAndDueAlerts(options?: {
  propertyIds?: mongoose.Types.ObjectId[];
  now?: Date;
  forceMonthEndSummary?: boolean;
}) {
  await connectDB();
  const now = options?.now ? new Date(options.now) : new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const todayEnd = new Date(todayStart.getTime() + 86400000 - 1);
  const todayKey = todayStart.toISOString().slice(0, 10);
  const monthKey = todayKey.slice(0, 7);

  const scopeFilter: any = {};
  if (options?.propertyIds !== undefined) {
    scopeFilter.propertyId = { $in: options.propertyIds };
  }

  const allSettings = await ExpenseSettings.find({}).lean();
  const settingsMap = new Map<string, any>();
  for (const s of allSettings as any[]) {
    const key = `${String(s.ownerId)}:${s.propertyId ? String(s.propertyId) : 'default'}`;
    settingsMap.set(key, s);
  }
  const getSettingsFor = (ownerId: any, propertyId?: any) => {
    const propSet = propertyId ? settingsMap.get(`${String(ownerId)}:${String(propertyId)}`) : null;
    const ownerDefault = settingsMap.get(`${String(ownerId)}:default`);
    return (
      propSet ||
      ownerDefault || {
        remindDaysBeforeSalary: 2,
        remindDaysBeforeBill: 3,
        notifyOnDueDate: true,
        notifyOnOverdue: true,
        notifyOnRecurring: true,
        sendMonthEndSummary: true,
        channels: { inApp: true, email: false, push: false },
      }
    );
  };

  const summary = {
    generatedRecurringCount: 0,
    variableBillReminders: 0,
    upcomingDueAlerts: 0,
    salaryDueReminders: 0,
    overdueAlerts: 0,
    partialBalanceAlerts: 0,
    monthEndSummariesSent: 0,
  };

  // 1. Process Active Recurring Expense rules whose nextRunDate <= todayEnd
  const activeRules = await RecurringExpense.find({
    ...scopeFilter,
    status: 'Active',
    nextRunDate: { $lte: todayEnd },
  });

  for (const rule of activeRules) {
    const cfg = getSettingsFor(rule.ownerId, rule.propertyId);
    const inAppEnabled = cfg.channels?.inApp !== false;
    let guard = 0;

    while (rule.nextRunDate <= todayEnd && guard < 12) {
      guard += 1;
      if (rule.endDate && rule.nextRunDate > rule.endDate) {
        rule.status = 'Stopped';
        break;
      }

      const periodKey = getPeriodKeyForDate(rule.nextRunDate, rule.frequency);
      const dueDate = new Date(rule.nextRunDate.getTime());
      dueDate.setUTCDate(dueDate.getUTCDate() + (rule.dueDaysAfterGeneration || 7));

      // Variable bills (e.g. Electricity/Water) or rules with autoGenerateExpense=false notify instead of fabricating a fixed amount
      if (rule.isVariableAmount || rule.autoGenerateExpense === false) {
        const sent = await logAndNotifyExpenseEvent({
          ownerId: rule.ownerId,
          propertyId: rule.propertyId,
          organizationId: rule.organizationId,
          recurringExpenseId: rule._id,
          notificationType: 'VARIABLE_BILL_REMINDER',
          referenceKey: `exp_var_reminder:${rule._id}:${periodKey}`,
          monthKey,
          title: `Enter ${rule.categoryNameSnapshot} Bill: ${rule.title}`,
          message: `Variable bill reminder for ${rule.vendorName} (${periodKey}). Enter the actual meter/invoice amount when received (expected ~₹${Number(rule.amount || 0).toLocaleString('en-IN')}).`,
          inAppEnabled: cfg.notifyOnRecurring !== false && inAppEnabled,
        });
        if (sent) summary.variableBillReminders += 1;
      } else {
        const exists = await Expense.findOne({
          recurringExpenseId: rule._id,
          recurringPeriodKey: periodKey,
        }).select('_id');

        if (!exists) {
          try {
            const cat = await ExpenseCategory.findById(rule.categoryId).select('name slug');
            const createdExpense = await Expense.create({
              organizationId: rule.organizationId,
              ownerId: rule.ownerId,
              propertyId: rule.propertyId,
              categoryId: rule.categoryId,
              categoryNameSnapshot: cat?.name || rule.categoryNameSnapshot,
              expenseSection: rule.targetType || 'other',
              staffProfileId: rule.staffProfileId,
              serviceProviderId: rule.serviceProviderId,
              title: rule.title,
              description: rule.description,
              amount: Math.max(0.01, rule.amount),
              amountPaid: 0,
              remainingAmount: Math.max(0.01, rule.amount),
              paymentStatus: 'Pending',
              expenseDate: new Date(rule.nextRunDate.getTime()),
              dueDate,
              billingPeriod: periodKey,
              vendorName: rule.vendorName,
              isTaxRecord: isTaxCategoryName(rule.categoryNameSnapshot, cat?.slug),
              notes: rule.notes
                ? `[Recurring ${rule.frequency}] ${rule.notes}`
                : `Generated from ${rule.frequency} recurring schedule`,
              recurringExpenseId: rule._id,
              recurringPeriodKey: periodKey,
              requiresConfirmation: rule.creationMode === 'RequireConfirmation',
              isArchived: false,
              createdBy: rule.createdBy,
              createdByName: rule.createdByName || 'Recurring Scheduler',
            });

            summary.generatedRecurringCount += 1;
            await logAndNotifyExpenseEvent({
              ownerId: rule.ownerId,
              propertyId: rule.propertyId,
              organizationId: rule.organizationId,
              expenseId: createdExpense._id,
              recurringExpenseId: rule._id,
              notificationType: 'RECURRING_GENERATED',
              referenceKey: `exp_recurring:${createdExpense._id}:${periodKey}`,
              monthKey,
              title:
                rule.creationMode === 'RequireConfirmation'
                  ? `Recurring Expense Needs Confirmation: ${rule.title}`
                  : `Recurring Expense Generated: ${rule.title}`,
              message: `${rule.frequency} expense of ₹${rule.amount.toLocaleString('en-IN')} (${rule.vendorName}) for ${periodKey} has been created.`,
              inAppEnabled: cfg.notifyOnRecurring !== false && inAppEnabled,
            });
          } catch (err: any) {
            if (err?.code !== 11000) throw err;
          }
        }
      }

      rule.lastGeneratedAt = now;
      rule.lastGeneratedPeriodKey = periodKey;
      rule.nextRunDate = advanceNextRunDate(
        rule.nextRunDate,
        rule.frequency,
        rule.customIntervalDays,
        rule.dueDay
      );
      if (rule.endDate && rule.nextRunDate > rule.endDate) {
        rule.status = 'Stopped';
      }
    }

    await rule.save();
  }

  // 2. Due-date, Overdue, Upcoming Bill, and Partially Paid reminders (deduplicated)
  const openExpenses = await Expense.find({
    ...scopeFilter,
    isArchived: false,
    paymentStatus: { $in: ['Pending', 'Partially Paid'] },
  })
    .populate('propertyId', 'name')
    .limit(300);

  for (const exp of openExpenses as any[]) {
    const propName = exp.propertyId?.name || 'PG Property';
    const propId = exp.propertyId?._id || exp.propertyId;
    const cfg = getSettingsFor(exp.ownerId, propId);
    const inAppEnabled = cfg.channels?.inApp !== false;

    if (exp.dueDate) {
      const due = new Date(exp.dueDate);
      const dueKey = due.toISOString().slice(0, 10);
      const daysAhead =
        exp.expenseSection === 'staff_salary'
          ? Number(cfg.remindDaysBeforeSalary ?? 2)
          : Number(cfg.remindDaysBeforeBill ?? 3);
      const aheadBoundary = new Date(todayEnd.getTime() + daysAhead * 86400000);

      if (due < todayStart && cfg.notifyOnOverdue !== false) {
        const sent = await logAndNotifyExpenseEvent({
          ownerId: exp.ownerId,
          propertyId: propId,
          organizationId: exp.organizationId,
          expenseId: exp._id,
          notificationType: 'OVERDUE',
          referenceKey: `exp_overdue:${exp._id}:${todayKey}`,
          monthKey,
          title: `Overdue Expense: ${exp.title}`,
          message: `₹${Number(exp.remainingAmount).toLocaleString('en-IN')} remaining for "${exp.title}" (${propName}) was due on ${dueKey}.`,
          inAppEnabled,
        });
        if (sent) summary.overdueAlerts += 1;
      } else if (dueKey === todayKey && cfg.notifyOnDueDate !== false) {
        const sent = await logAndNotifyExpenseEvent({
          ownerId: exp.ownerId,
          propertyId: propId,
          organizationId: exp.organizationId,
          expenseId: exp._id,
          notificationType: 'DUE_TODAY',
          referenceKey: `exp_due_today:${exp._id}:${dueKey}`,
          monthKey,
          title: `Payment Due Today: ${exp.title}`,
          message: `₹${Number(exp.remainingAmount).toLocaleString('en-IN')} for "${exp.title}" (${propName}) is due today.`,
          inAppEnabled,
        });
        if (sent) summary.upcomingDueAlerts += 1;
      } else if (due > todayStart && due <= aheadBoundary && daysAhead > 0) {
        const sent = await logAndNotifyExpenseEvent({
          ownerId: exp.ownerId,
          propertyId: propId,
          organizationId: exp.organizationId,
          expenseId: exp._id,
          notificationType: exp.expenseSection === 'staff_salary' ? 'SALARY_UPCOMING' : 'BILL_UPCOMING',
          referenceKey: `exp_upcoming:${exp._id}:${dueKey}`,
          monthKey,
          title: `Upcoming Payment Due: ${exp.title}`,
          message: `₹${Number(exp.remainingAmount).toLocaleString('en-IN')} for "${exp.title}" (${propName}) is due on ${dueKey}.`,
          inAppEnabled,
        });
        if (sent) summary.upcomingDueAlerts += 1;
      }
    }

    if (exp.paymentStatus === 'Partially Paid' && Number(exp.remainingAmount) > 0) {
      const sent = await logAndNotifyExpenseEvent({
        ownerId: exp.ownerId,
        propertyId: propId,
        organizationId: exp.organizationId,
        expenseId: exp._id,
        notificationType: 'PARTIAL_BALANCE',
        referenceKey: `exp_partial:${exp._id}:${todayKey}`,
        monthKey,
        title: `Partial Payment Balance Pending: ${exp.title}`,
        message: `₹${Number(exp.amountPaid).toLocaleString('en-IN')} paid of ₹${Number(exp.amount).toLocaleString('en-IN')}. Remaining balance ₹${Number(exp.remainingAmount).toLocaleString('en-IN')} (${propName}).`,
        inAppEnabled,
      });
      if (sent) summary.partialBalanceAlerts += 1;
    }
  }

  // 3. Proactive salary date reminders for active staff without generated/paid month ledger
  const activeStaff = await PGStaffProfile.find({ ...scopeFilter, isActive: true })
    .populate('propertyId', 'name')
    .lean();

  for (const st of activeStaff as any[]) {
    const propId = st.propertyId?._id || st.propertyId;
    const cfg = getSettingsFor(st.ownerId, propId);
    const daysBefore = Number(cfg.remindDaysBeforeSalary ?? 2);
    const dueDay = Math.min(28, Number(st.salaryDueDay || 5));
    const salaryDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), dueDay, 0, 0, 0)
    );
    const diffDays = Math.ceil((salaryDate.getTime() - todayStart.getTime()) / 86400000);
    if (diffDays >= 0 && diffDays <= daysBefore) {
      const existingLedger = await Expense.findOne({
        staffProfileId: st._id,
        salaryMonth: monthKey,
        isArchived: false,
      }).select('paymentStatus');
      if (existingLedger?.paymentStatus === 'Paid') continue;

      const sent = await logAndNotifyExpenseEvent({
        ownerId: st.ownerId,
        propertyId: propId,
        organizationId: st.organizationId,
        notificationType: 'SALARY_UPCOMING',
        referenceKey: `salary_remind:${st._id}:${monthKey}`,
        monthKey,
        title: `Upcoming Staff Salary: ${st.fullName} (${st.roleTitle})`,
        message: `Salary of ₹${Number(st.monthlySalary || 0).toLocaleString('en-IN')} for ${st.fullName} (${st.propertyId?.name || 'PG'}) is due on day ${dueDay} of ${monthKey}.`,
        inAppEnabled: cfg.channels?.inApp !== false,
      });
      if (sent) summary.salaryDueReminders += 1;
    }
  }

  // 4. Month-end complete expense summary (runs on last day of month or when explicitly requested)
  const lastDayOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  if (now.getUTCDate() === lastDayOfMonth || options?.forceMonthEndSummary) {
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));

    const monthExps = await Expense.find({
      ...scopeFilter,
      isArchived: false,
      expenseDate: { $gte: monthStart, $lte: monthEnd },
    }).lean();

    const byOwner = new Map<string, any[]>();
    for (const e of monthExps as any[]) {
      const k = String(e.ownerId);
      const arr = byOwner.get(k) || [];
      arr.push(e);
      byOwner.set(k, arr);
    }

    for (const [ownerIdStr, ownerExps] of byOwner.entries()) {
      const cfg = getSettingsFor(ownerIdStr);
      if (cfg.sendMonthEndSummary === false) continue;

      let total = 0;
      let paid = 0;
      let pending = 0;
      let overdue = 0;
      let upcoming = 0;
      let staffTotal = 0;
      let providerTotal = 0;
      let utilityTotal = 0;
      let otherTotal = 0;

      for (const e of ownerExps) {
        const amt = Number(e.amount || 0);
        const amtPaid = Number(e.amountPaid || 0);
        const rem = Number(e.remainingAmount || 0);
        total = roundMoney(total + amt);
        paid = roundMoney(paid + amtPaid);
        pending = roundMoney(pending + rem);

        if (e.expenseSection === 'staff_salary') staffTotal = roundMoney(staffTotal + amt);
        else if (e.expenseSection === 'service_provider') providerTotal = roundMoney(providerTotal + amt);
        else if (e.expenseSection === 'utility_bill') utilityTotal = roundMoney(utilityTotal + amt);
        else otherTotal = roundMoney(otherTotal + amt);

        if (rem > 0 && e.dueDate) {
          const dd = new Date(e.dueDate);
          if (dd < todayStart) overdue = roundMoney(overdue + rem);
          else upcoming = roundMoney(upcoming + rem);
        }
      }

      const firstProp = ownerExps[0]?.propertyId;
      const firstOrg = ownerExps[0]?.organizationId;

      const sent = await logAndNotifyExpenseEvent({
        ownerId: new mongoose.Types.ObjectId(ownerIdStr),
        propertyId: firstProp,
        organizationId: firstOrg,
        notificationType: 'MONTH_END_SUMMARY',
        referenceKey: `month_summary:${ownerIdStr}:${monthKey}`,
        monthKey,
        title: `Month-End Expense Summary (${monthKey})`,
        message: `Total: ₹${total.toLocaleString('en-IN')} (Paid ₹${paid.toLocaleString('en-IN')}, Pending ₹${pending.toLocaleString('en-IN')}, Overdue ₹${overdue.toLocaleString('en-IN')}, Upcoming ₹${upcoming.toLocaleString('en-IN')}). Breakdown — Salaries: ₹${staffTotal.toLocaleString('en-IN')}, Providers: ₹${providerTotal.toLocaleString('en-IN')}, Utilities: ₹${utilityTotal.toLocaleString('en-IN')}, Other: ₹${otherTotal.toLocaleString('en-IN')}.`,
        inAppEnabled: cfg.channels?.inApp !== false,
      });
      if (sent) summary.monthEndSummariesSent += 1;
    }
  }

  return summary;
}

// =========================================================================
// DASHBOARD ANALYTICS, FINANCIAL OVERVIEW & MULTI-PG REPORTS
// =========================================================================

export async function getExpenseDashboard(
  user: TokenPayload,
  filters: {
    propertyId?: string;
    month?: string;
    year?: string;
    startDate?: string;
    endDate?: string;
    categoryId?: string;
    paymentStatus?: string;
  }
) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const propertyIds = await resolveScopedPropertyIds(user, filters.propertyId || undefined);
  await ensureDefaultExpenseCategories(user, filters.propertyId || undefined);

  // Trigger recurring generation & due alerts idempotently for scoped properties
  if (propertyIds && propertyIds.length > 0) {
    await processRecurringExpensesAndDueAlerts({ propertyIds }).catch((err) =>
      console.warn('[ExpenseDashboard] Background recurring sync skipped:', err.message)
    );
  }

  const activeMonth =
    filters.month && /^\d{4}-\d{2}$/.test(filters.month)
      ? filters.month
      : new Date().toISOString().slice(0, 7);

  const effectiveRange =
    buildExpenseDateFilter(filters) ||
    buildExpenseDateFilter({ month: activeMonth });

  const matchQuery: any = { isArchived: false };
  if (propertyIds !== undefined) matchQuery.propertyId = { $in: propertyIds };
  if (effectiveRange) matchQuery.expenseDate = effectiveRange;
  if (filters.categoryId && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    matchQuery.categoryId = new mongoose.Types.ObjectId(filters.categoryId);
  }
  if (
    filters.paymentStatus &&
    ['Paid', 'Pending', 'Partially Paid'].includes(filters.paymentStatus)
  ) {
    matchQuery.paymentStatus = filters.paymentStatus;
  }

  const expenses = await Expense.find(matchQuery)
    .populate('propertyId', 'name')
    .lean();

  let totalExpenses = 0;
  let totalPaidExpenses = 0;
  let totalPendingExpenses = 0;
  let totalPartiallyPaidAmount = 0;
  let totalPartiallyPaidRemaining = 0;
  let operatingExpenses = 0;
  let gstTaxRecordsTotal = 0;

  let paidCount = 0;
  let pendingCount = 0;
  let partiallyPaidCount = 0;

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const next7Days = new Date(todayStart.getTime() + 7 * 86400000);

  let upcomingPaymentsAmount = 0;
  let upcomingPaymentsCount = 0;
  let overduePaymentsAmount = 0;
  let overduePaymentsCount = 0;

  const sectionTotals = {
    staff_salary: 0,
    service_provider: 0,
    utility_bill: 0,
    other: 0,
  };

  const categoryTotals = new Map<string, { categoryId: string; name: string; totalAmount: number; paidAmount: number; remainingAmount: number; count: number }>();
  const propertyTotals = new Map<string, { propertyId: string; propertyName: string; totalAmount: number; paidAmount: number; remainingAmount: number; operatingAmount: number; taxAmount: number; count: number }>();

  for (const exp of expenses as any[]) {
    const amt = Number(exp.amount || 0);
    const paid = Number(exp.amountPaid || 0);
    const rem = Number(exp.remainingAmount || 0);

    totalExpenses = roundMoney(totalExpenses + amt);
    totalPaidExpenses = roundMoney(totalPaidExpenses + paid);

    const sec = (exp.expenseSection || 'other') as keyof typeof sectionTotals;
    if (sec in sectionTotals) {
      sectionTotals[sec] = roundMoney(sectionTotals[sec] + amt);
    } else {
      sectionTotals.other = roundMoney(sectionTotals.other + amt);
    }

    if (exp.isTaxRecord) {
      gstTaxRecordsTotal = roundMoney(gstTaxRecordsTotal + amt);
    } else {
      operatingExpenses = roundMoney(operatingExpenses + amt);
    }

    if (exp.paymentStatus === 'Paid') {
      paidCount += 1;
    } else if (exp.paymentStatus === 'Pending') {
      pendingCount += 1;
      totalPendingExpenses = roundMoney(totalPendingExpenses + rem);
    } else if (exp.paymentStatus === 'Partially Paid') {
      partiallyPaidCount += 1;
      totalPartiallyPaidAmount = roundMoney(totalPartiallyPaidAmount + paid);
      totalPartiallyPaidRemaining = roundMoney(totalPartiallyPaidRemaining + rem);
    }

    if (rem > 0 && exp.dueDate) {
      const dd = new Date(exp.dueDate);
      if (dd < todayStart) {
        overduePaymentsCount += 1;
        overduePaymentsAmount = roundMoney(overduePaymentsAmount + rem);
      } else if (dd <= next7Days) {
        upcomingPaymentsCount += 1;
        upcomingPaymentsAmount = roundMoney(upcomingPaymentsAmount + rem);
      }
    }

    const catKey = String(exp.categoryId);
    const prevCat = categoryTotals.get(catKey) || {
      categoryId: catKey,
      name: exp.categoryNameSnapshot || 'Uncategorized',
      totalAmount: 0,
      paidAmount: 0,
      remainingAmount: 0,
      count: 0,
    };
    prevCat.totalAmount = roundMoney(prevCat.totalAmount + amt);
    prevCat.paidAmount = roundMoney(prevCat.paidAmount + paid);
    prevCat.remainingAmount = roundMoney(prevCat.remainingAmount + rem);
    prevCat.count += 1;
    categoryTotals.set(catKey, prevCat);

    const pId = String(exp.propertyId?._id || exp.propertyId);
    const pName = exp.propertyId?.name || 'PG Property';
    const prevProp = propertyTotals.get(pId) || {
      propertyId: pId,
      propertyName: pName,
      totalAmount: 0,
      paidAmount: 0,
      remainingAmount: 0,
      operatingAmount: 0,
      taxAmount: 0,
      count: 0,
    };
    prevProp.totalAmount = roundMoney(prevProp.totalAmount + amt);
    prevProp.paidAmount = roundMoney(prevProp.paidAmount + paid);
    prevProp.remainingAmount = roundMoney(prevProp.remainingAmount + rem);
    if (exp.isTaxRecord) prevProp.taxAmount = roundMoney(prevProp.taxAmount + amt);
    else prevProp.operatingAmount = roundMoney(prevProp.operatingAmount + amt);
    prevProp.count += 1;
    propertyTotals.set(pId, prevProp);
  }

  const categoryBreakdown = Array.from(categoryTotals.values()).sort(
    (a, b) => b.totalAmount - a.totalAmount
  );
  const highestCategory = categoryBreakdown[0] || null;
  const propertyBreakdown = Array.from(propertyTotals.values()).sort(
    (a, b) => b.totalAmount - a.totalAmount
  );

  // Month-wise trend (last 6 months ending at activeMonth)
  const [yr, mo] = activeMonth.split('-').map(Number);
  const sixMonthsStart = new Date(Date.UTC(yr, mo - 6, 1, 0, 0, 0, 0));
  const monthEnd = new Date(Date.UTC(yr, mo, 0, 23, 59, 59, 999));

  const trendMatch: any = {
    isArchived: false,
    expenseDate: { $gte: sixMonthsStart, $lte: monthEnd },
  };
  if (propertyIds !== undefined) trendMatch.propertyId = { $in: propertyIds };

  const trendDocs = await Expense.aggregate([
    { $match: trendMatch },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m', date: '$expenseDate' } },
        totalAmount: { $sum: '$amount' },
        paidAmount: { $sum: '$amountPaid' },
        remainingAmount: { $sum: '$remainingAmount' },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  const trendMap = new Map(trendDocs.map((t: any) => [t._id, t]));
  const monthlyTrend = [];
  for (let i = 5; i >= 0; i--) {
    const dt = new Date(Date.UTC(yr, mo - 1 - i, 1));
    const key = dt.toISOString().slice(0, 7);
    const entry = trendMap.get(key);
    monthlyTrend.push({
      month: key,
      totalAmount: roundMoney(entry?.totalAmount || 0),
      paidAmount: roundMoney(entry?.paidAmount || 0),
      remainingAmount: roundMoney(entry?.remainingAmount || 0),
      count: entry?.count || 0,
    });
  }

  // Financial Overview: Rent Income vs Recorded Expenses (operating surplus + separate GST note)
  const rentMatch: any = { rentMonth: activeMonth };
  if (propertyIds !== undefined) rentMatch.propertyId = { $in: propertyIds };
  const rentRecords = await RentRecord.find(rentMatch).select('amountPaid');
  const totalRentIncome = roundMoney(
    rentRecords.reduce((sum, r) => sum + Number(r.amountPaid || 0), 0)
  );
  const operatingSurplus = roundMoney(totalRentIncome - totalExpenses);
  const operatingSurplusExclTax = roundMoney(totalRentIncome - operatingExpenses);

  const pendingUpiCount = await ExpensePayment.countDocuments({
    ...(propertyIds !== undefined ? { propertyId: { $in: propertyIds } } : {}),
    paymentMethod: 'UPI',
    paymentStatus: 'PENDING',
  });

  return {
    periodLabel: filters.startDate && filters.endDate ? `${filters.startDate} to ${filters.endDate}` : activeMonth,
    kpis: {
      totalExpenses,
      totalPaidExpenses,
      totalPendingExpenses,
      totalPartiallyPaidAmount,
      totalPartiallyPaidRemaining,
      totalOutstandingAmount: roundMoney(totalPendingExpenses + totalPartiallyPaidRemaining),
      upcomingPaymentsAmount,
      upcomingPaymentsCount,
      overduePaymentsAmount,
      overduePaymentsCount,
      pendingUpiCount,
      expenseCount: expenses.length,
      paidCount,
      pendingCount,
      partiallyPaidCount,
      highestCategory,
    },
    sectionTotals,
    financialOverview: {
      month: activeMonth,
      totalRentIncome,
      totalRecordedExpenses: totalExpenses,
      operatingExpenses,
      gstTaxRecordsTotal,
      operatingSurplus,
      operatingSurplusExclTax,
      disclaimer:
        'Operating Surplus = Rent Income minus Recorded Expenses. GST/Tax records are tracked separately; this figure is not final accounting profit or statutory tax liability.',
    },
    monthlyTrend,
    categoryBreakdown,
    propertyBreakdown,
  };
}

export async function getExpenseReports(
  user: TokenPayload,
  filters: {
    reportType?:
      | 'daily'
      | 'monthly'
      | 'yearly'
      | 'property'
      | 'category'
      | 'vendor'
      | 'payment-status'
      | 'staff-salary'
      | 'service-provider'
      | 'utility-bill'
      | 'pending-overdue';
    propertyId?: string;
    month?: string;
    year?: string;
    startDate?: string;
    endDate?: string;
    categoryId?: string;
    paymentStatus?: string;
    expenseSection?: string;
  }
) {
  assertExpensePermission(user, 'view');
  await connectDB();

  const reportType = filters.reportType || 'monthly';
  const propertyIds = await resolveScopedPropertyIds(user, filters.propertyId || undefined);

  const matchQuery: any = { isArchived: false };
  if (propertyIds !== undefined) matchQuery.propertyId = { $in: propertyIds };

  const dateRange = buildExpenseDateFilter(filters);
  if (dateRange) matchQuery.expenseDate = dateRange;

  if (filters.categoryId && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    matchQuery.categoryId = new mongoose.Types.ObjectId(filters.categoryId);
  }
  if (
    filters.paymentStatus &&
    ['Paid', 'Pending', 'Partially Paid'].includes(filters.paymentStatus)
  ) {
    matchQuery.paymentStatus = filters.paymentStatus;
  }

  // Filter by specialized report types
  if (reportType === 'staff-salary') {
    if (user.role === 'staff') {
      const perms = Array.isArray(user.permissions) ? user.permissions : [];
      const ok =
        perms.includes('all') ||
        perms.includes('finance') ||
        perms.includes('expenses:manage') ||
        perms.includes('expenses:salaries') ||
        perms.includes('salaries');
      if (!ok) {
        throw new ScopeHttpError(
          'Access denied: Staff salary reports require explicit payroll permission.',
          403
        );
      }
    }
    matchQuery.expenseSection = 'staff_salary';
  } else if (reportType === 'service-provider') {
    matchQuery.expenseSection = 'service_provider';
  } else if (reportType === 'utility-bill') {
    matchQuery.expenseSection = 'utility_bill';
  } else if (reportType === 'pending-overdue') {
    matchQuery.paymentStatus = { $in: ['Pending', 'Partially Paid'] };
  } else if (
    filters.expenseSection &&
    ['staff_salary', 'service_provider', 'utility_bill', 'other'].includes(filters.expenseSection)
  ) {
    matchQuery.expenseSection = filters.expenseSection;
  }

  const expenses = await Expense.find(matchQuery)
    .populate('propertyId', 'name')
    .sort({ expenseDate: -1, createdAt: -1 })
    .lean();

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const grouped = new Map<string, any>();

  for (const exp of expenses as any[]) {
    let groupKey = '';
    if (reportType === 'daily') {
      groupKey = new Date(exp.expenseDate).toISOString().slice(0, 10);
    } else if (reportType === 'monthly') {
      groupKey = new Date(exp.expenseDate).toISOString().slice(0, 7);
    } else if (reportType === 'yearly') {
      groupKey = String(new Date(exp.expenseDate).getUTCFullYear());
    } else if (reportType === 'property') {
      groupKey = exp.propertyId?.name || 'PG Property';
    } else if (reportType === 'category' || reportType === 'utility-bill') {
      groupKey = exp.categoryNameSnapshot || 'Uncategorized';
    } else if (reportType === 'vendor' || reportType === 'staff-salary' || reportType === 'service-provider') {
      groupKey = exp.vendorName || 'Unknown Payee';
    } else if (reportType === 'pending-overdue') {
      groupKey = exp.dueDate && new Date(exp.dueDate) < todayStart ? 'Overdue' : 'Pending / Upcoming';
    } else {
      groupKey = exp.paymentStatus || 'Pending';
    }

    const row = grouped.get(groupKey) || {
      group: groupKey,
      count: 0,
      totalAmount: 0,
      amountPaid: 0,
      remainingAmount: 0,
      taxRecordsAmount: 0,
    };
    row.count += 1;
    row.totalAmount = roundMoney(row.totalAmount + Number(exp.amount || 0));
    row.amountPaid = roundMoney(row.amountPaid + Number(exp.amountPaid || 0));
    row.remainingAmount = roundMoney(row.remainingAmount + Number(exp.remainingAmount || 0));
    if (exp.isTaxRecord) {
      row.taxRecordsAmount = roundMoney(row.taxRecordsAmount + Number(exp.amount || 0));
    }
    grouped.set(groupKey, row);
  }

  return {
    reportType,
    summaryRows: Array.from(grouped.values()),
    records: expenses.map((e: any) => ({
      _id: String(e._id),
      date: new Date(e.expenseDate).toISOString().slice(0, 10),
      dueDate: e.dueDate ? new Date(e.dueDate).toISOString().slice(0, 10) : '',
      propertyName: e.propertyId?.name || 'PG Property',
      expenseSection: e.expenseSection || 'other',
      categoryName: e.categoryNameSnapshot,
      title: e.title,
      vendorName: e.vendorName,
      invoiceNumber: e.invoiceNumber || '',
      billingPeriod: e.billingPeriod || '',
      originalAmount: Number(e.amount || 0),
      amountPaid: Number(e.amountPaid || 0),
      remainingAmount: Number(e.remainingAmount || 0),
      paymentStatus: e.paymentStatus,
      isTaxRecord: Boolean(e.isTaxRecord),
      taxAmount: Number(e.taxAmount || 0),
      createdByName: e.createdByName || '',
    })),
  };
}
