import { NextRequest } from 'next/server';
import type { UploadedFileInput } from '@/services/expenseTrackerService';

export async function extractUploadedFileFromFormData(
  formData: FormData,
  fieldNames: string[]
): Promise<UploadedFileInput | null> {
  for (const name of fieldNames) {
    const entry = formData.get(name);
    if (entry && typeof entry !== 'string' && typeof (entry as File).arrayBuffer === 'function') {
      const f = entry as File;
      if (f.size > 0) {
        return {
          originalFileName: f.name || name,
          mimeType: f.type || 'application/octet-stream',
          size: f.size,
          buffer: Buffer.from(await f.arrayBuffer()),
        };
      }
    }
  }
  return null;
}

export async function parseJsonOrMultipartRequest(req: NextRequest): Promise<{
  body: any;
  formData?: FormData;
  isMultipart: boolean;
}> {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const formData = await req.formData();
    const rawPayload = formData.get('payload');
    let body: any = {};
    if (typeof rawPayload === 'string' && rawPayload.trim()) {
      body = JSON.parse(rawPayload);
    } else {
      for (const [k, v] of formData.entries()) {
        if (typeof v === 'string') {
          body[k] = v;
        }
      }
    }
    return { body, formData, isMultipart: true };
  }
  const body = await req.json().catch(() => ({}));
  return { body, isMultipart: false };
}

export function extractBase64File(
  body: any,
  prefix = 'proof'
): UploadedFileInput | null {
  const b64 = body?.[`${prefix}Base64`] || body?.attachmentBase64;
  if (!b64 || typeof b64 !== 'string') return null;
  const raw = b64.includes(',') ? b64.split(',')[1] : b64;
  const buffer = Buffer.from(raw, 'base64');
  if (buffer.length <= 0) return null;
  return {
    originalFileName: body?.[`${prefix}FileName`] || body?.attachmentFileName || `${prefix}.png`,
    mimeType: body?.[`${prefix}MimeType`] || body?.attachmentMimeType || 'application/octet-stream',
    size: buffer.length,
    buffer,
  };
}
