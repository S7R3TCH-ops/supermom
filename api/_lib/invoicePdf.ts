import React from 'react';
import { Document, Page, View, Text, Image, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { computeJobFinancials } from '../../src/lib/financialMath.js';
import { getJobPaymentBadge, describeJobCalc } from '../../src/lib/invoiceBalances.js';
import { formatPhone } from '../../src/lib/phone.js';
import { invoiceServiceLocations } from '../../src/lib/serviceLocation.js';
import { isPeriodInvoice, buildPeriodLine, invoiceIssuedTo, monthLabel } from '../../src/lib/periodInvoice.js';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function formatDate(dateStr) {
  if (!dateStr) return '—';
  const [y, m, d] = dateStr.split('-');
  return `${MONTHS[parseInt(m, 10) - 1]} ${parseInt(d, 10)}, ${y}`;
}

// "9:00 AM – 12:30 PM" from a job's scheduled_time + duration (hours).
// Mirrors formatJobTime in src/pages/InvoiceView.jsx — keep both in sync.
function formatJobTime(job) {
  const t = job?.scheduled_time;
  if (!t || typeof t !== 'string') return '';
  const [hh, mm] = t.split(':').map(Number);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return '';
  const fmt = (h, m) => `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  const hours = Number(job.actual_duration ?? job.estimated_hours ?? 0);
  if (!hours || hours <= 0) return fmt(hh, mm);
  const endTotal = hh * 60 + mm + Math.round(hours * 60);
  return `${fmt(hh, mm)} – ${fmt(Math.floor(endTotal / 60) % 24, endTotal % 60)}`;
}

const CREAM   = '#EAE2D8';
const FAINT   = '#F5F1EC';
const PINK    = '#FC4693';
const PAID    = '#16A34A';
const INK     = '#1a1a1a';
const MUTED   = '#555';
const LIGHT   = '#888';
const LABEL_C = '#6b7280';
const BORDER  = '#f0f0f0';

const s = StyleSheet.create({
  page: {
    fontFamily: 'Helvetica',
    fontSize: 10,
    color: INK,
    paddingTop: 28,
    paddingBottom: 32,
    paddingLeft: 40,
    paddingRight: 40,
    backgroundColor: '#ffffff',
  },
  // Header
  header:  { alignItems: 'center', marginBottom: 12 },
  logo:    { width: 140, height: 140, marginBottom: -8 },
  bizName: { fontSize: 16, fontFamily: 'Helvetica-Bold', letterSpacing: 1, textTransform: 'uppercase', color: INK, marginBottom: 3 },
  hst:     { fontSize: 8, color: LABEL_C, letterSpacing: 0.5 },
  // Info row (3 cols)
  infoRow:   { flexDirection: 'row', marginBottom: 14, gap: 12 },
  infoCol:   { flex: 1 },
  infoLabel: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: LABEL_C, letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 5 },
  infoBlock: { fontSize: 10, lineHeight: 1.15 },
  infoBold:  { fontFamily: 'Helvetica-Bold', color: INK },
  infoMuted: { color: MUTED },
  infoLight: { color: LIGHT },
  // Invoice meta rows
  metaRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginBottom: 3 },
  metaKey: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: LABEL_C, letterSpacing: 0.8, textTransform: 'uppercase', marginTop: 1 },
  metaVal: { fontFamily: 'Helvetica-Bold', color: INK, fontSize: 10 },
  // Table
  tableHeaderRow: { flexDirection: 'row', backgroundColor: CREAM, paddingTop: 5, paddingBottom: 5, paddingLeft: 2, paddingRight: 2 },
  tableRow:       { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: BORDER, paddingTop: 7, paddingBottom: 7, paddingLeft: 2, paddingRight: 2 },
  tableRowAlt:    { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#fafafa', paddingTop: 5, paddingBottom: 5, paddingLeft: 2, paddingRight: 2 },
  cDate:  { width: 88, paddingLeft: 8, paddingRight: 4 },
  cDesc:  { flex: 1,   paddingLeft: 4, paddingRight: 4 },
  cRate:  { width: 56, paddingLeft: 4, paddingRight: 4 },
  cHours: { width: 44, paddingLeft: 4, paddingRight: 4 },
  cAmt:   { width: 64, paddingLeft: 4, paddingRight: 8 },
  thText:    { fontSize: 7, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 0.8, textTransform: 'uppercase' },
  thCenter:  { fontSize: 7, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 0.8, textTransform: 'uppercase', textAlign: 'center' },
  thRight:   { fontSize: 7, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 0.8, textTransform: 'uppercase', textAlign: 'right' },
  tdMuted:   { fontSize: 10, color: MUTED },
  tdCenter:  { fontSize: 10, color: MUTED, textAlign: 'center' },
  tdBold:    { fontSize: 10, fontFamily: 'Helvetica-Bold', color: INK },
  tdRight:   { fontSize: 10, fontFamily: 'Helvetica-Bold', color: INK, textAlign: 'right' },
  tdPink:    { fontSize: 7, fontFamily: 'Helvetica-Bold', color: PINK, letterSpacing: 0.8, textTransform: 'uppercase' },
  tdRightM:  { fontSize: 10, color: MUTED, textAlign: 'right' },
  // Totals
  totalsWrap:  { alignItems: 'flex-end', marginTop: 4, marginBottom: 10 },
  totalsInner: { width: 200 },
  tRow:        { flexDirection: 'row', justifyContent: 'space-between', paddingTop: 3, paddingBottom: 3, paddingLeft: 10, paddingRight: 10 },
  tLabel:      { fontSize: 10, color: MUTED },
  tVal:        { fontSize: 10, color: MUTED },
  tDueRow:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: CREAM, paddingTop: 8, paddingBottom: 8, paddingLeft: 10, paddingRight: 10, borderRadius: 4, marginTop: 3 },
  tDueLabel:   { fontSize: 7, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 1, textTransform: 'uppercase' },
  tDueVal:     { fontSize: 14, fontFamily: 'Helvetica-Bold', color: INK },
  // Payments received — its own faint-headed breakdown table
  paymentsWrap:      { marginTop: 6 },
  paymentsHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', paddingTop: 4, paddingBottom: 4, paddingLeft: 10, paddingRight: 10 },
  paymentsHeaderText:{ fontSize: 7, fontFamily: 'Helvetica-Bold', color: '#999', letterSpacing: 0.8, textTransform: 'uppercase' },
  paymentRow:     { flexDirection: 'row', justifyContent: 'space-between', paddingTop: 3, paddingBottom: 3, paddingLeft: 10, paddingRight: 10 },
  paymentDate:    { fontSize: 9, color: MUTED },
  paymentAmt:     { fontSize: 9, fontFamily: 'Helvetica-Bold', color: PAID },
  // Outstanding balance row — always shown
  balanceWrap:    { borderTopWidth: 1, borderTopColor: '#eee', paddingTop: 7, paddingBottom: 7, paddingLeft: 10, paddingRight: 10, marginTop: 3 },
  balanceMainRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  balanceLabel:   { fontSize: 7, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 1, textTransform: 'uppercase' },
  balanceVal:     { fontSize: 12, fontFamily: 'Helvetica-Bold' },
  paidBadge:      { fontSize: 9, fontFamily: 'Helvetica-Bold', color: PAID },
  // Other outstanding balances — faint-headed breakdown table
  outstandingWrap: { marginTop: 2, marginBottom: 10, borderTopWidth: 2, borderTopColor: CREAM, paddingTop: 12 },
  outSectionLabel: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: LABEL_C, letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 3 },
  outSectionDesc:  { fontSize: 8, color: LIGHT, marginBottom: 7 },
  outHeaderRow:  { flexDirection: 'row', backgroundColor: FAINT, paddingTop: 4, paddingBottom: 4, paddingLeft: 6, paddingRight: 6, borderRadius: 3, marginBottom: 2 },
  outHeaderText: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: '#999', letterSpacing: 0.8, textTransform: 'uppercase' },
  outRow:      { flexDirection: 'row', justifyContent: 'space-between', paddingTop: 4, paddingBottom: 4, paddingLeft: 6, paddingRight: 6, borderBottomWidth: 1, borderBottomColor: '#f5f5f5' },
  outDate:     { fontSize: 9, color: MUTED, width: 90 },
  outDesc:     { fontSize: 9, color: INK, flex: 1 },
  outAmt:      { fontSize: 9, fontFamily: 'Helvetica-Bold', color: '#DC2626', textAlign: 'right', width: 64 },
  outTotalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: CREAM, paddingTop: 8, paddingBottom: 8, paddingLeft: 10, paddingRight: 10, borderRadius: 4, marginTop: 7 },
  outTotalLabel: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 0.8, textTransform: 'uppercase' },
  outTotalVal:   { fontSize: 15, fontFamily: 'Helvetica-Bold', color: '#DC2626' },
  // Also paid for this client — same layout as outstanding, paid (green) amounts
  paidAmt:      { fontSize: 9, fontFamily: 'Helvetica-Bold', color: PAID, textAlign: 'right', width: 64 },
  paidTotalVal: { fontSize: 15, fontFamily: 'Helvetica-Bold', color: PAID },
  // Footer
  footerBorder: { borderTopWidth: 1, borderTopColor: '#eee', paddingTop: 9, marginBottom: 10 },
  footerLabel:  { fontSize: 7, fontFamily: 'Helvetica-Bold', color: LABEL_C, letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 5 },
  footerText:   { fontSize: 10, color: '#444', lineHeight: 1.1 },
  thankYou:     { fontSize: 11, color: '#666', fontFamily: 'Helvetica-Oblique', textAlign: 'center', marginTop: 4 },
});

function el(type: any, props: any, ...children: any[]) {
  return React.createElement(type, props, ...children);
}
const V = (props, ...children) => el(View, props, ...children);
const T = (props, ...children) => el(Text, props, ...children);

function InvoiceDocument({ invoice }) {
  const biz      = invoice.businesses || {};
  const client   = invoice.clients    || {};
  const allJobs  = (invoice.invoice_jobs || []).map(ij => ij.jobs).filter(Boolean)
    .sort((a, b) => new Date(a.scheduled_date).getTime() - new Date(b.scheduled_date).getTime());
  const jobById  = Object.fromEntries(allJobs.map(j => [j.id, j]));
  const isReceipt = !!invoice.isPaidInFull;
  // Company period invoice: ONE combined line (service + month, dates of service underneath).
  // Mirrors InvoiceView.jsx - keep both in sync.
  const period   = isPeriodInvoice(invoice) ? buildPeriodLine({ periodStart: invoice.period_start, jobs: allJobs, business: biz }) : null;
  const anyHourly = !period && allJobs.some(j => j.pricing_type === 'Hourly');
  const allF      = allJobs.map(j => computeJobFinancials(j, biz));
  const aggSubtotal   = allF.reduce((s, f) => s + f.subtotal, 0);
  const aggAdditional = allF.reduce((s, f) => s + f.additionalTotal, 0);
  const aggTax        = allF.reduce((s, f) => s + f.taxAmount, 0);
  const aggTotal      = allF.reduce((s, f) => s + f.total, 0);
  const aggTaxRate    = allF[0]?.taxRate || 0;
  const shownSubtotal = period ? period.subtotal : aggSubtotal + aggAdditional;
  const shownTax      = period ? period.hst : aggTax;
  const shownTotal    = period ? period.total : aggTotal;


  const creditRow = (invoice.creditRemaining > 0.009)
    ? T({ key: 'credit', style: { fontSize: 8, color: '#888', marginTop: 4, textAlign: 'right' } },
        `✦ $${invoice.creditRemaining.toFixed(2)} account credit remaining — applied automatically to your next visit.`,
      )
    : null;

  const bizCity    = [[biz.city, biz.province].filter(Boolean).join(', '), biz.postal_code].filter(Boolean).join(' ');
  const issued     = invoiceIssuedTo(client);
  const clientCity = issued.city;
  // Per-invoice switch (default off), mirrored in InvoiceView.jsx - keep both in sync.
  const serviceLocs = invoiceServiceLocations(invoice);
  const appBase    = process.env.APP_BASE_URL || 'https://app.supermomforhire.com';
  const logoUrl    = biz.logo_url?.startsWith('http') ? biz.logo_url : `${appBase}/branding/logo-final-white-bg.png`;

  return el(Document, null,
    el(Page, { size: 'A4', style: s.page },

      // ── Header ──
      V({ style: s.header },
        el(Image, { src: logoUrl, style: s.logo }),
        T({ style: s.bizName }, biz.name || 'Supermom for Hire'),
        biz.hst_number ? T({ style: s.hst }, `HST # ${biz.hst_number}`) : null,
      ),

      // ── Info row ──
      V({ style: s.infoRow },
        // Issued to
        V({ style: s.infoCol },
          T({ style: s.infoLabel }, 'Issued to'),
          T({ style: s.infoBlock },
            T({ style: s.infoBold }, issued.name || '—'),
            issued.street ? '\n' : null, issued.street ? T({ style: s.infoMuted }, issued.street) : null,
            clientCity   ? '\n' : null, clientCity   ? T({ style: s.infoMuted }, clientCity)   : null,
            client.phone ? '\n' : null, client.phone ? T({ style: s.infoLight }, formatPhone(client.phone)) : null,
            client.email ? '\n' : null, client.email ? T({ style: s.infoLight }, client.email) : null,
          ),
        ),
        // From
        V({ style: s.infoCol },
          T({ style: s.infoLabel }, 'From'),
          T({ style: s.infoBlock },
            T({ style: s.infoBold }, biz.name || 'Supermom for Hire'),
            biz.address ? '\n' : null, biz.address ? T({ style: s.infoMuted }, biz.address) : null,
            bizCity   ? '\n' : null, bizCity   ? T({ style: s.infoMuted }, bizCity)   : null,
            biz.phone ? '\n' : null, biz.phone ? T({ style: s.infoLight }, formatPhone(biz.phone)) : null,
            biz.email ? '\n' : null, biz.email ? T({ style: s.infoLight }, biz.email) : null,
          ),
        ),
        // Invoice / Receipt meta
        V({ style: [s.infoCol, { alignItems: 'flex-end' }] },
          T({ style: { fontSize: 20, fontFamily: 'Helvetica-Bold', color: PINK, letterSpacing: 2, textTransform: 'uppercase', textAlign: 'right', marginBottom: 8 } }, isReceipt ? 'Receipt' : 'Invoice'),
          V({ style: s.metaRow }, T({ style: s.metaKey }, '#'),   T({ style: s.metaVal }, invoice.invoice_number || '—')),
          V({ style: s.metaRow }, T({ style: s.metaKey }, 'DATE'), T({ style: s.metaVal }, formatDate(invoice.invoice_date))),
          V({ style: s.metaRow }, T({ style: s.metaKey }, 'DUE DATE'), T({ style: s.metaVal }, formatDate(invoice.due_date))),
        ),
      ),

      // ── Service location (only when Sandra switched it on for this invoice) ──
      serviceLocs.length > 0 ? V({ key: 'svc-loc', style: { marginBottom: 12 } },
        T({ style: s.infoLabel }, 'Service location'),
        ...serviceLocs.map((line, i) => T({ key: `svc-${i}`, style: s.infoMuted }, line)),
      ) : null,

      // ── Table header ──
      V({ style: s.tableHeaderRow },
        V({ style: s.cDate  }, T({ style: s.thText   }, 'Date')),
        V({ style: s.cDesc  }, T({ style: s.thText   }, 'Description')),
        anyHourly ? V({ style: s.cRate  }, T({ style: s.thCenter }, 'Rate / Hr')) : null,
        anyHourly ? V({ style: s.cHours }, T({ style: s.thCenter }, 'Hours')) : null,
        V({ style: s.cAmt   }, T({ style: s.thRight  }, 'Amount')),
      ),

      // ── Line items — one service row + additional costs per job ──
      // Period invoice: a single combined row, then no per-job rows at all.
      ...(period ? [
        V({ key: 'period-line', style: s.tableRow },
          V({ style: s.cDate }, T({ style: s.tdMuted }, monthLabel(invoice.period_start) || '—')),
          V({ style: s.cDesc },
            T({ style: { fontSize: 10, color: INK } }, period.description),
            period.datesText ? T({ style: { fontSize: 7.5, color: LIGHT, marginTop: 2 } }, `Dates of service: ${period.datesText}`) : null,
          ),
          V({ style: s.cAmt }, T({ style: s.tdRight }, `$${period.subtotal.toFixed(2)}`)),
        ),
      ] : []),
      ...(period ? [] : allJobs).flatMap((job, idx) => {
        const f = allF[idx];
        return [
          V({ key: `job-${job.id}`, style: s.tableRow },
            V({ style: s.cDate  },
              T({ style: s.tdMuted }, job.scheduled_date ? formatDate(job.scheduled_date) : '—'),
              formatJobTime(job) ? T({ style: { fontSize: 7.5, color: LIGHT, marginTop: 1 } }, formatJobTime(job)) : null,
            ),
            V({ style: s.cDesc },
              T({ style: { fontSize: 10, color: INK } }, job.service_name || 'Professional Services'),
              !f.isHourly ? T({ style: { fontSize: 7, color: LIGHT, marginTop: 2 } }, 'Flat rate') : null,
              // Mirrors the per-job payment badge in InvoiceView.jsx — keep both in sync.
              (() => {
                const badge = getJobPaymentBadge(invoice, job.id);
                if (!badge) return null;
                return T({ style: { fontSize: 7, fontFamily: 'Helvetica-Bold', letterSpacing: 0.5, marginTop: 3, color: badge.kind === 'paid' ? PAID : '#B45309' } },
                  badge.text);
              })(),
            ),
            anyHourly ? V({ style: s.cRate  }, f.isHourly ? T({ style: s.tdCenter }, `$${f.rate.toFixed(2)}`) : T({ style: s.tdCenter }, '')) : null,
            anyHourly ? V({ style: s.cHours }, f.isHourly ? T({ style: s.tdCenter }, f.hours.toFixed(1))     : T({ style: s.tdCenter }, '')) : null,
            V({ style: s.cAmt   }, T({ style: s.tdRight  }, `$${f.subtotal.toFixed(2)}`)),
          ),
          ...f.activeCosts.map((item, i) =>
            V({ key: `cost-${job.id}-${i}`, style: s.tableRowAlt },
              V({ style: s.cDate  }),
              V({ style: s.cDesc  },
                T({ style: s.tdMuted },
                  T({ style: s.tdPink }, 'Additional Cost  '),
                  item.description || 'Miscellaneous',
                ),
              ),
              anyHourly ? V({ style: s.cRate  }) : null,
              anyHourly ? V({ style: s.cHours }) : null,
              V({ style: s.cAmt   }, T({ style: s.tdRightM }, `$${Number(item.amount).toFixed(2)}`)),
            )
          ),
        ];
      }),

      // ── Consolidated money block (directly under line items) ──
      V({ style: { alignItems: 'flex-end', marginTop: 6, marginBottom: 12 } },
        V({ style: { width: 240 } },
          // 1. Subtotal
          V({ style: s.tRow },
            T({ style: s.tLabel }, 'Subtotal'),
            T({ style: s.tVal   }, `$${shownSubtotal.toFixed(2)}`),
          ),
          // 2. HST (only when > 0)
          shownTax > 0 ? V({ style: s.tRow },
            T({ style: s.tLabel }, `HST (${(aggTaxRate * 100).toFixed(0)}%)`),
            T({ style: s.tVal   }, `$${shownTax.toFixed(2)}`),
          ) : null,
          // 3. Invoice total
          V({ style: s.tDueRow },
            T({ style: s.tDueLabel }, 'Invoice Total'),
            T({ style: s.tDueVal }, `$${shownTotal.toFixed(2)}`),
          ),
          // 4. Payments received (one line each: date · method · amount, with service + date of job if multi-job)
          invoice.payments?.length > 0 ? V({ style: { marginTop: 4, marginBottom: 2 } },
            T({ style: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: '#999', letterSpacing: 0.8, textTransform: 'uppercase', paddingLeft: 10, paddingRight: 10, marginBottom: 3 } }, 'Payments Received'),
            ...invoice.payments.map((p, i) => {
              const relatedJob = jobById[p.job_id];
              const isMulti = allJobs.length > 1;
              const dateLine = p.payment_method
                ? `${formatDate(p.payment_date)} · ${p.payment_method}`
                : formatDate(p.payment_date);
              return V({ key: p.id ?? `pmt-${i}`, style: { paddingLeft: 10, paddingRight: 10, marginBottom: 4 } },
                isMulti && relatedJob ? T({ style: { fontSize: 8, fontFamily: 'Helvetica-Bold', color: INK, marginBottom: 1 } },
                  relatedJob.service_name || 'Professional Services',
                  relatedJob.scheduled_date ? T({ style: { fontFamily: 'Helvetica', color: LIGHT } }, ` · ${formatDate(relatedJob.scheduled_date)}${formatJobTime(relatedJob) ? ` · ${formatJobTime(relatedJob)}` : ''}`) : null,
                ) : null,
                V({ style: { flexDirection: 'row', justifyContent: 'space-between' } },
                  T({ style: { fontSize: 8, color: MUTED } }, dateLine),
                  T({ style: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: PAID } }, `$${Number(p.amount).toFixed(2)}`),
                ),
              );
            }),
          ) : null,
          // 5. Balance still owing (red) — or Paid in full ✓ (green) on a receipt
          invoice.isPaidInFull ? V({ style: [s.balanceWrap, { borderTopWidth: 0, paddingTop: 4 }] },
            V({ style: s.balanceMainRow },
              T({ style: s.balanceLabel }, 'Balance'),
              T({ style: { fontSize: 10, fontFamily: 'Helvetica-Bold', color: PAID } }, 'Paid in full ✓'),
            ),
          ) : (invoice.payments?.length > 0) ? V({ style: s.balanceWrap },
            V({ style: s.balanceMainRow },
              T({ style: s.balanceLabel }, 'Balance still owing'),
              T({ style: [s.balanceVal, { color: '#DC2626' }] }, `$${invoice.balanceOwing.toFixed(2)}`),
            ),
          ) : null,
          // 6. Account-credit note
          creditRow,
          // 7. If payment also covered jobs not on this invoice (alsoPaid)
          invoice.alsoPaid?.length > 0 ? V({ style: { marginTop: 6, paddingTop: 4, borderTopWidth: 1, borderTopColor: '#eee', paddingLeft: 10, paddingRight: 10 } },
            T({ style: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: LABEL_C, letterSpacing: 0.5, marginBottom: 3 } }, 'This payment also covered:'),
            ...invoice.alsoPaid.map(({ job: paidJob, total, paid, owing, taxAmount, amountApplied }, i) => {
              const dateText = paidJob.scheduled_date ? formatDate(paidJob.scheduled_date) : '—';
              const timeText = formatJobTime(paidJob);
              const line1Text = timeText ? `${dateText} · ${timeText}` : dateText;
              const line2Text = `${paidJob.service_name || 'Professional Services'} · ${describeJobCalc(paidJob, biz)}`;
              const isPartPaid = paid > 0.009 && owing > 0.009;
              const line3Text = isPartPaid
                ? `Job total $${total.toFixed(2)}${taxAmount > 0 ? ' incl. HST' : ''} · paid $${paid.toFixed(2)} · owing $${owing.toFixed(2)}`
                : null;
              const displayAmt = typeof amountApplied === 'number' ? amountApplied : total;
              return V({ key: paidJob.id ?? `ap-${i}`, style: { paddingTop: 3, paddingBottom: 3, borderBottomWidth: 1, borderBottomColor: '#f9f9f9' } },
                V({ style: { flexDirection: 'row', justifyContent: 'space-between' } },
                  T({ style: { fontSize: 8, color: MUTED } }, line1Text),
                  T({ style: { fontSize: 8, fontFamily: 'Helvetica-Bold', color: PAID } }, `$${displayAmt.toFixed(2)}`),
                ),
                T({ style: { fontSize: 7.5, color: '#666', marginTop: 1 } }, line2Text),
                line3Text ? T({ style: { fontSize: 7, color: '#888', marginTop: 1 } }, line3Text) : null,
              );
            }),
          ) : null,
        ),
      ),

      // ── Other unpaid jobs for this client (Section B) ──
      invoice.otherOutstanding?.length > 0 ?
        V({ style: s.outstandingWrap },
          T({ style: s.outSectionLabel }, 'Other unpaid jobs'),
          T({ style: s.outSectionDesc  }, "These are not part of this invoice's total. Shown so you can see everything still owing."),
          ...invoice.otherOutstanding.map(({ job: otherJob, owing, total, paid, taxAmount }) => {
            const dateText = otherJob.scheduled_date ? formatDate(otherJob.scheduled_date) : '—';
            const timeText = formatJobTime(otherJob);
            const line1Text = timeText ? `${dateText} · ${timeText}` : dateText;
            const line2Text = `${otherJob.service_name || 'Professional Services'} · ${describeJobCalc(otherJob, biz)}`;
            const isPartPaid = paid > 0.009 && owing > 0.009;
            const line3Text = isPartPaid
              ? `Job total $${total.toFixed(2)}${taxAmount > 0 ? ' incl. HST' : ''} · paid $${paid.toFixed(2)} · owing $${owing.toFixed(2)}`
              : null;
            return V({ key: otherJob.id, style: { paddingTop: 4, paddingBottom: 4, borderBottomWidth: 1, borderBottomColor: '#f5f5f5' } },
              V({ style: { flexDirection: 'row', justifyContent: 'space-between' } },
                T({ style: { fontSize: 8.5, color: MUTED } }, line1Text),
                T({ style: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: '#DC2626' } }, `$${owing.toFixed(2)}`),
              ),
              T({ style: { fontSize: 8, color: '#666', marginTop: 1 } }, line2Text),
              line3Text ? T({ style: { fontSize: 7.5, color: '#888', marginTop: 1 } }, line3Text) : null,
            );
          }),
          V({ style: s.outTotalRow },
            T({ style: s.outTotalLabel }, 'Total still owing, all jobs'),
            T({ style: s.outTotalVal   }, `$${invoice.runningTotalOwing.toFixed(2)}`),
          ),
        )
      : null,


      // ── Payment footer (only on unpaid invoices) ──
      !isReceipt ? V({ style: s.footerBorder },
        T({ style: s.footerLabel }, 'Payment'),
        T({ style: s.footerText  }, `e-Transfer to ${biz.email || 'sandra@supermomforhire.com'}\nReference: Invoice #${invoice.invoice_number}`),
      ) : null,
      T({ style: s.thankYou }, 'Thank you for letting Supermom save the day.'),
    )
  );
}

export async function buildInvoicePdfBuffer(invoice) {
  // The custom `el()` helper's return type doesn't line up with react-pdf's
  // strict `ReactElement<DocumentProps>` expectation at this one boundary
  // (works fine everywhere else `el()` is used in this file) — narrow cast
  // right at the seam rather than loosening el()'s typing generally.
  return await renderToBuffer(el(InvoiceDocument, { invoice }) as any);
}
