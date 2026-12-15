import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { generateExcelBuffer } from '@/lib/excel';
import { handleAttendanceRouteError } from '@/lib/attendanceUtils';
import { getAttendanceReports } from '@/services/attendanceService';

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const reportType = sp.get('reportType') || 'daily';
    const propertyId = sp.get('propertyId') || undefined;
    const date = sp.get('date') || undefined;
    const month = sp.get('month') || undefined;
    const tenantId = sp.get('tenantId') || undefined;
    const format = sp.get('format') || 'json';

    const report = await getAttendanceReports(auth.user, {
      reportType,
      propertyId,
      date,
      month,
      tenantId,
    });

    if (format === 'excel') {
      const sheets: { sheetName: string; rows: any[] }[] = [];

      if (reportType === 'notifications') {
        sheets.push({
          sheetName: 'Parent Notifications',
          rows: (report.logs || []).map((l: any) => ({
            Date: l.attendanceDate,
            Tenant: l.tenantId?.fullName || 'Resident',
            Property: l.propertyId?.name || '',
            Channel: l.channel,
            Type: l.notificationType,
            Status: l.deliveryStatus,
            'Emergency Contact': l.emergencyContactMasked || '',
            'Provider Message ID': l.providerMessageId || '',
            'Retry Count': l.retryCount || 0,
            'Failure Reason': l.failureReason || '',
          })),
        });
      } else {
        sheets.push({
          sheetName: 'Attendance Records',
          rows: (report.records || []).map((r: any) => ({
            Date: r.attendanceDate,
            Property: r.propertyId?.name || '',
            'Tenant Name': r.tenantId?.fullName || 'Resident',
            Phone: r.tenantId?.phone || '',
            Room: r.roomId?.roomNumber || '-',
            Bed: r.bedId?.bedNumber || '-',
            Status: r.status,
            Remarks: r.remarks || '',
            'Marked By': r.markedByName || '',
            'Marked Time': r.markedAt ? new Date(r.markedAt).toLocaleString('en-IN') : '',
            Finalized: r.finalized ? 'Yes' : 'No',
            'Notification Status': r.parentNotificationStatus || 'NOT_REQUIRED',
          })),
        });
        sheets.push({
          sheetName: 'Property Summary',
          rows: report.propertySummary || [],
        });
        sheets.push({
          sheetName: 'Tenant Summary',
          rows: report.tenantSummary || [],
        });
      }

      const buffer = generateExcelBuffer(sheets);
      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="Night_Attendance_${reportType}_${date || month || 'Report'}.xlsx"`,
        },
      });
    }

    return NextResponse.json({ success: true, ...report });
  } catch (err: any) {
    return handleAttendanceRouteError(err);
  }
}
