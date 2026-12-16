import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import { ScopeHttpError } from '@/lib/ownerScope';
import { savePrivateFile } from '@/lib/storage';
import { uploadToCloudinary } from '@/lib/cloudinary';
import { encryptSensitiveString, maskBankAccountNumber } from '@/lib/expenseCrypto';
import { PGProperty } from '@/models/PGProperty';
import { Organization } from '@/models/Organization';
import { Notification } from '@/models/Notification';
import { notifyPropertyOwnersAndStaff } from '@/lib/notifications';
import { Expense, ExpensePaymentStatus } from '@/models/Expense';
import { ExpenseCategory, type ExpenseCategoryScope } from '@/models/ExpenseCategory';
import { ExpensePayment, ExpensePaymentMethod } from '@/models/ExpensePayment';
import { logAudit } from '@/lib/audit';
import { resolveOwnerScope } from '@/lib/ownerScope';
import { buildUpiIntentUri, generateUpiTransactionRef, isValidUpiIdFormat, normalizeUpiId } from '@/lib/upi';

export const DEFAULT_EXPENSE_CATEGORIES: Array<{
  name: string;
  description: string;
  categoryScope: ExpenseCategoryScope;
}> = [
  {
    name: 'Staff Salary',
    description: 'Caretaker, security, housekeeping, warden and cook salaries',
    categoryScope: 'salary',
  },
  {
    name: 'Electricity',
    description: 'Electricity utility bills and DG backup costs',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Internet / Wi-Fi',
    description: 'Broadband and router maintenance',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Water',
    description: 'Municipal water and tanker charges',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Gas',
    description: 'Kitchen piped gas or commercial LPG cylinder bills',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Building Rent',
    description: 'Lease rent paid to building landlord',
    categoryScope: 'utility_bill',
  },
  {
    name: 'GST & Taxes',
    description: 'GST filings, property tax and statutory levies',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Maintenance',
    description: 'Routine property servicing and upkeep contracts',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Other Utilities',
    description: 'Miscellaneous utility and civic service charges',
    categoryScope: 'utility_bill',
  },
  {
    name: 'Housekeeping',
    description: 'Cleaning agencies, laundry and sanitation contractors',
    categoryScope: 'service_provider',
  },
  {
    name: 'Food & Grocery',
    description: 'Mess groceries and kitchen provisions',
    categoryScope: 'general',
  },
  {
    name: 'Repairs',
    description: 'Plumbing, electrical, AC and furniture repairs',
    categoryScope: 'general',
  },
  {
    name: 'Other Expenses',
    description: 'Mattress, furniture, supplies and miscellaneous purchases',
    categoryScope: 'general',
  },
];

export const DEFAULT_SERVICE_CATEGORIES = [
  'Housekeeping',
  'Cleaning agency',
  'Plumber',
  'Electrician',
  'Security service',
  'Pest control',
  'Water tanker supplier',
  'Internet provider',
  'Maintenance contractor',
];

export const ALLOWED_PAYMENT_METHODS: ExpensePaymentMethod[] = [
  'Cash',
  'UPI',
  'Bank Transfer',
  'Card',
  'Other',
];

export const ALLOWED_INVOICE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

export const MAX_INVOICE_SIZE_BYTES = 10 * 1024 * 1024;

export function roundMoney(val: number): number {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

export function slugifyCategory(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function isTaxCategoryName(name?: string, slug?: string): boolean {
  const s = (slug || slugifyCategory(name || '')).toLowerCase();
  return s === 'gst-and-taxes' || s === 'gst-taxes' || s.includes('gst') || s.includes('tax');
}

export function assertExpensePermission(
  user: TokenPayload,
  level: 'view' | 'manage' | 'delete'
) {
  if (user.role === 'resident' || user.role === 'vendor') {
    throw new ScopeHttpError(
      'Access denied: Expense Tracker is restricted to authorized PG Owners and Staff.',
      403
    );
  }
  if (user.role === 'admin') return;

  if (user.role === 'staff') {
    const perms = Array.isArray(user.permissions) ? user.permissions : [];
    const hasAll = perms.includes('all') || perms.includes('finance') || perms.includes('expenses:manage');
    if (hasAll) return;

    if (level === 'view') {
      if (perms.includes('expenses') || perms.includes('expenses:view') || perms.includes('payments')) {
        return;
      }
    } else if (level === 'manage') {
      if (perms.includes('expenses')) {
        return;
      }
    }

    throw new ScopeHttpError(
      'Access denied: Your staff role does not have permission for this expense action.',
      403
    );
  }

  throw new ScopeHttpError('Access denied.', 403);
}

export function assertExpenseSalaryPermission(
  user: TokenPayload,
  level: 'view' | 'manage'
) {
  assertExpensePermission(user, level);
  if (user.role === 'admin') return;
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  if (
    perms.includes('all') ||
    perms.includes('finance') ||
    perms.includes('expenses:manage') ||
    perms.includes('expenses:salaries') ||
    perms.includes('salaries')
  ) {
    return;
  }
  throw new ScopeHttpError(
    'Access denied: Staff salary records require explicit owner payroll permission.',
    403
  );
}

export function handleExpenseRouteError(err: any) {
  if (err instanceof ScopeHttpError) {
    return { body: { error: err.message }, status: err.statusCode };
  }
  if (err?.name === 'ValidationError' || err?.name === 'CastError') {
    return { body: { error: err.message || 'Invalid expense data.' }, status: 400 };
  }
  if (err?.code === 11000) {
    return { body: { error: 'Duplicate expense or transaction record detected.' }, status: 409 };
  }
  return { body: { error: err?.message || 'Expense service error.' }, status: 500 };
}

export function validateInvoiceFile(mimeType: string, size: number, buffer: Buffer) {
  const normalizedMime = (mimeType || '').toLowerCase();
  if (!ALLOWED_INVOICE_MIMES.has(normalizedMime)) {
    throw new ScopeHttpError(
      'Invalid file format. Only JPG, PNG, WEBP images and PDF files are allowed.',
      400
    );
  }
  if (size <= 0 || size > MAX_INVOICE_SIZE_BYTES) {
    throw new ScopeHttpError('File size must be between 1 byte and 10MB.', 400);
  }

  const isPdf = buffer.subarray(0, 4).toString('ascii') === '%PDF';
  const isPng =
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp =
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (normalizedMime === 'application/pdf' && !isPdf) {
    throw new ScopeHttpError('Uploaded file content does not match a valid PDF.', 400);
  }
  if (normalizedMime.startsWith('image/') && !isPng && !isJpeg && !isWebp) {
    throw new ScopeHttpError('Uploaded file content does not match a valid JPG/PNG/WEBP image.', 400);
  }
}

export async function storeExpenseAttachment(
  userId: string,
  file: { originalFileName: string; mimeType: string; size: number; buffer: Buffer },
  folder = 'expenses'
) {
  validateInvoiceFile(file.mimeType, file.size, file.buffer);
  const { relativePath } = await savePrivateFile('expenses', file.originalFileName, file.buffer);

  let cloudinaryUrl = '';
  let cloudinaryPublicId = '';
  try {
    const cloudRes = await uploadToCloudinary(
      file.buffer,
      `pg_app/${folder}`,
      file.originalFileName
    );
    if (cloudRes) {
      cloudinaryUrl = cloudRes.secure_url;
      cloudinaryPublicId = cloudRes.public_id;
    }
  } catch (err: any) {
    console.warn('[ExpenseService] Cloudinary upload fallback to local:', err.message);
  }

  return {
    originalFileName: file.originalFileName,
    filePath: relativePath,
    cloudinaryUrl,
    cloudinaryPublicId,
    mimeType: file.mimeType,
    fileSize: file.size,
    uploadedAt: new Date(),
    uploadedBy: new mongoose.Types.ObjectId(userId),
  };
}

export async function resolveCanonicalOwnerForScope(user: TokenPayload, propertyId?: string) {
  await connectDB();
  let organizationId = user.organizationId;
  let ownerId = user.userId;

  if (propertyId && mongoose.Types.ObjectId.isValid(propertyId)) {
    const prop = await PGProperty.findById(propertyId).select('organizationId');
    if (prop?.organizationId) {
      organizationId = String(prop.organizationId);
    }
  }

  if (organizationId && mongoose.Types.ObjectId.isValid(organizationId)) {
    const org = await Organization.findById(organizationId).select('ownerId');
    if (org?.ownerId) {
      ownerId = String(org.ownerId);
    }
  } else if (user.role === 'admin') {
    const ownedOrg = await Organization.findOne({ ownerId: user.userId }).select('_id ownerId');
    if (ownedOrg) {
      organizationId = String(ownedOrg._id);
      ownerId = String(ownedOrg.ownerId);
    }
  }

  return {
    ownerId: new mongoose.Types.ObjectId(ownerId),
    organizationId:
      organizationId && mongoose.Types.ObjectId.isValid(organizationId)
        ? new mongoose.Types.ObjectId(organizationId)
        : undefined,
  };
}

export function buildBankDetailsPatch(
  input?: {
    accountName?: string;
    bankName?: string;
    accountNumber?: string;
    ifscCode?: string;
  },
  existing?: {
    accountName?: string;
    bankName?: string;
    accountNumberMasked?: string;
    accountNumberEncrypted?: string;
    ifscCode?: string;
  }
) {
  if (!input) return existing;

  const accountNumberClean = String(input.accountNumber || '').replace(/[\s-]+/g, '').trim();
  const ifscClean = String(input.ifscCode || '').trim().toUpperCase();

  if (accountNumberClean && !/^[0-9]{9,18}$/.test(accountNumberClean)) {
    throw new ScopeHttpError('Bank account number must be 9 to 18 digits.', 400);
  }
  if (ifscClean && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscClean)) {
    throw new ScopeHttpError('Invalid IFSC code format (e.g. HDFC0001234).', 400);
  }

  return {
    accountName:
      input.accountName !== undefined
        ? input.accountName.trim()
        : existing?.accountName || '',
    bankName:
      input.bankName !== undefined ? input.bankName.trim() : existing?.bankName || '',
    accountNumberMasked: accountNumberClean
      ? maskBankAccountNumber(accountNumberClean)
      : existing?.accountNumberMasked || '',
    accountNumberEncrypted: accountNumberClean
      ? encryptSensitiveString(accountNumberClean)
      : existing?.accountNumberEncrypted || '',
    ifscCode: ifscClean || existing?.ifscCode || '',
  };
}

/**
 * Only CONFIRMED payments (or legacy rows created before paymentStatus existed) reduce balance.
 * PENDING UPI intents, FAILED, and REVERSED rows NEVER reduce remainingAmount.
 */
export async function sumConfirmedExpensePayments(expenseId: mongoose.Types.ObjectId | string): Promise<number> {
  const confirmed = await ExpensePayment.find({
    expenseId,
    paymentStatus: { $nin: ['PENDING', 'FAILED', 'REVERSED'] },
  }).select('amount');

  return roundMoney(confirmed.reduce((sum, p) => sum + Number(p.amount || 0), 0));
}

export async function recomputeExpenseTotalsFromConfirmedPayments(
  expenseId: mongoose.Types.ObjectId | string
) {
  const expense = await Expense.findById(expenseId);
  if (!expense) throw new ScopeHttpError('Expense record not found.', 404);

  const totalConfirmedPaid = await sumConfirmedExpensePayments(expense._id);
  const remainingAmount = roundMoney(Math.max(0, Number(expense.amount || 0) - totalConfirmedPaid));
  const nextStatus: ExpensePaymentStatus =
    totalConfirmedPaid <= 0
      ? 'Pending'
      : remainingAmount <= 0
      ? 'Paid'
      : 'Partially Paid';

  expense.amountPaid = totalConfirmedPaid;
  expense.remainingAmount = remainingAmount;
  expense.paymentStatus = nextStatus;
  await expense.save();

  return expense;
}

export async function createDeduplicatedExpenseNotification(params: {
  propertyId: any;
  organizationId?: any;
  title: string;
  message: string;
  referenceId: string;
}) {
  const exists = await Notification.exists({ referenceId: params.referenceId });
  if (exists) return false;

  await notifyPropertyOwnersAndStaff({
    propertyId: params.propertyId,
    organizationId: params.organizationId,
    title: params.title,
    message: params.message,
    type: 'Expense',
    referenceId: params.referenceId,
    staffPermission: 'expenses',
  });
  return true;
}

export async function ensureDefaultExpenseCategoriesInternal(
  user: TokenPayload,
  explicitPropertyId?: string
) {
  await connectDB();
  const scope = await resolveOwnerScope(user);
  const { ownerId, organizationId } = await resolveCanonicalOwnerForScope(
    user,
    explicitPropertyId || (scope.allowedPropertyIds[0] ? String(scope.allowedPropertyIds[0]) : undefined)
  );

  for (const def of DEFAULT_EXPENSE_CATEGORIES) {
    const slug = slugifyCategory(def.name);
    try {
      await ExpenseCategory.findOneAndUpdate(
        { ownerId, slug },
        {
          $setOnInsert: {
            ownerId,
            organizationId,
            name: def.name,
            slug,
            description: def.description,
            isDefault: true,
            isActive: true,
            createdBy: new mongoose.Types.ObjectId(user.userId),
          },
          $set: {
            categoryScope: def.categoryScope,
          },
        },
        { upsert: true, new: true }
      );
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
  }

  return ownerId;
}

export async function recordConfirmedExpensePaymentInternal(
  user: TokenPayload,
  expense: any,
  input: {
    amount: number;
    paymentMethod?: ExpensePaymentMethod;
    paymentReference?: string;
    paymentDate?: string | Date;
    notes?: string;
    idempotencyKey?: string;
    proofFile?: { originalFileName: string; mimeType: string; size: number; buffer: Buffer } | null;
  }
) {
  const cleanIdem = input.idempotencyKey?.trim() || undefined;
  if (cleanIdem) {
    const existingByIdem = await ExpensePayment.findOne({
      expenseId: expense._id,
      idempotencyKey: cleanIdem,
    });
    if (existingByIdem) {
      const payments = await ExpensePayment.find({ expenseId: expense._id }).sort({
        paymentDate: -1,
        createdAt: -1,
      });
      return { expense, payment: existingByIdem, payments, idempotentReplay: true };
    }
  }

  const priorPaidTotal = await sumConfirmedExpensePayments(expense._id);
  const currentRemaining = roundMoney(Math.max(0, Number(expense.amount || 0) - priorPaidTotal));

  if (currentRemaining <= 0) {
    throw new ScopeHttpError('This expense is already fully paid.', 400);
  }

  const payAmount = roundMoney(Number(input.amount));
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new ScopeHttpError('Payment amount must be greater than zero.', 400);
  }
  if (payAmount > currentRemaining) {
    throw new ScopeHttpError(
      `Payment amount (₹${payAmount.toLocaleString('en-IN')}) exceeds remaining balance (₹${currentRemaining.toLocaleString('en-IN')}).`,
      400
    );
  }

  const paymentMethod: ExpensePaymentMethod =
    input.paymentMethod && ALLOWED_PAYMENT_METHODS.includes(input.paymentMethod)
      ? input.paymentMethod
      : 'Cash';

  const paymentDate = input.paymentDate ? new Date(input.paymentDate) : new Date();
  if (Number.isNaN(paymentDate.getTime())) {
    throw new ScopeHttpError('Invalid payment date.', 400);
  }

  const proofAttachment = input.proofFile
    ? await storeExpenseAttachment(user.userId, input.proofFile, 'expense_proofs')
    : undefined;

  const payment = await ExpensePayment.create({
    organizationId: expense.organizationId,
    ownerId: expense.ownerId,
    propertyId: expense.propertyId,
    expenseId: expense._id,
    staffProfileId: expense.staffProfileId,
    serviceProviderId: expense.serviceProviderId,
    expenseSection: expense.expenseSection || 'other',
    amount: payAmount,
    paymentMethod,
    paymentStatus: 'CONFIRMED',
    paymentReference: (input.paymentReference || '').trim(),
    proofAttachment,
    confirmedBy: new mongoose.Types.ObjectId(user.userId),
    confirmedByName: user.name || 'Owner',
    confirmedAt: new Date(),
    paymentDate,
    notes: (input.notes || '').trim(),
    idempotencyKey: cleanIdem,
    recordedBy: new mongoose.Types.ObjectId(user.userId),
    recordedByName: user.name || 'Owner',
  });

  const updatedExpense = await recomputeExpenseTotalsFromConfirmedPayments(expense._id);
  if (updatedExpense.requiresConfirmation) {
    updatedExpense.requiresConfirmation = false;
  }
  updatedExpense.updatedBy = new mongoose.Types.ObjectId(user.userId);
  updatedExpense.updatedByName = user.name || 'Owner';
  await updatedExpense.save();

  const allPayments = await ExpensePayment.find({ expenseId: expense._id }).sort({
    paymentDate: -1,
    createdAt: -1,
  });

  await logAudit({
    action: 'RECORD_EXPENSE_PAYMENT',
    module: 'ExpensePayment',
    recordId: String(payment._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      expenseId: String(expense._id),
      paymentAmount: payAmount,
      totalPaid: updatedExpense.amountPaid,
      remainingAmount: updatedExpense.remainingAmount,
      paymentStatus: updatedExpense.paymentStatus,
      paymentMethod,
      paymentReference: payment.paymentReference,
    },
  });

  return { expense: updatedExpense, payment, payments: allPayments, idempotentReplay: false };
}

export async function createPendingUpiPaymentInternal(
  user: TokenPayload,
  expense: any,
  input: {
    payeeUpiId: string;
    payeeName: string;
    amount: number;
    notes?: string;
    transactionNote?: string;
  }
) {
  const cleanVpa = normalizeUpiId(input.payeeUpiId);
  if (!isValidUpiIdFormat(cleanVpa)) {
    throw new ScopeHttpError('A valid payee UPI ID (e.g. name@upi) is required for UPI payments.', 400);
  }

  const confirmedPaid = await sumConfirmedExpensePayments(expense._id);
  const currentRemaining = roundMoney(Math.max(0, Number(expense.amount || 0) - confirmedPaid));
  if (currentRemaining <= 0) {
    throw new ScopeHttpError('This payable is already fully paid.', 400);
  }

  const payAmount = roundMoney(Number(input.amount));
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new ScopeHttpError('Payable amount must be greater than zero.', 400);
  }
  if (payAmount > currentRemaining) {
    throw new ScopeHttpError(
      `Amount (₹${payAmount.toLocaleString('en-IN')}) exceeds remaining balance (₹${currentRemaining.toLocaleString('en-IN')}).`,
      400
    );
  }

  const transactionRef = generateUpiTransactionRef();
  const noteText = (input.transactionNote || expense.title || 'HostTech Expense Payment')
    .trim()
    .slice(0, 80);

  const upiUri = buildUpiIntentUri({
    payeeVpa: cleanVpa,
    payeeName: input.payeeName || expense.vendorName || 'Payee',
    transactionRef,
    transactionNote: noteText,
    amountRupees: payAmount,
    currency: 'INR',
  });

  // Intentionally created as PENDING — balances stay untouched until owner confirms UTR/proof
  const payment = await ExpensePayment.create({
    organizationId: expense.organizationId,
    ownerId: expense.ownerId,
    propertyId: expense.propertyId,
    expenseId: expense._id,
    staffProfileId: expense.staffProfileId,
    serviceProviderId: expense.serviceProviderId,
    expenseSection: expense.expenseSection || 'other',
    amount: payAmount,
    paymentMethod: 'UPI',
    paymentStatus: 'PENDING',
    paymentReference: '',
    upiTransactionRef: transactionRef,
    upiUri,
    payeeUpiIdSnapshot: cleanVpa,
    paymentDate: new Date(),
    notes: (input.notes || `UPI Intent initiated to ${cleanVpa}`).trim(),
    recordedBy: new mongoose.Types.ObjectId(user.userId),
    recordedByName: user.name || 'Owner',
  });

  return {
    payment,
    upiUri,
    transactionRef,
    payeeUpiId: cleanVpa,
    amount: payAmount,
    expense,
    verificationWarning:
      'Payment remains PENDING until you confirm the UTR/reference or attach proof after returning from the UPI app.',
  };
}
