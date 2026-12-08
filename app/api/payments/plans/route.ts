import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { assertResidentOwnership, ScopeHttpError } from '@/lib/ownerScope';
import { connectDB } from '@/lib/db';
import { ResidentProfile } from '@/models/ResidentProfile';
import { Room } from '@/models/Room';
import { AppSettings } from '@/models/AppSettings';
import { RentRecord } from '@/models/RentRecord';
import { calculatePeriod, PaymentPlanOption } from '@/lib/paymentPlans';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    await connectDB();
    const url = new URL(req.url);
    let residentId = url.searchParams.get('residentId');
    const rentRecordId = url.searchParams.get('rentRecordId');

    if (auth.user.role === 'resident') {
      residentId = auth.user.residentId;
    }

    if (!residentId) {
      return NextResponse.json({ error: 'Resident ID is required' }, { status: 400 });
    }

    await assertResidentOwnership(auth.user, residentId);

    const resident = await ResidentProfile.findById(residentId).populate('roomId');
    if (!resident) {
      return NextResponse.json({ error: 'Resident profile not found' }, { status: 404 });
    }

    // 1. Validation & Room Rent Verification
    // Rule: Fetch actual monthly rent from the tenant's assigned room and resident profile
    if (!resident.roomId) {
      return NextResponse.json(
        { error: 'Resident does not have an assigned room. Please contact management.' },
        { status: 400 }
      );
    }

    const room: any = resident.roomId;
    // Room's monthly rent: use assigned room's rent or resident profile monthlyRent
    const monthlyRent = resident.monthlyRent || room.defaultRent || 0;
    if (monthlyRent <= 0) {
      return NextResponse.json(
        { error: 'Assigned room rent is invalid or missing. Please contact management.' },
        { status: 400 }
      );
    }

    // Check electricity if there is a pending rent record
    let currentRentRecord = null;
    let electricityAmount = 0;
    let startMonth = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

    if (rentRecordId) {
      currentRentRecord = await RentRecord.findById(rentRecordId);
    } else {
      currentRentRecord = await RentRecord.findOne({
        residentId: resident._id,
        status: { $in: ['Upcoming', 'Unpaid', 'Partially Paid', 'Verification Pending', 'Overdue'] },
      }).sort({ rentMonth: 1 });
    }

    if (currentRentRecord) {
      startMonth = currentRentRecord.rentMonth;
      electricityAmount = currentRentRecord.electricityAmount || 0;
    }

    // Fetch configured plan discounts scoped to resident's organization if enabled by admin in AppSettings
    const settings = await AppSettings.findOne(
      resident.organizationId ? { organizationId: resident.organizationId } : {}
    );
    const discountsAllowed = settings?.planDiscounts?.enablePlanDiscounts === true;
    const discounts = discountsAllowed
      ? (settings?.planDiscounts || {
          monthlyDiscountPercent: 0,
          quarterlyDiscountPercent: 0,
          yearlyDiscountPercent: 0,
        })
      : {
          monthlyDiscountPercent: 0,
          quarterlyDiscountPercent: 0,
          yearlyDiscountPercent: 0,
        };

    // Calculate the three plans
    const plansConfig: Array<{
      type: 'monthly' | 'quarterly' | 'yearly';
      months: number;
      label: string;
      discountPct: number;
      isRecommended?: boolean;
    }> = [
      {
        type: 'monthly',
        months: 1,
        label: 'Monthly (1 Month)',
        discountPct: discounts.monthlyDiscountPercent || 0,
      },
      {
        type: 'quarterly',
        months: 6,
        label: 'Quarterly (6 Months)',
        discountPct: discounts.quarterlyDiscountPercent || 0,
        isRecommended: true,
      },
      {
        type: 'yearly',
        months: 12,
        label: 'Yearly (12 Months)',
        discountPct: discounts.yearlyDiscountPercent || 0,
      },
    ];

    const assignedPlanType: 'monthly' | 'quarterly' | 'yearly' =
      (currentRentRecord?.planType as any) || (resident.paymentPlan as any) || 'monthly';

    const plans: PaymentPlanOption[] = plansConfig.map((p) => {
      const period = calculatePeriod(startMonth, p.months);
      // If active rent record already matches this plan with an Admin-agreed custom amount, preserve it
      const matchesAgreedRecord =
        currentRentRecord &&
        (currentRentRecord.planType || 'monthly') === p.type &&
        Number(currentRentRecord.rentAmount || 0) > 0;

      const subtotal = matchesAgreedRecord ? Number(currentRentRecord.rentAmount) : monthlyRent * p.months;
      const discountAmount = matchesAgreedRecord
        ? Number(currentRentRecord.planDiscountAmount || 0)
        : Math.round((subtotal * p.discountPct) / 100);
      const amountPaidOnRecord = matchesAgreedRecord ? Number(currentRentRecord.amountPaid || 0) : 0;
      const prevOutstanding = matchesAgreedRecord ? Number(currentRentRecord.previousOutstanding || 0) : 0;
      const adjAmount = matchesAgreedRecord ? Number(currentRentRecord.adjustmentAmount || 0) : 0;
      const computedGrossPayable = Math.max(
        0,
        subtotal - discountAmount + electricityAmount + prevOutstanding + adjAmount
      );
      const netDuePayable = matchesAgreedRecord
        ? Number(
            currentRentRecord.outstandingAmount !== undefined
              ? currentRentRecord.outstandingAmount
              : Math.max(0, computedGrossPayable - amountPaidOnRecord)
          )
        : computedGrossPayable;

      return {
        planType: p.type,
        durationMonths: p.months,
        monthlyRent: matchesAgreedRecord ? Math.round(subtotal / p.months) : monthlyRent,
        subtotal,
        discountPercent: matchesAgreedRecord ? 0 : p.discountPct,
        discountAmount,
        electricityAmount,
        amountPaid: amountPaidOnRecord,
        totalPayable: netDuePayable,
        periodStart: period.start,
        periodEnd: period.end,
        label: p.label,
        isRecommended: p.isRecommended,
      } as PaymentPlanOption & { amountPaid?: number };
    });

    // Tenants may only see and pay their owner-assigned plan (never switch plans themselves)
    const visiblePlans =
      auth.user.role === 'resident'
        ? plans.filter((p) => p.planType === assignedPlanType)
        : plans;

    return NextResponse.json({
      success: true,
      allowPlanSelection: auth.user.role !== 'resident',
      assignedPlanType,
      resident: {
        id: resident._id,
        name: resident.fullName,
        currentPaymentPlan: assignedPlanType,
        roomNumber: room.roomNumber,
        monthlyRent,
        paidUntilDate: resident.paidUntilDate,
      },
      billingMonth: startMonth,
      electricityAmount,
      plans: visiblePlans,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
