import { connectDB } from '@/lib/db';
import { PGProperty } from '@/models/PGProperty';
import { Room } from '@/models/Room';
import { ResidentProfile } from '@/models/ResidentProfile';
import { RentRecord } from '@/models/RentRecord';
import { PaymentSubmission } from '@/models/PaymentSubmission';
import { PaymentReceipt } from '@/models/PaymentReceipt';
import { SecurityDeposit } from '@/models/SecurityDeposit';
import { Complaint } from '@/models/Complaint';
import { Expense } from '@/models/Expense';

export async function getAdminDashboardStats(
  propertyIdOrScope?: string | { propertyIds?: any[] },
  month?: string
) {
  await connectDB();
  const currentMonth = month || new Date().toISOString().slice(0, 7);

  const propertyId = typeof propertyIdOrScope === 'string' ? propertyIdOrScope : undefined;
  const propertyIds =
    typeof propertyIdOrScope === 'object' && propertyIdOrScope ? propertyIdOrScope.propertyIds : undefined;

  const propQuery = propertyId
    ? { _id: propertyId }
    : propertyIds !== undefined
    ? { _id: { $in: propertyIds } }
    : {};
  const relPropQuery = propertyId
    ? { propertyId }
    : propertyIds !== undefined
    ? { propertyId: { $in: propertyIds } }
    : {};

  // Properties, Rooms, Capacities
  const totalProperties = await PGProperty.countDocuments(propQuery);
  const rooms = await Room.find(relPropQuery);
  const totalRooms = rooms.length;

  // Total room capacity
  const totalCapacity = rooms.reduce((acc, r) => acc + (r.rentalType === 'Full Room (Single Tenant)' ? 1 : r.maxCapacity), 0);

  // Residents
  const activeResidents = await ResidentProfile.countDocuments({ ...relPropQuery, status: 'Active' });
  const noticeResidents = await ResidentProfile.countDocuments({ ...relPropQuery, status: 'Notice Period' });

  // Full vs Available Rooms
  let fullRooms = 0;
  let availableRooms = 0;
  for (const r of rooms) {
    const occupants = await ResidentProfile.countDocuments({
      roomId: r._id,
      status: { $in: ['Active', 'Notice Period'] },
    });
    const isFull = r.rentalType === 'Full Room (Single Tenant)' ? occupants >= 1 : occupants >= r.maxCapacity;
    if (isFull) fullRooms++;
    else availableRooms++;
  }

  // Rent for selected month
  const rentRecordsForMonth = await RentRecord.find({
    ...relPropQuery,
    rentMonth: currentMonth,
  });

  const totalRentForMonth = rentRecordsForMonth.reduce((acc, r) => acc + r.totalPayable, 0);
  const rentCollected = rentRecordsForMonth.reduce((acc, r) => acc + r.amountPaid, 0);
  const pendingRent = rentRecordsForMonth.reduce((acc, r) => acc + r.outstandingAmount, 0);

  // Overdue rent
  const today = new Date();
  const overdueRentRecords = await RentRecord.find({
    ...relPropQuery,
    rentMonth: currentMonth,
    outstandingAmount: { $gt: 0 },
    dueDate: { $lt: today },
  });
  const overdueRent = overdueRentRecords.reduce((acc, r) => acc + r.outstandingAmount, 0);

  // Security Deposit Total
  const deposits = await SecurityDeposit.find(relPropQuery);
  const securityDepositTotal = deposits.reduce((acc, d) => acc + d.depositReceived, 0);

  // Expenses for selected month (for Financial Overview on Owner Dashboard)
  const [expY, expM] = currentMonth.split('-').map(Number);
  const monthStartUtc = new Date(Date.UTC(expY, expM - 1, 1, 0, 0, 0, 0));
  const monthEndUtc = new Date(Date.UTC(expY, expM, 0, 23, 59, 59, 999));
  const monthExpenses = await Expense.find({
    ...relPropQuery,
    isArchived: false,
    expenseDate: { $gte: monthStartUtc, $lte: monthEndUtc },
  }).select('amount amountPaid remainingAmount isTaxRecord paymentStatus');

  const totalRecordedExpenses = Math.round(
    monthExpenses.reduce((acc, e) => acc + Number(e.amount || 0), 0) * 100
  ) / 100;
  const gstTaxRecordsTotal = Math.round(
    monthExpenses
      .filter((e: any) => Boolean(e.isTaxRecord))
      .reduce((acc, e) => acc + Number(e.amount || 0), 0) * 100
  ) / 100;
  const operatingExpenses = Math.round((totalRecordedExpenses - gstTaxRecordsTotal) * 100) / 100;
  const operatingSurplus = Math.round((rentCollected - totalRecordedExpenses) * 100) / 100;

  // Pending Payment Verifications (strictly scoped to owner residents)
  const ownerResidentDocs = await ResidentProfile.find(relPropQuery).select('_id');
  const ownerResidentIds = ownerResidentDocs.map((r) => r._id);
  const subScopeFilter =
    propertyId || propertyIds !== undefined ? { residentId: { $in: ownerResidentIds } } : {};

  const pendingVerifications = await PaymentSubmission.countDocuments({
    status: 'Pending',
    ...subScopeFilter,
  });

  // Plan Breakdown Statistics (Monthly, Quarterly, Yearly)
  const allActiveResidents = await ResidentProfile.find({ ...relPropQuery, status: 'Active' });
  const planBreakdown = {
    monthly: allActiveResidents.filter(r => (r.paymentPlan || 'monthly') === 'monthly').length,
    quarterly: allActiveResidents.filter(r => r.paymentPlan === 'quarterly').length,
    yearly: allActiveResidents.filter(r => r.paymentPlan === 'yearly').length,
  };

  // Plan-wise collection breakdown from receipts
  const allReceipts = await PaymentReceipt.find(relPropQuery);
  const totalCollectedAllTime = allReceipts.reduce((acc, r) => acc + (r.amount || 0), 0);
  const planCollection = {
    monthly: allReceipts.filter(r => (r.planType || 'monthly') === 'monthly').reduce((acc, r) => acc + (r.amount || 0), 0),
    quarterly: allReceipts.filter(r => r.planType === 'quarterly').reduce((acc, r) => acc + (r.amount || 0), 0),
    yearly: allReceipts.filter(r => r.planType === 'yearly').reduce((acc, r) => acc + (r.amount || 0), 0),
    totalCollected: totalCollectedAllTime,
  };

  // Recent Data
  const recentResidents = await ResidentProfile.find(relPropQuery)
    .populate('propertyId', 'name')
    .populate('roomId', 'roomNumber rentalType')
    .sort({ createdAt: -1 })
    .limit(5);

  const recentPayments = await PaymentSubmission.find(subScopeFilter)
    .populate('residentId', 'fullName phone')
    .sort({ createdAt: -1 })
    .limit(5);

  const recentComplaints = await Complaint.find(relPropQuery)
    .populate('residentId', 'fullName')
    .sort({ createdAt: -1 })
    .limit(5);

  return {
    currentMonth,
    summaryCards: {
      totalProperties,
      totalRooms,
      totalCapacity,
      fullRooms,
      availableRooms,
      activeResidents,
      noticeResidents,
      totalRentForMonth,
      rentCollected,
      pendingRent,
      overdueRent,
      securityDepositTotal,
      pendingPaymentVerification: pendingVerifications,
      totalRecordedExpenses,
      operatingExpenses,
      gstTaxRecordsTotal,
      operatingSurplus,
      planBreakdown,
      planCollection,
    },
    recentResidents,
    recentPayments,
    recentComplaints,
  };
}

export async function getRentReport(filters: { propertyId?: string; propertyIds?: any[]; month?: string }) {
  await connectDB();
  const query: any = {};
  if (filters.propertyId) {
    query.propertyId = filters.propertyId;
  } else if (filters.propertyIds !== undefined) {
    query.propertyId = { $in: filters.propertyIds };
  }
  if (filters.month) query.rentMonth = filters.month;

  return RentRecord.find(query)
    .populate('residentId', 'fullName phone email')
    .populate('propertyId', 'name')
    .populate('roomId', 'roomNumber rentalType')
    .sort({ rentMonth: -1 });
}

export async function getCollectionReport(filters: { propertyId?: string; propertyIds?: any[]; paymentMethod?: string }) {
  await connectDB();
  const query: any = {};
  if (filters.propertyId) {
    query.propertyId = filters.propertyId;
  } else if (filters.propertyIds !== undefined) {
    query.propertyId = { $in: filters.propertyIds };
  }
  if (filters.paymentMethod) query.paymentMethod = filters.paymentMethod;

  return PaymentReceipt.find(query)
    .populate('residentId', 'fullName phone')
    .populate('propertyId', 'name')
    .sort({ paymentDate: -1 });
}
