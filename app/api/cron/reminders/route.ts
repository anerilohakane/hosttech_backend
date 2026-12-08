import { NextRequest, NextResponse } from 'next/server';
import { connectDB } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { RentRecord } from '@/models/RentRecord';
import { ResidentProfile } from '@/models/ResidentProfile';
import { PGProperty } from '@/models/PGProperty';
import { AppSettings } from '@/models/AppSettings';
import { createInAppNotification } from '@/lib/notifications';
import { generateMonthlyRentForActiveResidents } from '@/services/rentService';
import { sendRentReminderEmail } from '@/lib/emailService';
import {
  getCycleForBillingMonth,
  parseISTCalendarDate,
  compareCalendarDates,
  evaluateCycleRentStatus,
} from '@/lib/rentCycle';

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization');
    const secret = process.env.CRON_SECRET || 'pg_cron_secure_key_12345';

    const isCronSecret = authHeader === `Bearer ${secret}`;
    const user = requireAuth(req);
    const isAdmin = !('error' in user) && user.user.role === 'admin';

    if (!isCronSecret && !isAdmin) {
      return NextResponse.json({ error: 'Unauthorized: Admin or valid cron secret required' }, { status: 401 });
    }

    await connectDB();
    const now = new Date();
    const todayCal = parseISTCalendarDate(now);
    const currentBillingMonth = `${todayCal.year}-${String(todayCal.month + 1).padStart(2, '0')}`;

    // 1. Ensure active occupancy cycle rent records exist (only cycles that have actually started)
    const rentGenResult = await generateMonthlyRentForActiveResidents({
      billingMonth: currentBillingMonth,
      adminName: 'Automated Cron Scheduler',
      onlyStartedCycles: true,
    });

    // 2. Scheduled Rent Reminders based on Occupancy Date Cycle
    // Rule: Occupied on 1 Jan -> cycle completes 1 Feb -> reminder hits from 29 Jan onwards, pay till 2 Feb
    const openRentRecords = await RentRecord.find({
      status: { $in: ['Upcoming', 'Unpaid', 'Partially Paid', 'Overdue'] },
      outstandingAmount: { $gt: 0 },
    })
      .populate('residentId')
      .populate('propertyId');

    const appSettings = await AppSettings.findOne();
    const defaultUpi = appSettings?.upiId || 'pgpay@upi';

    let inAppRemindersSent = 0;
    let emailsSent = 0;

    let forceSendAll = false;
    try {
      const body = await req.json().catch(() => ({}));
      if (body?.forceSendAll) forceSendAll = true;
    } catch {
      // no body
    }

    for (const record of openRentRecords) {
      const resident: any = record.residentId;
      if (!resident || resident.status === 'Vacated') continue;

      // Resolve cycle dates (prefer stored reminderStartDate/dueDate, fallback to joiningDate cycle)
      const fallbackCycle = getCycleForBillingMonth(resident.joiningDate || now, record.rentMonth);
      const reminderStartDate = record.reminderStartDate || fallbackCycle.reminderStartDate;
      const dueDate = record.dueDate || fallbackCycle.dueDate;

      const reminderStartCal = parseISTCalendarDate(reminderStartDate);
      const dueCal = parseISTCalendarDate(dueDate);

      // Sync status accurately (Upcoming -> Unpaid on reminderStartDate; Unpaid -> Overdue after dueDate)
      const nextStatus = evaluateCycleRentStatus({
        asOfDate: now,
        reminderStartDate,
        dueDate,
        amountPaid: record.amountPaid || 0,
        totalPayable: record.totalPayable || 0,
        currentStatus: record.status,
      });

      if (nextStatus !== record.status) {
        record.status = nextStatus;
        await record.save();
      }

      // Check if today is >= reminderStartDate (e.g. 29 Jan onwards for a 1 Jan joiner)
      const isInReminderWindow = compareCalendarDates(todayCal, reminderStartCal) >= 0;
      const isOverdue = compareCalendarDates(todayCal, dueCal) > 0;

      // Avoid sending duplicate reminders on the same IST calendar day unless forced
      let alreadySentToday = false;
      if (record.lastReminderSentAt) {
        const lastSentCal = parseISTCalendarDate(record.lastReminderSentAt);
        alreadySentToday = compareCalendarDates(todayCal, lastSentCal) === 0;
      }

      const shouldSend = forceSendAll || (isInReminderWindow && !alreadySentToday);

      if (shouldSend) {
        const formattedDueDate = new Date(dueDate).toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        });

        const title = isOverdue
          ? `OVERDUE NOTICE: Rent for ${record.rentMonth}`
          : `Rent Reminder: ${record.rentMonth} (Due till ${formattedDueDate})`;

        await createInAppNotification({
          recipientId: resident.userId,
          title,
          message: `Dear ${resident.fullName}, your rent of ₹${record.rentAmount.toLocaleString('en-IN')} for ${record.rentMonth} has an outstanding balance of ₹${record.outstandingAmount.toLocaleString('en-IN')}. Please pay by ${formattedDueDate}.`,
          type: 'Rent',
          referenceId: record._id.toString(),
        });
        inAppRemindersSent++;

        if (resident.email) {
          const property: any = record.propertyId;
          const pgName = property?.name || 'HostTech PG';

          let roomNumber = 'Assigned';
          if (resident.roomId) {
            const populatedResident = await ResidentProfile.findById(resident._id).populate('roomId');
            roomNumber = (populatedResident?.roomId as any)?.roomNumber || 'Assigned';
          }

          sendRentReminderEmail({
            toEmail: resident.email,
            tenantName: resident.fullName,
            pgName,
            roomNumber,
            rentMonth: record.rentMonth,
            baseRent: record.rentAmount || resident.monthlyRent,
            electricityAmount: record.electricityAmount || 0,
            maintenanceAmount: 0,
            totalPayable: record.totalPayable,
            amountPaid: record.amountPaid || 0,
            outstandingBalance: record.outstandingAmount,
            dueDate,
            upiId: defaultUpi,
          }).catch(err => {
            console.error(`[Rent Reminder Email Error] for ${resident.email}:`, err);
          });
          emailsSent++;
        }

        record.lastReminderSentAt = now;
        await record.save();
      }
    }

    // 3. Notify PG Owners whose subscription has < 7 days left or expired
    let subscriptionNotificationsSent = 0;
    try {
      const { Organization } = await import('@/models/Organization');
      const { ensureOwnerSubscriptionExpiryNotification } = await import(
        '@/services/subscriptionRenewalService'
      );
      const orgs = await Organization.find({ status: { $in: ['active', 'trial', 'expired'] } });
      for (const org of orgs) {
        const res = await ensureOwnerSubscriptionExpiryNotification(org, { forceSend: forceSendAll });
        if (res.notified) subscriptionNotificationsSent++;
      }
    } catch (subErr: any) {
      console.error('[Cron Subscription Expiry Reminder Error]:', subErr?.message || subErr);
    }

    return NextResponse.json({
      success: true,
      message: 'Scheduled occupancy-cycle cron execution completed',
      billingMonth: currentBillingMonth,
      rentGeneration: rentGenResult,
      inAppRemindersSent,
      emailsSent,
      subscriptionNotificationsSent,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
