import { connectDB } from '@/lib/db';
import { RentRecord } from '@/models/RentRecord';
import { ResidentProfile } from '@/models/ResidentProfile';
import { AppSettings } from '@/models/AppSettings';
import { createInAppNotification } from '@/lib/notifications';
import { logAudit } from '@/lib/audit';
import {
  getCycleForBillingMonth,
  getActiveCycleAsOfDate,
  evaluateCycleRentStatus,
  parseISTCalendarDate,
  compareCalendarDates,
} from '@/lib/rentCycle';
import { computeResidentPlanCharges } from '@/lib/paymentPlans';

export async function generateMonthlyRentForActiveResidents({
  billingMonth,
  adminId,
  adminName,
  onlyStartedCycles = false,
  propertyIds,
}: {
  billingMonth: string; // "YYYY-MM"
  adminId?: string;
  adminName?: string;
  onlyStartedCycles?: boolean;
  propertyIds?: any[];
}) {
  await connectDB();
  const residentQuery: any = {
    status: { $in: ['Active', 'Notice Period'] },
  };
  if (propertyIds !== undefined) {
    residentQuery.propertyId = { $in: propertyIds };
  }
  const activeResidents = await ResidentProfile.find(residentQuery);

  const now = new Date();
  const todayCal = parseISTCalendarDate(now);
  const generatedRecords: any[] = [];
  const skippedRecords: string[] = [];

  for (const resident of activeResidents) {
    const cycle = onlyStartedCycles
      ? getActiveCycleAsOfDate(resident.joiningDate || now, now)
      : getCycleForBillingMonth(resident.joiningDate || now, billingMonth);

    const targetRentMonth = cycle.rentMonth;

    // Skip if cycle hasn't started yet when running in automated mode
    if (onlyStartedCycles) {
      const startCal = parseISTCalendarDate(cycle.cycleStartDate);
      if (compareCalendarDates(todayCal, startCal) < 0) {
        skippedRecords.push(`${resident.fullName} (cycle not started)`);
        continue;
      }
    }

    // Skip if resident has already paid through this cycle via Quarterly/Yearly plan
    if (resident.paidUntilDate) {
      const paidUntilCal = parseISTCalendarDate(resident.paidUntilDate);
      const cycleEndCal = parseISTCalendarDate(cycle.cycleEndDate);
      if (compareCalendarDates(paidUntilCal, cycleEndCal) >= 0) {
        skippedRecords.push(`${resident.fullName} (covered by active multi-month plan)`);
        continue;
      }
    }

    // Check if rent record already exists for this month
    const existing = await RentRecord.findOne({
      residentId: resident._id,
      rentMonth: targetRentMonth,
    });

    if (existing) {
      skippedRecords.push(resident.fullName);
      continue;
    }

    // Calculate previous unpaid outstanding from prior cycles that are due/past-reminder
    const previousUnpaidRecords = await RentRecord.find({
      residentId: resident._id,
      rentMonth: { $lt: targetRentMonth },
      outstandingAmount: { $gt: 0 },
    });
    const previousOutstanding = previousUnpaidRecords.reduce((acc, curr) => acc + curr.outstandingAmount, 0);

    const appSettings = await AppSettings.findOne(
      resident.organizationId ? { organizationId: resident.organizationId } : {}
    );
    const planCharges = computeResidentPlanCharges({
      monthlyRent: resident.monthlyRent,
      planType: resident.paymentPlan || 'monthly',
      appSettings,
      startMonth: targetRentMonth,
    });
    const rentAmount = planCharges.subtotal;
    const totalPayable = planCharges.netRentPayable + previousOutstanding;

    const initialStatus = evaluateCycleRentStatus({
      asOfDate: now,
      reminderStartDate: cycle.reminderStartDate,
      dueDate: cycle.dueDate,
      amountPaid: 0,
      totalPayable,
      currentStatus: 'Upcoming',
    });

    const record = await RentRecord.create({
      residentId: resident._id,
      propertyId: resident.propertyId,
      roomId: resident.roomId,
      bedId: resident.bedId,
      rentMonth: targetRentMonth,
      planType: planCharges.planType,
      planDurationMonths: planCharges.durationMonths,
      periodCoveredStart: planCharges.periodStart,
      periodCoveredEnd: planCharges.periodEnd,
      planDiscountAmount: planCharges.discountAmount,
      cycleStartDate: cycle.cycleStartDate,
      cycleEndDate: cycle.cycleEndDate,
      reminderStartDate: cycle.reminderStartDate,
      rentAmount,
      dueDate: cycle.dueDate,
      previousOutstanding,
      totalPayable,
      amountPaid: 0,
      outstandingAmount: totalPayable,
      status: initialStatus,
    });

    generatedRecords.push(record);

    // Only notify immediately if we are already inside the reminder window (>= reminderStartDate)
    if (initialStatus !== 'Upcoming') {
      try {
        await createInAppNotification({
          recipientId: resident.userId,
          title: `Rent Due for ${targetRentMonth}`,
          message: `Dear ${resident.fullName}, your rent of ₹${rentAmount.toLocaleString('en-IN')} for ${targetRentMonth} is due by ${cycle.dueDate.toLocaleDateString('en-IN')}. Outstanding balance: ₹${totalPayable.toLocaleString('en-IN')}. Please submit payment.`,
          type: 'Rent',
          referenceId: record._id.toString(),
        });
      } catch (notifErr: any) {
        console.error('[RentService] Error dispatching rent notification:', notifErr.message);
      }
    }
  }

  if (adminId && adminName) {
    await logAudit({
      action: 'Batch Rent Generated',
      module: 'Rent',
      recordId: billingMonth,
      adminId,
      adminName,
      newValues: {
        billingMonth,
        generatedCount: generatedRecords.length,
        skippedCount: skippedRecords.length,
      },
    });
  }

  return { generatedRecords, skippedRecords };
}

export async function getRentRecords(filters: {
  propertyId?: string;
  propertyIds?: any[];
  residentId?: string;
  rentMonth?: string;
  status?: string;
} = {}) {
  await connectDB();

  // If residentId is passed, auto-ensure active occupancy cycle record exists and sync live status
  if (filters.residentId) {
    try {
      const resident = await ResidentProfile.findById(filters.residentId);
      if (resident && resident.status !== 'Vacated') {
        const now = new Date();
        const activeCycle = getActiveCycleAsOfDate(resident.joiningDate || now, now);
        const currentMonth = activeCycle.rentMonth;

        // Check if resident is covered by active multi-month plan
        let isCoveredByMultiMonth = false;
        if (resident.paidUntilDate) {
          const paidUntilCal = parseISTCalendarDate(resident.paidUntilDate);
          const cycleEndCal = parseISTCalendarDate(activeCycle.cycleEndDate);
          if (compareCalendarDates(paidUntilCal, cycleEndCal) >= 0) {
            isCoveredByMultiMonth = true;
          }
        }

        const existingCurrent = await RentRecord.findOne({
          residentId: resident._id,
          rentMonth: currentMonth,
        });

        if (!existingCurrent && !isCoveredByMultiMonth) {
          const prevUnpaid = await RentRecord.find({
            residentId: resident._id,
            rentMonth: { $lt: currentMonth },
            outstandingAmount: { $gt: 0 },
          });
          const previousOutstanding = prevUnpaid.reduce((acc, curr) => acc + curr.outstandingAmount, 0);

          const appSettings = await AppSettings.findOne(
            resident.organizationId ? { organizationId: resident.organizationId } : {}
          );
          const planCharges = computeResidentPlanCharges({
            monthlyRent: resident.monthlyRent || 0,
            planType: resident.paymentPlan || 'monthly',
            appSettings,
            startMonth: currentMonth,
          });
          const rentAmount = planCharges.subtotal;
          const totalPayable = planCharges.netRentPayable + previousOutstanding;
          const status = evaluateCycleRentStatus({
            asOfDate: now,
            reminderStartDate: activeCycle.reminderStartDate,
            dueDate: activeCycle.dueDate,
            amountPaid: 0,
            totalPayable,
            currentStatus: 'Upcoming',
          });

          await RentRecord.create({
            residentId: resident._id,
            propertyId: resident.propertyId,
            roomId: resident.roomId,
            bedId: resident.bedId,
            rentMonth: currentMonth,
            planType: planCharges.planType,
            planDurationMonths: planCharges.durationMonths,
            periodCoveredStart: planCharges.periodStart,
            periodCoveredEnd: planCharges.periodEnd,
            planDiscountAmount: planCharges.discountAmount,
            cycleStartDate: activeCycle.cycleStartDate,
            cycleEndDate: activeCycle.cycleEndDate,
            reminderStartDate: activeCycle.reminderStartDate,
            rentAmount,
            dueDate: activeCycle.dueDate,
            previousOutstanding,
            totalPayable,
            amountPaid: 0,
            outstandingAmount: totalPayable,
            status,
          });
        }

        // Sync live status (Upcoming -> Unpaid on reminderStartDate, Unpaid -> Overdue after dueDate)
        const openRecords = await RentRecord.find({
          residentId: resident._id,
          status: { $in: ['Upcoming', 'Unpaid', 'Partially Paid', 'Overdue'] },
        });
        for (const rec of openRecords) {
          const updatedStatus = evaluateCycleRentStatus({
            asOfDate: now,
            reminderStartDate: rec.reminderStartDate,
            dueDate: rec.dueDate,
            amountPaid: rec.amountPaid || 0,
            totalPayable: rec.totalPayable || 0,
            currentStatus: rec.status,
          });
          if (updatedStatus !== rec.status) {
            rec.status = updatedStatus;
            await rec.save();
          }
        }
      }
    } catch (e: any) {
      console.error('[RentService] Error auto-generating/syncing active cycle rent record:', e.message);
    }
  }

  const query: any = {};
  if (filters.propertyId) {
    query.propertyId = filters.propertyId;
  } else if (filters.propertyIds !== undefined) {
    query.propertyId = { $in: filters.propertyIds };
  }
  if (filters.residentId) query.residentId = filters.residentId;
  if (filters.rentMonth) query.rentMonth = filters.rentMonth;
  if (filters.status) query.status = filters.status;

  return RentRecord.find(query)
    .populate('residentId', 'fullName phone email joiningDate')
    .populate('propertyId', 'name')
    .populate('roomId', 'roomNumber')
    .populate('bedId', 'bedNumber')
    .sort({ rentMonth: -1, dueDate: -1 });
}

export async function adjustRent({
  rentRecordId,
  adjustmentAmount,
  adjustmentReason,
  adminId,
  adminName,
}: {
  rentRecordId: string;
  adjustmentAmount: number; // positive or negative
  adjustmentReason: string;
  adminId: string;
  adminName: string;
}) {
  await connectDB();
  const record = await RentRecord.findById(rentRecordId);
  if (!record) throw new Error('Rent record not found');

  const prevPayable = record.totalPayable;
  record.adjustmentAmount += adjustmentAmount;
  record.adjustmentReason = adjustmentReason;
  record.totalPayable += adjustmentAmount;
  record.outstandingAmount = Math.max(0, record.totalPayable - record.amountPaid);

  if (record.outstandingAmount === 0 && record.amountPaid >= record.totalPayable) {
    record.status = 'Paid';
  } else if (record.amountPaid > 0) {
    record.status = 'Partially Paid';
  }

  await record.save();

  await logAudit({
    action: 'Rent Adjusted',
    module: 'Rent',
    recordId: rentRecordId,
    adminId,
    adminName,
    previousValues: { totalPayable: prevPayable },
    newValues: { adjustmentAmount, newTotalPayable: record.totalPayable, adjustmentReason },
  });

  return record;
}
