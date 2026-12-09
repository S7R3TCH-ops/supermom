import nodemailer from 'nodemailer';
import { createClient } from '@supabase/supabase-js';
import { buildInvoicePdfBuffer } from './_lib/invoicePdf.js';
import { requireUser, canAccessBusiness } from './_lib/authGuard.js';
import { decorateInvoiceWithBalances } from '../src/lib/invoiceBalances.js';
import { logServerError } from './_lib/errorLog.js';
import { APP_ORIGIN, invoiceViewUrl, normalizeRecipient, domainCanReceiveMail, safeAttachmentName, safeDisplayName, stripControl, buildInvoiceEmailText, formatServiceDate, formatServiceDates } from './_lib/invoiceEmail.js';
import { isPeriodInvoice, monthLabel, invoiceFileLabel } from '../src/lib/periodInvoice.js';
import { redactInvoiceServiceLocations } from '../src/lib/serviceLocation.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function brandedEmailHtml({ clientName, bizName, bizEmail, invoiceNumber, isReceipt, viewUrl, service, dueDate = null }) {
  clientName   = escapeHtml(clientName);
  bizName      = escapeHtml(bizName);
  bizEmail     = escapeHtml(bizEmail);
  invoiceNumber = escapeHtml(invoiceNumber);
  const dueText = !isReceipt && dueDate ? formatServiceDate(dueDate) : null;
  const pink  = '#FC4693';
  const cream = '#FFF9F5';
  const docLabel = isReceipt ? 'Receipt' : 'Invoice';
  // Receipts and invoices share the brand pink header; only the "Paid in Full" line is green.
  const headerColor = pink;
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:'Inter',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" style="max-width:560px;background:white;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">

        <!-- Header -->
        <tr><td style="background:${headerColor};padding:28px 32px;text-align:center;">
          <img src="${APP_ORIGIN}/branding/logo-final-white-bg.png" alt="${bizName}" width="80" height="80" style="display:block;margin:0 auto 12px;border-radius:50%;" />
          <div style="color:white;font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;opacity:.85;">${docLabel}</div>
        </td></tr>

        <!-- Body -->
        <tr><td style="padding:32px;">
          <p style="margin:0 0 20px;font-size:15px;color:#1a1a1a;">Hi ${clientName || 'there'},</p>
          <p style="margin:0 0 24px;font-size:14px;color:#555;line-height:1.6;">
            ${isReceipt
              ? `Please find your receipt #${invoiceNumber} from <strong>${bizName}</strong> attached. Your payment has been received in full — thank you!`
              : `Please find your invoice #${invoiceNumber} from <strong>${bizName}</strong> attached to this email as a PDF.`
            }
          </p>

          <!-- View online (same domain as the sender; also the fallback if the PDF is stripped) -->
          <p style="margin:0 0 24px;text-align:center;">
            <a href="${viewUrl}" style="display:inline-block;background:${headerColor};color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 24px;border-radius:10px;">View ${docLabel} Online</a>
          </p>

          <!-- Doc # callout -->
          <div style="background:${cream};border:1.5px solid #FFD6E8;border-radius:12px;padding:16px 20px;margin-bottom:28px;">
            <div style="font-size:10px;font-weight:700;color:#aaa;letter-spacing:1px;text-transform:uppercase;margin-bottom:4px;">${docLabel} Number</div>
            <div style="font-size:18px;font-weight:600;color:#1a1a1a;">#${invoiceNumber}</div>
            ${service ? `<div style="font-size:10px;font-weight:700;color:#aaa;letter-spacing:1px;text-transform:uppercase;margin:14px 0 4px;">${escapeHtml(service.label)}</div>
            <div style="font-size:15px;font-weight:600;color:#1a1a1a;">${escapeHtml(service.text)}</div>` : ''}
            ${dueText ? `<div style="font-size:13px;font-weight:600;color:#555;margin-top:8px;">Due: ${escapeHtml(dueText)}</div>` : ''}
          </div>

          ${isReceipt ? `
          <!-- Paid confirmation -->
          <div style="border-top:1px solid #eee;padding-top:20px;">
            <p style="margin:0;font-size:13px;color:#16A34A;font-weight:600;">✓ Paid in Full</p>
          </div>
          ` : `
          <!-- Payment note -->
          <div style="border-top:1px solid #eee;padding-top:20px;">
            <div style="font-size:10px;font-weight:700;color:#aaa;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;">Payment</div>
            <p style="margin:0;font-size:13px;color:#555;line-height:1.7;">
              e-Transfer to <strong>${bizEmail || 'sandra@supermomforhire.com'}</strong><br>
              <span style="color:#888;">Reference: Invoice #${invoiceNumber}</span>
            </p>
          </div>
          `}
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#fafafa;border-top:1px solid #eee;padding:20px 32px;text-align:center;">
          <p style="margin:0 0 4px;font-size:12px;color:#aaa;">Questions? Just reply to this email.</p>
          <p style="margin:0;font-size:12px;color:#aaa;">${bizName} · Georgetown, ON</p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function makeSupabase() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
}

async function handleDownload(req, res) {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: 'Missing id' });

  const sb = makeSupabase();
  const { data: invoice, error } = await sb
    .from('invoices')
    .select('*, clients(id, first_name, last_name, company_name, unit_number, street, city, province, postal_code, phone, email), businesses(id, name, address, city, province, postal_code, phone, email, hst_number, logo_url, hourly_rate, hst_rate, tax_enabled), invoice_jobs(job_id, jobs(id, scheduled_date, scheduled_time, service_name, pricing_type, actual_duration, estimated_hours, flat_rate, subtotal, additional_costs_json, additional_cost, additional_cost_notes, tax_enabled, hst_amount, job_status, service_location))')
    .eq('id', id)
    .single();

  if (error || !invoice) return res.status(404).json({ error: 'Invoice not found' });

  const lastName = invoiceFileLabel(invoice.clients);
  const invoiceNumber = invoice.invoice_number || 'Invoice';

  try {
    const decorated = await decorateInvoiceWithBalances(sb, invoice);
    const label = decorated.isPaidInFull ? 'Receipt' : 'Invoice';
    const filename = safeAttachmentName(lastName, label, invoiceNumber);
    const pdfBuffer = await buildInvoicePdfBuffer(decorated);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(pdfBuffer);
  } catch (err) {
    console.error('[invoice/download] PDF generation failed:', err);
    return res.status(500).json({ error: 'Failed to generate PDF' });
  }
}

// Public JSON read for the /i/:id invoice page (id is the sole input, like the
// PDF download). Reads via service role so the browser needs NO anon RLS
// access to invoices/clients/businesses/jobs — closes the SEC-1 exposure where
// the anon key's policy scope was unverified and load-bearing.
async function handleJsonRead(req, res) {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: 'Missing id' });

  const sb = makeSupabase();
  const { data: invoice, error } = await sb
    .from('invoices')
    .select('*, clients(id, first_name, last_name, company_name, unit_number, street, city, province, postal_code, phone, email), businesses(id, name, address, city, province, postal_code, phone, email, hst_number, logo_url, hourly_rate, hst_rate, tax_enabled), invoice_jobs(job_id, jobs(id, scheduled_date, scheduled_time, service_name, pricing_type, actual_duration, estimated_hours, flat_rate, subtotal, additional_costs_json, additional_cost, additional_cost_notes, tax_enabled, hst_amount, job_status, service_location, invoice_sent_at, receipt_sent_at))')
    .eq('id', id)
    .single();
  if (error || !invoice) return res.status(404).json({ error: 'Invoice not found' });

  try {
    const decorated = await decorateInvoiceWithBalances(sb, invoice);
    res.setHeader('Cache-Control', 'no-store');
    // Public + unauthenticated: never send a job's on-site contact / private label, and send
    // addresses only when this invoice's tick is on. `has_service_address` keeps the owner's tick.
    return res.status(200).json(redactInvoiceServiceLocations(decorated));
  } catch (err) {
    console.error('[invoice/json] decoration failed:', err);
    return res.status(500).json({ error: 'Failed to load invoice' });
  }
}

async function handleEmail(req, res) {
  const { invoiceId, clientEmail, clientName, clientLastName, invoiceNumber, bizName, bizEmail } = req.body;

  if (!clientEmail || !invoiceId || !invoiceNumber) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const recipient = normalizeRecipient(clientEmail);
  if (!recipient.ok) {
    return res.status(400).json({ error: recipient.reason, code: 'bad_recipient' });
  }

  const sb = makeSupabase();

  // Sending email + flipping invoice_sent_at/receipt_sent_at is side-effecting:
  // only the invoice's own business (or a super admin) may trigger it.
  // GET download stays public — shareable-by-design.
  const auth = await requireUser(req, sb);
  if ('error' in auth) return res.status(auth.error.status).json({ error: auth.error.message });

  const { data: invoiceData } = await sb
    .from('invoices')
    .select('*, clients(id, first_name, last_name, company_name, unit_number, street, city, province, postal_code, phone, email), businesses(id, name, address, city, province, postal_code, phone, email, hst_number, logo_url, hourly_rate, hst_rate, tax_enabled), invoice_jobs(job_id, jobs(id, scheduled_date, scheduled_time, service_name, pricing_type, actual_duration, estimated_hours, flat_rate, subtotal, additional_costs_json, additional_cost, additional_cost_notes, tax_enabled, hst_amount, job_status, service_location))')
    .eq('id', invoiceId)
    .single();
  if (!invoiceData) return res.status(404).json({ error: 'Invoice not found' });
  if (!canAccessBusiness(auth, invoiceData.business_id)) {
    return res.status(403).json({ error: 'Forbidden: invoice not in your business' });
  }

  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;

  if (!gmailUser || !gmailPass) {
    // Never report success for an email that was not sent: the UI would show "Sent!".
    console.error('[invoice/email] Gmail credentials not configured — email not sent');
    await logServerError({
      severity: 'error',
      message: `Invoice email NOT sent for invoice ${invoiceNumber}: Gmail credentials not configured`,
      context: { invoiceId, invoiceNumber },
      businessId: invoiceData.business_id ?? null,
      alert: false,
    });
    return res.status(500).json({ error: 'Email is not configured' });
  }

  if (!(await domainCanReceiveMail(recipient.domain))) {
    return res.status(400).json({ error: `The email domain "${recipient.domain}" can't receive mail - check the address`, code: 'bad_recipient' });
  }

  let pdfBuffer = null;
  let isReceipt = false;
  let jobIds    = [];
  if (invoiceData) {
    try {
      const decorated = await decorateInvoiceWithBalances(sb, invoiceData);
      isReceipt = !!decorated.isPaidInFull;
      jobIds    = (invoiceData.invoice_jobs ?? []).map(ij => ij.job_id).filter(Boolean);
      pdfBuffer = await buildInvoicePdfBuffer(decorated);
    } catch (err) {
      console.error('[invoice/email] PDF generation failed:', err);
      await logServerError({
        severity: 'warning',
        message: `Invoice email for ${invoiceNumber} sent WITHOUT PDF attachment (generation failed): ${err instanceof Error ? err.message : String(err)}`,
        stack: err instanceof Error ? err.stack : null,
        context: { invoiceId, invoiceNumber },
        businessId: invoiceData.business_id ?? null,
      });
    }
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: gmailUser, pass: gmailPass },
  });

  const fromAddress = 'invoice@supermomforhire.com';
  const docLabel = isReceipt ? 'Receipt' : 'Invoice';
  // A period invoice names its month (subject + text + html) instead of a service-date range.
  const periodInvoice = isPeriodInvoice(invoiceData);
  const service = periodInvoice && invoiceData.period_start
    ? { label: 'Period', text: monthLabel(invoiceData.period_start) }
    : formatServiceDates((invoiceData.invoice_jobs ?? []).map(ij => ij.jobs?.scheduled_date));

  try {
    const viewUrl = invoiceViewUrl(invoiceId);
    const info = await transporter.sendMail({
      from: `"${safeDisplayName(bizName)}" <${fromAddress}>`,
      replyTo: fromAddress,
      to: recipient.email,
      // Copy to the sending mailbox: proof of what went out, and a visible trail for bounces.
      bcc: gmailUser,
      subject: `${docLabel} #${stripControl(invoiceNumber)}${service ? ` (${service.text})` : ''} from ${safeDisplayName(bizName)}`,
      text: buildInvoiceEmailText({ clientName, bizName, bizEmail, invoiceNumber, isReceipt, viewUrl, service, dueDate: periodInvoice ? invoiceData.due_date : null }),
      html: brandedEmailHtml({ clientName, bizName, bizEmail, invoiceNumber, isReceipt, viewUrl, service, dueDate: periodInvoice ? invoiceData.due_date : null }),
      attachments: pdfBuffer ? [{
        filename: safeAttachmentName(clientLastName, docLabel, invoiceNumber),
        content: pdfBuffer,
        contentType: 'application/pdf',
      }] : [],
    });

    // SMTP can accept the call yet reject the recipient; treat that as a failure.
    if (info?.rejected?.length) {
      throw new Error(`Recipient rejected by mail server: ${info.rejected.join(', ')}`);
    }
    console.log('[invoice/email] sent', { invoiceNumber, messageId: info?.messageId, response: info?.response });

    if (jobIds.length) {
      const sentField = isReceipt ? 'receipt_sent_at' : 'invoice_sent_at';
      await sb.from('jobs').update({ [sentField]: new Date().toISOString() })
        .in('id', jobIds)
        .eq('business_id', invoiceData.business_id);
    }

    return res.status(200).json({ ok: true, isReceipt });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error('[invoice/email] Send error:', error);
    await logServerError({
      severity: 'error',
      message: `Invoice email send failed for invoice ${invoiceNumber}`,
      stack: error.stack,
      context: { invoiceId, invoiceNumber, clientEmail },
      businessId: invoiceData?.business_id ?? null,
      alert: true,
    });
    return res.status(500).json({ error: error.message });
  }
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    return req.query.format === 'json' ? handleJsonRead(req, res) : handleDownload(req, res);
  }
  if (req.method === 'POST') return handleEmail(req, res);
  return res.status(405).end();
}
