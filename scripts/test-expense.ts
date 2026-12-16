import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { generateExcelBuffer } from '@/lib/excel';
import { connectDB } from '@/lib/db';
import { User } from '@/models/User';
import { Organization } from '@/models/Organization';
import { PGProperty } from '@/models/PGProperty';
import { RentRecord } from '@/models/RentRecord';
import { Notification } from '@/models/Notification';
import {
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  deleteExpenseCategory,
  createExpense,
  listExpenses,
  getPreviousBillsForReview,
  getExpenseDetails,
  recordExpensePayment,
  confirmExpensePayment,
  correctExpensePayment,
  listUnifiedPaymentHistory,
  archiveOrDeleteExpense,
  createRecurringExpense,
  updateRecurringExpense,
  processRecurringExpensesAndDueAlerts,
  getExpenseDashboard,
  getExpenseReports,
  validateInvoiceFile,
  DEFAULT_EXPENSE_CATEGORIES,
  createStaffProfile,
  listStaffSalaryTracker,
  generateMonthlySalaryDues,
  createStaffSalaryUpiIntent,
  recordStaffSalaryPayment,
  getStaffDetailsWithHistory,
  createServiceProvider,
  listServiceProviders,
  createServiceProviderUpiIntent,
  getServiceProviderDetails,
  updateExpenseSettings,
  listExpenseNotificationLogs,
} from '@/services/expenseService';
import { ExpenseNotificationLog } from '@/models/ExpenseNotificationLog';
import type { TokenPayload } from '@/lib/auth';

async function runTests() {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_SECRET = 'test_secret_at_least_32_characters_long_12345';

  try {
    await mongoose.connect(mongod.getUri());
    (global as any).mongooseCache = { conn: mongoose, promise: Promise.resolve(mongoose) };
    await connectDB();

    // Setup Owner A (2 PGs), Staff A (assigned to PG A1 only with expenses perm), Staff NoPerm, Tenant A, and Owner B (PG B1)
    const ownerA = await User.create({ name: 'Owner A', email: 'ownera@test.com', phone: '9000000001', password: 'hash', role: 'admin' });
    const orgA = await Organization.create({ name: 'Org A', code: 'org-a', ownerId: ownerA._id, contactPerson: 'Owner A', email: 'ownera@test.com', phone: '9000000001', status: 'active' });
    ownerA.organizationId = orgA._id;
    await ownerA.save();

    const pgA1 = await PGProperty.create({ name: 'Alpha PG', address: 'Addr 1', city: 'Pune', state: 'MH', pincode: '411001', contactPerson: 'Owner A', contactNumber: '9000000001', organizationId: orgA._id, isActive: true });
    const pgA2 = await PGProperty.create({ name: 'Beta PG', address: 'Addr 2', city: 'Pune', state: 'MH', pincode: '411002', contactPerson: 'Owner A', contactNumber: '9000000001', organizationId: orgA._id, isActive: true });

    const ownerB = await User.create({ name: 'Owner B', email: 'ownerb@test.com', phone: '9000000002', password: 'hash', role: 'admin' });
    const orgB = await Organization.create({ name: 'Org B', code: 'org-b', ownerId: ownerB._id, contactPerson: 'Owner B', email: 'ownerb@test.com', phone: '9000000002', status: 'active' });
    ownerB.organizationId = orgB._id;
    await ownerB.save();
    const pgB1 = await PGProperty.create({ name: 'Other Owner PG', address: 'Addr B', city: 'Mumbai', state: 'MH', pincode: '400001', contactPerson: 'Owner B', contactNumber: '9000000002', organizationId: orgB._id, isActive: true });

    const staffAllowed = await User.create({
      name: 'Finance Staff',
      email: 'staff@test.com',
      phone: '9000000003',
      password: 'hash',
      role: 'staff',
      organizationId: orgA._id,
      propertyId: pgA1._id,
      permissions: ['expenses'],
    });
    const staffNoPerm = await User.create({
      name: 'Room Staff',
      email: 'roomstaff@test.com',
      phone: '9000000004',
      password: 'hash',
      role: 'staff',
      organizationId: orgA._id,
      propertyId: pgA1._id,
      permissions: ['rooms'],
    });
    const residentA = await User.create({
      name: 'Tenant A',
      email: 'tenant@test.com',
      phone: '9000000005',
      password: 'hash',
      role: 'resident',
      organizationId: orgA._id,
      propertyId: pgA1._id,
    });

    const ownerAToken: TokenPayload = { userId: String(ownerA._id), email: ownerA.email, role: 'admin', name: ownerA.name, organizationId: String(orgA._id) };
    const ownerBToken: TokenPayload = { userId: String(ownerB._id), email: ownerB.email, role: 'admin', name: ownerB.name, organizationId: String(orgB._id) };
    const staffAllowedToken: TokenPayload = { userId: String(staffAllowed._id), email: staffAllowed.email, role: 'staff', name: staffAllowed.name, propertyId: String(pgA1._id), permissions: ['expenses'] };
    const staffNoPermToken: TokenPayload = { userId: String(staffNoPerm._id), email: staffNoPerm.email, role: 'staff', name: staffNoPerm.name, propertyId: String(pgA1._id), permissions: ['rooms'] };
    const residentToken: TokenPayload = { userId: String(residentA._id), email: residentA.email, role: 'resident', name: residentA.name, organizationId: String(orgA._id), propertyId: String(pgA1._id) };

    // 1. Default Categories + Custom Category CRUD + Delete Protection
    const cats = await listExpenseCategories(ownerAToken, { includeInactive: true });
    assert.equal(cats.length, DEFAULT_EXPENSE_CATEGORIES.length, 'Should seed all 11 default categories');
    const electricityCat = cats.find((c: any) => c.name === 'Electricity')!;
    const gstCat = cats.find((c: any) => c.name === 'GST & Taxes')!;
    const maintCat = cats.find((c: any) => c.name === 'Maintenance')!;
    assert.ok(electricityCat && gstCat && maintCat);

    const customCat = await createExpenseCategory(ownerAToken, { name: 'Generator Diesel', description: 'DG fuel' });
    await updateExpenseCategory(ownerAToken, String(customCat._id), { name: 'DG Fuel & Oil', isActive: true });

    // 2. Partial Payments ₹20,000 -> ₹12,000 -> ₹8,000 + Idempotency + Payment History
    const monthStr = new Date().toISOString().slice(0, 7);
    const partialExpRes = await createExpense(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(customCat._id),
      title: 'DG Overhaul & Fuel',
      amount: 20000,
      expenseDate: `${monthStr}-05`,
      dueDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10), // upcoming due within 3 days
      vendorName: 'PowerTech Services',
      paymentStatus: 'Partially Paid',
      initialPaidAmount: 12000,
      paymentMethod: 'Bank Transfer',
      paymentReference: 'NEFT1001',
    });
    assert.equal(partialExpRes.expense.amount, 20000);
    assert.equal(partialExpRes.expense.amountPaid, 12000);
    assert.equal(partialExpRes.expense.remainingAmount, 8000);
    assert.equal(partialExpRes.expense.paymentStatus, 'Partially Paid');

    // Category used in expense CANNOT be deleted
    await assert.rejects(
      () => deleteExpenseCategory(ownerAToken, String(customCat._id)),
      /Cannot delete a category already used/
    );

    // Unused custom category CAN be deleted
    const unusedCat = await createExpenseCategory(ownerAToken, { name: 'Temporary Event' });
    const delUnused = await deleteExpenseCategory(ownerAToken, String(unusedCat._id));
    assert.equal(delUnused.deleted, true);

    // Pay remaining ₹8,000 with idempotency key + test duplicate replay
    const pay2 = await recordExpensePayment(ownerAToken, String(partialExpRes.expense._id), {
      amount: 8000,
      paymentMethod: 'UPI',
      paymentReference: 'UPI9999',
      idempotencyKey: 'pay-final-8000',
    });
    assert.equal(pay2.expense.amountPaid, 20000);
    assert.equal(pay2.expense.remainingAmount, 0);
    assert.equal(pay2.expense.paymentStatus, 'Paid');
    assert.equal(pay2.payments.length, 2, 'Should keep 2 non-overwritten instalment rows');

    const replay = await recordExpensePayment(ownerAToken, String(partialExpRes.expense._id), {
      amount: 8000,
      paymentMethod: 'UPI',
      idempotencyKey: 'pay-final-8000',
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.payments.length, 2, 'Replay must not create a 3rd transaction');

    // 3. Pending + Overdue + Partial + GST Separate Records on PG A1 & PG A2
    await createExpense(ownerAToken, {
      propertyId: String(pgA2._id),
      categoryId: String(electricityCat._id),
      title: 'Beta PG Power Bill',
      amount: 9000,
      expenseDate: `${monthStr}-02`,
      dueDate: '2020-01-10', // Overdue!
      vendorName: 'MSEDCL',
      paymentStatus: 'Pending',
    });

    await createExpense(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(gstCat._id),
      title: 'Quarterly GST Filing Payment',
      amount: 3000,
      expenseDate: `${monthStr}-04`,
      vendorName: 'GST Portal',
      paymentStatus: 'Paid',
      paymentMethod: 'Bank Transfer',
      isTaxRecord: true,
      taxAmount: 3000,
    });

    await createExpense(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(maintCat._id),
      title: 'Plumbing Instalment 1',
      amount: 5000,
      expenseDate: `${monthStr}-06`,
      vendorName: 'Ramesh Plumber',
      paymentStatus: 'Partially Paid',
      initialPaidAmount: 2000,
      paymentMethod: 'Cash',
    });

    // 4. Financial Overview (Rent Income - Recorded Expenses, GST separate)
    await RentRecord.create({
      residentId: new mongoose.Types.ObjectId(),
      propertyId: pgA1._id,
      roomId: new mongoose.Types.ObjectId(),
      rentMonth: monthStr,
      rentAmount: 50000,
      totalPayable: 50000,
      amountPaid: 50000,
      outstandingAmount: 0,
      status: 'Paid',
      dueDate: new Date(),
    });

    const dashPortfolio = await getExpenseDashboard(ownerAToken, { month: monthStr });
    assert.equal(dashPortfolio.kpis.totalExpenses, 37000); // 20000 + 9000 + 3000 + 5000
    assert.equal(dashPortfolio.kpis.totalPaidExpenses, 25000); // 20000 + 0 + 3000 + 2000
    assert.equal(dashPortfolio.kpis.totalPendingExpenses, 9000);
    assert.equal(dashPortfolio.kpis.totalPartiallyPaidRemaining, 3000);
    assert.equal(dashPortfolio.propertyBreakdown.length, 2, 'Portfolio shows both PG A1 and PG A2');
    assert.equal(dashPortfolio.financialOverview.totalRentIncome, 50000);
    assert.equal(dashPortfolio.financialOverview.gstTaxRecordsTotal, 3000);
    assert.equal(dashPortfolio.financialOverview.operatingExpenses, 34000);
    assert.equal(dashPortfolio.financialOverview.operatingSurplus, 13000); // 50000 - 37000

    // 5. Recurring Expenses + Idempotent Generation + Pause/Stop
    const rule = await createRecurringExpense(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(maintCat._id),
      title: 'Monthly Security Guard Contract',
      amount: 15000,
      vendorName: 'Shield Security',
      frequency: 'Monthly',
      startDate: `${monthStr}-01`,
      creationMode: 'RequireConfirmation',
    });
    assert.ok(rule);

    // Run generator a second time for same period -> MUST NOT duplicate!
    const run2 = await processRecurringExpensesAndDueAlerts({ propertyIds: [pgA1._id, pgA2._id] });
    assert.equal(run2.generatedRecurringCount, 0, 'Duplicate recurring expense must NOT be created');

    const paused = await updateRecurringExpense(ownerAToken, String((rule as any)._id), { status: 'Paused' });
    assert.equal(paused.status, 'Paused');

    // Notification Deduplication check
    const notifCount1 = await Notification.countDocuments({ type: 'Expense' });
    assert.ok(notifCount1 >= 3, 'Should have recurring + overdue + partial balance alerts');
    await processRecurringExpensesAndDueAlerts({ propertyIds: [pgA1._id, pgA2._id] });
    const notifCount2 = await Notification.countDocuments({ type: 'Expense' });
    assert.equal(notifCount2, notifCount1, 'Duplicate expense notifications must be prevented');

    // 6. Reports & Excel generation
    const repCat = await getExpenseReports(ownerAToken, { reportType: 'category', month: monthStr });
    assert.ok(repCat.summaryRows.length >= 4);
    const xlsxBuf = generateExcelBuffer([{ sheetName: 'Expenses', rows: repCat.records }]);
    assert.ok(Buffer.isBuffer(xlsxBuf) && xlsxBuf.length > 100);

    // 7. File Upload Validation Check (reject spoofed executable disguised as PDF)
    assert.throws(
      () => validateInvoiceFile('application/pdf', 12, Buffer.from('MZ9000000000')),
      /does not match a valid PDF/
    );

    // 8. Archive vs Delete preservation
    const expList = await listExpenses(ownerAToken, { propertyId: String(pgA1._id), month: monthStr });
    const archivedRes = await archiveOrDeleteExpense(ownerAToken, String(partialExpRes.expense._id), false);
    assert.equal(archivedRes.archived, true);
    const detailsAfterArchive = await getExpenseDetails(ownerAToken, String(partialExpRes.expense._id));
    assert.equal(detailsAfterArchive.payments.length, 2, 'Archived expense preserves payment history');
    assert.ok(expList.expenses.length >= 3);

    // 9. Strict Security & Multi-Tenant Isolation
    await assert.rejects(() => listExpenses(residentToken, {}), /restricted to authorized PG Owners/);
    await assert.rejects(() => listExpenses(staffNoPermToken, {}), /does not have permission/);
    await assert.rejects(() => listExpenses(staffAllowedToken, { propertyId: String(pgA2._id) }), /does not belong/);
    await assert.rejects(() => listExpenses(ownerBToken, { propertyId: String(pgA1._id) }), /does not belong/);
    await assert.rejects(() => getExpenseDetails(ownerBToken, String(partialExpRes.expense._id)), /Forbidden/);

    // Allowed staff CAN view/manage assigned PG A1 expenses
    const staffList = await listExpenses(staffAllowedToken, { propertyId: String(pgA1._id) });
    assert.ok(staffList.expenses.length >= 2);

    // 10. Housekeeper & Staff Salary Tracking (create profile -> advance ₹4,000 -> remaining ₹6,000)
    const hk = await createStaffProfile(ownerAToken, {
      propertyId: String(pgA1._id),
      fullName: 'Sunita Devi',
      roleTitle: 'Housekeeper',
      phone: '9876500001',
      monthlySalary: 10000,
      defaultPaymentMethod: 'Cash',
    });
    assert.ok(hk);

    await recordStaffSalaryPayment(ownerAToken, String((hk as any)._id), {
      month: monthStr,
      amount: 4000,
      paymentMethod: 'Cash',
      notes: 'Mid-month advance',
      idempotencyKey: 'hk-adv-1',
    });
    const trackerMid = await listStaffSalaryTracker(ownerAToken, {
      propertyId: String(pgA1._id),
      month: monthStr,
    });
    assert.equal(trackerMid.summary.totalMonthlyPayroll, 10000);
    assert.equal(trackerMid.summary.totalPaidThisMonth, 4000);
    assert.equal(trackerMid.summary.totalRemainingThisMonth, 6000);
    assert.equal(trackerMid.staff[0].paymentStatus, 'Partially Paid');

    await recordStaffSalaryPayment(ownerAToken, String((hk as any)._id), {
      month: monthStr,
      amount: 6000,
      paymentMethod: 'UPI',
      paymentReference: 'UPIHK100',
      idempotencyKey: 'hk-final-2',
    });
    const trackerDone = await listStaffSalaryTracker(ownerAToken, {
      propertyId: String(pgA1._id),
      month: monthStr,
    });
    assert.equal(trackerDone.summary.totalPaidThisMonth, 10000);
    assert.equal(trackerDone.summary.totalRemainingThisMonth, 0);
    assert.equal(trackerDone.staff[0].paymentStatus, 'Paid');
    assert.equal(trackerDone.staff[0].payments.length, 2);

    // Owner B cannot pay Owner A's housekeeper
    await assert.rejects(
      () => recordStaffSalaryPayment(ownerBToken, String((hk as any)._id), { month: monthStr, amount: 1000 }),
      /Forbidden/
    );

    // 11. Extended Staff Management: Daily Salary + UPI Intent (PENDING until UTR confirmed) + Staff Salary Access Control
    const dailyStaff: any = await createStaffProfile(ownerAToken, {
      propertyId: String(pgA1._id),
      fullName: 'Ramesh Kumar',
      roleTitle: 'Security Guard',
      phone: '9876500009',
      email: 'ramesh@pg.com',
      salaryType: 'Daily',
      monthlySalary: 500, // Rs 500/day
      salaryDueDay: 7,
      upiId: 'ramesh.guard@okicici',
      bankDetails: {
        accountName: 'Ramesh Kumar',
        bankName: 'HDFC Bank',
        accountNumber: '123456789012',
        ifscCode: 'HDFC0001234',
      },
      emergencyContact: { name: 'Meena', phone: '9876500010', relation: 'Spouse' },
    });
    assert.equal(dailyStaff.bankDetails.accountNumberMasked, 'XXXXXXXX9012', 'Bank account must be masked');
    assert.equal((dailyStaff.bankDetails as any).accountNumberEncrypted, undefined, 'Encrypted bank account must not be selected by default');

    // Staff without salary permission MUST be blocked from accessing payroll endpoints
    await assert.rejects(
      () => listStaffSalaryTracker(staffAllowedToken, { propertyId: String(pgA1._id) }),
      /payroll permission/
    );

    // Generate Monthly Salary Dues cleanly (20 days worked * 500 + 1000 bonus - 500 advance = 10500)
    const duesRes = await generateMonthlySalaryDues(ownerAToken, {
      month: monthStr,
      propertyId: String(pgA1._id),
      staffIds: [String(dailyStaff._id)],
      adjustments: {
        [String(dailyStaff._id)]: {
          daysWorked: 20,
          bonusAmount: 1000,
          advanceDeduction: 500,
          adjustmentReason: '20 days duty + festival bonus - advance',
        },
      },
    });
    assert.equal(duesRes.createdCount, 1);
    assert.equal(duesRes.expenses[0].amount, 10500);

    // Generating dues again for same month MUST skip without duplicating
    const duesDup = await generateMonthlySalaryDues(ownerAToken, {
      month: monthStr,
      propertyId: String(pgA1._id),
      staffIds: [String(dailyStaff._id)],
    });
    assert.equal(duesDup.createdCount, 0);
    assert.equal(duesDup.skippedExistingCount, 1);

    // Initiate UPI Intent -> creates PENDING ExpensePayment, MUST NOT mark salary Paid yet!
    const staffUpiIntent = await createStaffSalaryUpiIntent(ownerAToken, String(dailyStaff._id), {
      month: monthStr,
      amount: 10500,
    });
    assert.ok(staffUpiIntent.upiUri.startsWith('upi://pay?'));
    assert.equal(staffUpiIntent.payment.paymentStatus, 'PENDING');

    const staffDetailBeforeConfirm = await getStaffDetailsWithHistory(ownerAToken, String(dailyStaff._id));
    assert.equal(staffDetailBeforeConfirm.totalPaidLifetime, 0, 'PENDING UPI intent must NOT count as paid');
    assert.equal(staffDetailBeforeConfirm.salaryLedgers[0].paymentStatus, 'Pending');

    // Confirm without UTR or proof MUST fail
    await assert.rejects(
      () => confirmExpensePayment(ownerAToken, String(staffUpiIntent.payment._id), { action: 'confirm' }),
      /UTR/
    );

    // Confirm with valid UTR transitions PENDING -> CONFIRMED and updates balance cleanly
    const confirmedStaffPay = await confirmExpensePayment(ownerAToken, String(staffUpiIntent.payment._id), {
      action: 'confirm',
      paymentReference: 'UTR435612349901',
    });
    assert.equal(confirmedStaffPay.payment.paymentStatus, 'CONFIRMED');
    assert.equal(confirmedStaffPay.expense!.paymentStatus, 'Paid');
    assert.equal(confirmedStaffPay.expense!.remainingAmount, 0);

    // Re-confirming same UPI transaction is idempotent
    const replayConfirm = await confirmExpensePayment(ownerAToken, String(staffUpiIntent.payment._id), {
      action: 'confirm',
      paymentReference: 'UTR435612349901',
    });
    assert.equal(replayConfirm.idempotentReplay, true);

    // 12. Service Provider (Housekeeping Agency) + UPI Intent + Confirm
    const provider: any = await createServiceProvider(ownerAToken, {
      propertyId: String(pgA1._id),
      providerName: 'CleanCare Agency',
      phone: '9988776655',
      serviceCategoryName: 'Housekeeping',
      agreedAmount: 6500,
      paymentFrequency: 'Monthly',
      upiId: 'cleancare@ybl',
    });
    const provUpi = await createServiceProviderUpiIntent(ownerAToken, String(provider._id), {
      amount: 3500,
      totalBillAmount: 6500,
      title: 'Deep Cleaning Service',
    });
    assert.equal(provUpi.payment.paymentStatus, 'PENDING');
    await confirmExpensePayment(ownerAToken, String(provUpi.payment._id), {
      action: 'confirm',
      paymentReference: 'UTR9988776655',
    });
    const provList = await listServiceProviders(ownerAToken, { propertyId: String(pgA1._id) });
    const cleanCareRow: any = provList.providers.find((p: any) => String(p._id) === String(provider._id));
    assert.equal(cleanCareRow.paidThisMonth, 3500);
    assert.equal(cleanCareRow.pendingAmount, 3000);
    const provHist = await getServiceProviderDetails(ownerAToken, String(provider._id));
    assert.equal(provHist.payments.length, 1);

    // 13. Variable Utility Bills & Previous Bills Review
    await createExpense(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(electricityCat._id),
      expenseSection: 'utility_bill',
      title: 'Electricity Bill Prev',
      vendorName: 'MSEDCL',
      consumerAccountNumber: 'MTR-1001',
      billingPeriod: '2026-10',
      amount: 4200,
      expenseDate: '2026-10-10',
      paymentStatus: 'Paid',
    });
    const prevBills = await getPreviousBillsForReview(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(electricityCat._id),
      consumerAccountNumber: 'MTR-1001',
    });
    assert.ok(prevBills.length >= 1, 'Previous bills review must return prior MSEDCL bill');

    // 14. Variable Recurring Bill Reminder (MUST NOT auto-create fixed amount expense!) + Month-End Summary
    await updateExpenseSettings(ownerAToken, {
      remindDaysBeforeBill: 5,
      sendMonthEndSummary: true,
    });
    await createRecurringExpense(ownerAToken, {
      propertyId: String(pgA1._id),
      categoryId: String(electricityCat._id),
      targetType: 'utility_bill',
      title: 'Monthly Meter Electricity Variable',
      vendorName: 'MSEDCL',
      amount: 4200,
      isVariableAmount: true,
      autoGenerateExpense: false,
      frequency: 'Monthly',
      startDate: `${monthStr}-01`,
    });
    const varLogs = await ExpenseNotificationLog.find({
      ownerId: ownerA._id,
      notificationType: 'VARIABLE_BILL_REMINDER',
    });
    assert.equal(varLogs.length, 1, 'Variable bill rule must send reminder rather than guessing amount');

    const monthSummaryRun = await processRecurringExpensesAndDueAlerts({
      propertyIds: [pgA1._id, pgA2._id],
      forceMonthEndSummary: true,
    });
    assert.equal(monthSummaryRun.monthEndSummariesSent, 1);
    const monthSummaryRun2 = await processRecurringExpensesAndDueAlerts({
      propertyIds: [pgA1._id, pgA2._id],
      forceMonthEndSummary: true,
    });
    assert.equal(monthSummaryRun2.monthEndSummariesSent, 0, 'Month-end summary must NOT duplicate');

    const allLogs = await listExpenseNotificationLogs(ownerAToken, {});
    assert.ok(allLogs.length >= 2);

    // 15. Audited Payment Correction & Unified Payment History & Specialized Reports
    const corrected = await correctExpensePayment(ownerAToken, String(provUpi.payment._id), {
      amount: 3600,
      reason: 'Bank surcharge adjusted per receipt',
    });
    assert.equal(corrected.payment.correctionHistory.length, 1);
    assert.equal(corrected.expense.amountPaid, 3600);
    assert.equal(corrected.expense.remainingAmount, 2900);

    const unified = await listUnifiedPaymentHistory(ownerAToken, { propertyId: String(pgA1._id) });
    assert.ok(unified.payments.length >= 4);

    // Staff without salary perm CANNOT run staff-salary report or see staff payments in unified ledger
    await assert.rejects(
      () => getExpenseReports(staffAllowedToken, { reportType: 'staff-salary' }),
      /payroll permission/
    );
    const staffReportOwner = await getExpenseReports(ownerAToken, {
      reportType: 'staff-salary',
      month: monthStr,
    });
    assert.ok(staffReportOwner.records.length >= 2);

    console.log('ALL EXPENSE MANAGEMENT INTEGRATION TESTS PASSED!');
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
