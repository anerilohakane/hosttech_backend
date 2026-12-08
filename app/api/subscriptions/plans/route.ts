import { NextRequest, NextResponse } from 'next/server';
import { connectDB } from '@/lib/db';
import { SubscriptionPlan } from '@/models/SubscriptionPlan';
import { requireAuth } from '@/lib/auth';
import { DEFAULT_SUBSCRIPTION_PLANS } from '@/lib/subscriptionPlans';

export async function GET(req: NextRequest) {
  try {
    await connectDB();
    let plans = await SubscriptionPlan.find({ isActive: true });
    if (plans.length === 0) {
      // Seed default plans if empty
      await SubscriptionPlan.insertMany(DEFAULT_SUBSCRIPTION_PLANS);
      plans = await SubscriptionPlan.find({ isActive: true });
    }
    return NextResponse.json({ plans });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// Vendor can update or add plans dynamically
export async function POST(req: NextRequest) {
  try {
    const authResult = requireAuth(req, ['vendor']);
    if ('error' in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    await connectDB();
    const body = await req.json();
    const { planId, name, priceMonthly, priceYearly, maxProperties, maxRooms, features } = body;

    const plan = await SubscriptionPlan.findOneAndUpdate(
      { planId },
      {
        $set: {
          name,
          priceMonthly,
          priceYearly,
          maxProperties,
          maxRooms,
          features,
          isActive: true,
        },
      },
      { upsert: true, new: true }
    );

    return NextResponse.json({ success: true, plan });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
