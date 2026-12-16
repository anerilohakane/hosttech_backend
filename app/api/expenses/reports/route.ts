import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { generateExcelBuffer } from '@/lib/excel';
import {
  getExpenseReports,
  handleExpenseRouteError,
} from '@/services/expenseService';

function toCsvCell(val: any): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin', 'staff']);
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const reportType = (sp.get('reportType') || 'monthly') as any;
    const format = sp.get('format') || 'json';
    const month = sp.get('month') || undefined;
    const year = sp.get('year') || undefined;
    const startDate = sp.get('startDate') || undefined;
    const endDate = sp.get('endDate') || undefined;

    const report = await getExpenseReports(auth.user, {
      reportType,
      propertyId: sp.get('propertyId') || undefined,
      month,
      year,
      startDate,
      endDate,
      categoryId: sp.get('categoryId') || undefined,
      paymentStatus: sp.get('paymentStatus') || undefined,
      expenseSection: sp.get('expenseSection') || undefined,
    });

    const filenameSuffix = month || year || (startDate && endDate ? `${startDate}_to_${endDate}` : 'Report');

    if (format === 'excel') {
      const sheets = [
        {
          sheetName: 'Expense Summary',
          rows: report.summaryRows.map((row: any) => ({
            Group: row.group,
            Count: row.count,
            'Total Amount (INR)': row.totalAmount,
            'Amount Paid (INR)': row.amountPaid,
            'Remaining Amount (INR)': row.remainingAmount,
            'GST/Tax Records (INR)': row.taxRecordsAmount,
          })),
        },
        {
          sheetName: 'Expense Ledger',
          rows: report.records.map((r: any) => ({
            Date: r.date,
            'Due Date': r.dueDate,
            Property: r.propertyName,
            Category: r.categoryName,
            Title: r.title,
            Vendor: r.vendorName,
            'Invoice No': r.invoiceNumber,
            'Original Amount (INR)': r.originalAmount,
            'Amount Paid (INR)': r.amountPaid,
            'Remaining (INR)': r.remainingAmount,
            Status: r.paymentStatus,
            'GST/Tax Separate': r.isTaxRecord ? 'Yes' : 'No',
            'Tax Component (INR)': r.taxAmount,
            'Recorded By': r.createdByName,
          })),
        },
      ];
      const buffer = generateExcelBuffer(sheets);
      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="HostTech_Expenses_${reportType}_${filenameSuffix}.xlsx"`,
        },
      });
    }

    if (format === 'csv') {
      const headers = [
        'Date',
        'Due Date',
        'Property',
        'Category',
        'Title',
        'Vendor',
        'Invoice No',
        'Original Amount (INR)',
        'Amount Paid (INR)',
        'Remaining Amount (INR)',
        'Payment Status',
        'GST/Tax Record',
        'Tax Amount (INR)',
        'Recorded By',
      ];
      const lines = [headers.map(toCsvCell).join(',')];
      for (const r of report.records) {
        lines.push(
          [
            r.date,
            r.dueDate,
            r.propertyName,
            r.categoryName,
            r.title,
            r.vendorName,
            r.invoiceNumber,
            r.originalAmount,
            r.amountPaid,
            r.remainingAmount,
            r.paymentStatus,
            r.isTaxRecord ? 'Yes' : 'No',
            r.taxAmount,
            r.createdByName,
          ]
            .map(toCsvCell)
            .join(',')
        );
      }
      return new NextResponse(lines.join('\r\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="HostTech_Expenses_${reportType}_${filenameSuffix}.csv"`,
        },
      });
    }

    return NextResponse.json({ success: true, ...report });
  } catch (err: any) {
    const res = handleExpenseRouteError(err);
    return NextResponse.json(res.body, { status: res.status });
  }
}
