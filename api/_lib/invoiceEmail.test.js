import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  APP_ORIGIN, invoiceViewUrl, normalizeRecipient, safeAttachmentName, safeDisplayName,
  buildInvoiceEmailText, domainCanReceiveMail, stripControl, formatServiceDates,
} from './invoiceEmail.js';
import { brandedEmailHtml } from '../invoice.ts';

describe('normalizeRecipient', () => {
  it('trims and lowercases a good address', () => {
    expect(normalizeRecipient('  Nma.Jerrye@Gmail.com ')).toEqual({ ok: true, email: 'nma.jerrye@gmail.com', domain: 'gmail.com' });
  });
  it.each(['', '   ', null, undefined, 'nope', 'a@b', 'a b@c.com', 'a@b.com, c@d.com', 'a@b.com;c@d.com', 'a..b@c.com'])('rejects %j', (v) => {
    expect(normalizeRecipient(v).ok).toBe(false);
  });
  it('flags provider-domain typos with a suggestion', () => {
    const r = normalizeRecipient('sam@gmial.com');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('sam@gmail.com');
  });
});

describe('domainCanReceiveMail timer', () => {
  it('clears its timeout so the event loop is not held open', async () => {
    const count = () => process.getActiveResourcesInfo().filter(r => r === 'Timeout').length;
    const before = count();
    await domainCanReceiveMail('example.com', 5000);
    expect(count()).toBeLessThanOrEqual(before);
  });
});

describe('domainCanReceiveMail', () => {
  it('fails open on a resolver that never answers', async () => {
    // 1ms timeout: the race resolves true before DNS can answer
    expect(await domainCanReceiveMail('example.com', 1)).toBe(true);
  });
});

describe('invoice email content', () => {
  it('links to the app on the sender domain', () => {
    expect(invoiceViewUrl('abc-123')).toBe(`${APP_ORIGIN}/i/abc-123`);
    expect(APP_ORIGIN).toContain('supermomforhire.com');
  });
  it('sanitises attachment and display names', () => {
    expect(safeAttachmentName('O\'Brien Smith/..', 'Invoice', '2026-064')).toBe('OBrienSmith_Invoice_2026-064.pdf');
    expect(safeAttachmentName(null, 'Receipt', '1')).toBe('Client_Receipt_1.pdf');
    expect(safeDisplayName('Sandra "Mom"\r\nBcc: x@y.com')).toBe('Sandra MomBcc: x@y.com');
    expect(safeDisplayName('')).toBe('Supermom for Hire');
    expect(stripControl('2026-1\r\nBcc: x@y.com')).toBe('2026-1Bcc: x@y.com');
  });
  it('plain-text part carries the link, number and payment info', () => {
    const t = buildInvoiceEmailText({ clientName: 'Nma', bizName: 'Supermom for Hire', bizEmail: 'sandra@supermomforhire.com', invoiceNumber: '2026-064', isReceipt: false, viewUrl: 'https://app.supermomforhire.com/i/x' });
    expect(t).toContain('https://app.supermomforhire.com/i/x');
    expect(t).toContain('#2026-064');
    expect(t).toContain('e-Transfer');
    const r = buildInvoiceEmailText({ clientName: 'Nma', bizName: 'B', invoiceNumber: '1', isReceipt: true, viewUrl: 'u' });
    expect(r).not.toContain('e-Transfer');
  });
});

describe('formatServiceDates', () => {
  it('formats a single day', () => {
    expect(formatServiceDates(['2026-10-14'])).toEqual({ label: 'Date of Service', text: 'October 14, 2026' });
  });
  it('dedupes, sorts and lists up to three days', () => {
    expect(formatServiceDates(['2026-10-21', '2026-10-14', '2026-10-14'])).toEqual({ label: 'Dates of Service', text: 'October 14, 2026, October 21, 2026' });
  });
  it('collapses four or more days to a range', () => {
    const r = formatServiceDates(['2026-10-28', '2026-10-07', '2026-10-14', '2026-10-21']);
    expect(r.text).toBe('October 7, 2026 – October 28, 2026 (4 services)');
  });
  it('ignores unusable dates and returns null when none are left', () => {
    expect(formatServiceDates([null, undefined, '', 'nope', '2026-99-01', '2026-00-10'])).toBeNull();
    expect(formatServiceDates(undefined)).toBeNull();
  });
  it('shows up in the plain-text part', () => {
    const t = buildInvoiceEmailText({ clientName: 'Nma', bizName: 'B', invoiceNumber: '1', isReceipt: true, viewUrl: 'u', service: formatServiceDates(['2026-10-14']) });
    expect(t).toContain('Date of Service: October 14, 2026');
  });
});

describe('period (company) invoice email text', () => {
  it('carries the period and the Net 15 due date; a receipt and a plain invoice do not get a due line', () => {
    const base = { clientName: 'Sam', bizName: 'B', invoiceNumber: '2026-075', viewUrl: 'u' };
    const t = buildInvoiceEmailText({ ...base, isReceipt: false, service: { label: 'Period', text: 'October 2026' }, dueDate: '2026-11-16' });
    expect(t).toContain('Period: October 2026');
    expect(t).toContain('Due: November 16, 2026');
    expect(buildInvoiceEmailText({ ...base, isReceipt: true, service: { label: 'Period', text: 'October 2026' }, dueDate: '2026-11-16' })).not.toContain('Due:');
    expect(buildInvoiceEmailText({ ...base, isReceipt: false })).not.toContain('Due:');
  });
  it('api/invoice.ts selects the company fields and uses the period for the email', () => {
    const src = readFileSync(new URL('../invoice.ts', import.meta.url), 'utf8');
    expect(src.match(/company_name, unit_number/g)).toHaveLength(3);
    expect(src).toContain('isPeriodInvoice(invoiceData)');
  });
  it('HTML part prints Due date for period invoices, omits it when absent, and never prints it on receipts', () => {
    const base = { clientName: 'Sam', bizName: 'B', bizEmail: 'b@example.com', invoiceNumber: '2026-075', viewUrl: 'https://app.supermomforhire.com/i/x' };
    const withDue = brandedEmailHtml({ ...base, isReceipt: false, service: { label: 'Period', text: 'October 2026' }, dueDate: '2026-11-16' });
    expect(withDue).toContain('Period');
    expect(withDue).toContain('October 2026');
    expect(withDue).toContain('Due: November 16, 2026');

    const withoutDue = brandedEmailHtml({ ...base, isReceipt: false, service: { label: 'Period', text: 'October 2026' }, dueDate: null });
    expect(withoutDue).toContain('October 2026');
    expect(withoutDue).not.toContain('Due:');

    const receiptHtml = brandedEmailHtml({ ...base, isReceipt: true, service: { label: 'Period', text: 'October 2026' }, dueDate: '2026-11-16' });
    expect(receiptHtml).not.toContain('Due:');
  });
});

describe('api/invoice.ts handleEmail wiring (regression guards)', () => {
  const src = readFileSync(new URL('../invoice.ts', import.meta.url), 'utf8');
  it('sends a text part, bcc, validates the recipient, and no longer fakes success without credentials', () => {
    expect(src).toContain('text: buildInvoiceEmailText');
    expect(src).toContain('bcc: gmailUser');
    expect(src).toContain('normalizeRecipient(clientEmail)');
    expect(src).not.toContain('mock: true');
    expect(src).not.toContain('supermom-v2.vercel.app');
  });
  it('receipt header uses the same pink as the invoice header (Joel 2026-10-23)', () => {
    expect(src).toContain('const headerColor = pink;');
    expect(src).not.toContain('isReceipt ? green');
  });
});
