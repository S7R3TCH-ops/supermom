import { Fragment, useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { formatPhone } from '../lib/phone';
import { fetchInvoiceById, setInvoiceShowServiceAddress, settleInvoiceOutstanding, voidInvoiceSettlement, addJobsToInvoice, LAST_ROUND_WINDOW_MS } from '../data/invoicesRepo';
import { computeJobFinancials } from '../lib/financialMath';
import { getJobPaymentBadge, describeJobCalc } from '../lib/invoiceBalances';
import { allocatePayment, parsePaymentAmount } from '../lib/paymentWaterfall';
import { buildPaymentPreview, buildPaymentReceipt, getLastPaymentRound } from '../lib/paymentPreview';
import { useAuth } from '../context/AuthContext';
import { getCurrentBusinessId } from '../data/currentBusiness';
import { authHeaders } from '../lib/supabase';
import { notifyDataChanged } from '../data/useData';
import { logClientError } from '../lib/errorTracking';
import { resolveEmailFailureOutcome, latestSentStamps } from '../lib/invoiceEmailOutcome';
import { isStandalonePwa, fetchPdfFile, canShareFile, shareFile } from '../lib/pdfShare';
import { invoiceServiceLocations } from '../lib/serviceLocation';
import { isPeriodInvoice, buildPeriodLine, invoiceIssuedTo, invoiceFileLabel, monthLabel } from '../lib/periodInvoice';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function formatDate(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  return `${MONTHS[parseInt(m, 10) - 1]} ${parseInt(d, 10)}, ${y}`;
}

// "9:00 AM – 12:30 PM" from a job's scheduled_time + duration (hours).
// Same-named jobs on the same date stay distinguishable on the document.
// Mirrored in api/_lib/invoicePdf.ts — keep both in sync.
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

// Client emails must never land in error_logs (server messages can echo the recipient).
const scrubEmails = (msg) => String(msg ?? '').replace(/[^\s"'<>,;]+@[^\s"'<>,;]+/g, '[email]');

const LABEL = { fontSize: 10, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '1px', marginBottom: 8 };

export default function InvoiceView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { session } = useAuth();
  const [invoice, setInvoice]       = useState(null);
  const [loading, setLoading]       = useState(true);
  const [error, setError]           = useState(null);
  const [emailState, setEmailState] = useState('idle');
  const [emailNote, setEmailNote] = useState(null); // server's reason when it rejects the address (HTTP 400)
  const [invoiceSentAt, setInvoiceSentAt] = useState(null);
  const [receiptSentAt, setReceiptSentAt] = useState(null);
  const [isOwner, setIsOwner]       = useState(false);
  const [settleState, setSettleState] = useState('idle'); // idle | saving | error
  const [method, setMethod]         = useState('e-Transfer');
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [amountStr, setAmountStr]   = useState(''); // blank = pay selected jobs in full
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [addJobIds, setAddJobIds]   = useState(() => new Set());
  const [addState, setAddState]     = useState('idle'); // idle | saving | error
  const [settlementReceipt, setSettlementReceipt] = useState(null);
  const settlingRef = useRef(false);
  const addingRef   = useRef(false);
  const emailTimerRef = useRef(null);
  const [svcBusy, setSvcBusy] = useState(false);
  const [svcErr, setSvcErr] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);     // standalone PWA only: fetching the PDF
  const [pdfFile, setPdfFile] = useState(null);      // fetched File waiting for a fresh tap to share
  const [pdfError, setPdfError] = useState(false);
  const pdfBusyRef = useRef(false);
  const stampsStaleRef = useRef(false); // true if the post-send re-read failed, so held stamps may be old
  const wrapRef = useRef(null);
  const boxRef = useRef(null);
  const [scale, setScale] = useState(1);
  const [boxNaturalH, setBoxNaturalH] = useState(0);

  useEffect(() => {
    if (!invoice) return;
    function measure() {
      if (!wrapRef.current || !boxRef.current) return;
      const w = wrapRef.current.offsetWidth;
      const s = Math.min(1, w / 800);
      setScale(s);
      setBoxNaturalH(boxRef.current.scrollHeight);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(wrapRef.current);
    ro.observe(boxRef.current);
    requestAnimationFrame(measure);
    return () => ro.disconnect();
  }, [invoice]);

  // keepSelections: refresh data without resetting the settle / add-to-invoice checkboxes
  // (used by the email-failure recheck so it doesn't wipe her in-progress choices).
  function reload({ keepSelections = false } = {}) {
    return fetchInvoiceById(id)
      .then(inv => {
        setInvoice(inv);
        const stamps = latestSentStamps(inv);
        setInvoiceSentAt(stamps.invoiceSentAt);
        setReceiptSentAt(stamps.receiptSentAt);
        if (keepSelections) return inv;
        // Default invoice jobs (only) to selected for settle panel
        const settleIds = (inv.invoiceJobBalances ?? [])
          .filter(b => b.owing > 0.01).map(b => b.job.id);
        setSelectedIds(new Set(settleIds));
        // Default all other unpaid outstanding (not on this invoice) to checked for add-to-invoice panel
        const invJobIds = new Set((inv.invoice_jobs || []).map(ij => ij.job_id));
        const addable = (inv.otherOutstanding ?? []).filter(b => !invJobIds.has(b.job.id));
        setAddJobIds(new Set(addable.map(b => b.job.id)));
        return inv;
      });
  }

  useEffect(() => () => clearTimeout(emailTimerRef.current), []);

  useEffect(() => {
    reload()
      .catch(err => { console.error('Failed to load invoice:', err); setError(err.message); })
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Owner-only actions: this page is public (/i/:id), so gate mutating UI behind a logged-in
  // session whose business matches the invoice. Mutations are also RLS-protected server-side.
  useEffect(() => {
    let alive = true;
    (async () => {
      if (!session || !invoice) { if (alive) setIsOwner(false); return; }
      try {
        const bid = await getCurrentBusinessId();
        if (alive) setIsOwner(!!bid && bid === invoice.business_id);
      } catch { if (alive) setIsOwner(false); }
    })();
    return () => { alive = false; };
  }, [session, invoice]);

  if (loading) return <div style={{ padding: 40, textAlign: 'center', fontFamily: 'var(--font-ui)', color: 'var(--ink-muted)' }}>Loading Invoice…</div>;
  if (error)   return <div style={{ padding: 40, textAlign: 'center', fontFamily: 'var(--font-ui)', color: 'var(--ink-muted)' }}>This invoice couldn't be loaded. Please contact Sandra at (416) 738-0309.</div>;
  if (!invoice) return <div style={{ padding: 40, textAlign: 'center', fontFamily: 'var(--font-ui)', color: 'var(--ink-muted)' }}>Invoice not found.</div>;

  const biz            = invoice.businesses || {};
  const client         = invoice.clients    || {};
  const allInvoiceJobs = (invoice.invoice_jobs || []).map(ij => ij.jobs).filter(Boolean)
    .sort((a, b) => new Date(a.scheduled_date) - new Date(b.scheduled_date));
  const jobByIdMap     = Object.fromEntries(allInvoiceJobs.map(j => [j.id, j]));
  const isReceipt      = !!invoice.isPaidInFull;
  const serviceLocs    = invoiceServiceLocations(invoice);
  // Company period invoice: ONE combined line (service + month, dates of service underneath).
  // Mirrors api/_lib/invoicePdf.ts - keep both in sync.
  const period         = isPeriodInvoice(invoice) ? buildPeriodLine({ periodStart: invoice.period_start, jobs: allInvoiceJobs, business: biz }) : null;
  const anyHourly      = !period && allInvoiceJobs.some(j => j.pricing_type === 'Hourly');
  const allFinancials  = allInvoiceJobs.map(j => computeJobFinancials(j, biz));
  const aggSubtotal    = allFinancials.reduce((s, f) => s + f.subtotal, 0);
  const aggAdditional  = allFinancials.reduce((s, f) => s + f.additionalTotal, 0);
  const aggTax         = allFinancials.reduce((s, f) => s + f.taxAmount, 0);
  const aggTotal       = allFinancials.reduce((s, f) => s + f.total, 0);
  const aggTaxRate     = allFinancials[0]?.taxRate || 0;
  const shownSubtotal  = period ? period.subtotal : aggSubtotal + aggAdditional;
  const shownTax       = period ? period.hst : aggTax;
  const shownTotal     = period ? period.total : aggTotal;
  const logoSrc    = biz.logo_url || '/branding/logo-final-white-bg.png';
  const bizCity    = [[biz.city, biz.province].filter(Boolean).join(', '), biz.postal_code].filter(Boolean).join(' ');
  const issued     = invoiceIssuedTo(client);
  const clientCity = issued.city;

  // Jobs the owner can mark paid: only jobs on THIS invoice with remaining balance
  const outstandingJobs = (invoice.invoiceJobBalances ?? [])
    .filter(b => b.owing > 0.01)
    .map(b => ({ id: b.job.id, label: b.job.service_name || 'Professional Services', date: b.job.scheduled_date, owing: b.owing, paid: b.paid ?? 0 }));
  const selectedTotal = outstandingJobs
    .filter(j => selectedIds.has(j.id))
    .reduce((s, j) => s + j.owing, 0);
  // Optional partial amount — applied oldest job first; can't exceed what's selected.
  const parsedAmount = parsePaymentAmount(amountStr);
  const amountError = Number.isNaN(parsedAmount)
    ? 'Enter a dollar amount'
    : parsedAmount !== null && Math.round(parsedAmount * 100) > Math.round(selectedTotal * 100)
      ? `More than the $${selectedTotal.toFixed(2)} owing`
      : null;
  const payTotal = parsedAmount ?? selectedTotal;
  const isPartialPay = parsedAmount !== null && !amountError && Math.round(parsedAmount * 100) < Math.round(selectedTotal * 100);
  const showSettlePanel = isOwner && outstandingJobs.length > 0 && !!(invoiceSentAt || receiptSentAt);
  const showUndo = isOwner && (invoice.settlementCount || 0) > 0;
  const selectedTargets = outstandingJobs.filter(j => selectedIds.has(j.id));
  const paymentPreview = selectedTargets.length > 0 && !amountError
    ? buildPaymentPreview(selectedTargets, parsedAmount)
    : null;
  const lastRound = getLastPaymentRound(invoice.payments, invoice.id, LAST_ROUND_WINDOW_MS);
  const allInvoiceJobIdSet = new Set(allInvoiceJobs.map(j => j.id));
  const otherUnpaidJobs = (invoice.otherOutstanding ?? []).filter(b => !allInvoiceJobIdSet.has(b.job.id));
  const addableJobs = otherUnpaidJobs.filter(b => addJobIds.has(b.job.id));
  const addableCount = addableJobs.length;

  function toggleJob(jobId) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId); else next.add(jobId);
      return next;
    });
  }

  function toggleAddJob(jobId) {
    setAddJobIds(prev => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId); else next.add(jobId);
      return next;
    });
  }

  async function handleAddJobs() {
    const toAdd = otherUnpaidJobs.filter(b => addJobIds.has(b.job.id)).map(b => b.job.id);
    if (addingRef.current || toAdd.length === 0) return;
    addingRef.current = true;
    setAddState('saving');
    try {
      await addJobsToInvoice(id, toAdd);
      await reload();
      notifyDataChanged();
      setAddState('idle');
    } catch (e) {
      console.error('Add jobs error:', e);
      setAddState('error');
      setTimeout(() => setAddState('idle'), 4000);
    } finally {
      addingRef.current = false;
    }
  }

  async function handleSettle() {
    if (settlingRef.current || selectedIds.size === 0 || amountError) return;
    settlingRef.current = true;
    setSettleState('saving');
    try {
      const targets = outstandingJobs.filter(j => selectedIds.has(j.id));
      const normalizedTargets = targets.map(j => ({ jobId: j.id, owing: j.owing, date: j.date }));
      const allocations = allocatePayment(normalizedTargets, parsedAmount);
      const totalPaid = allocations.reduce((s, a) => s + a.amount, 0);
      const receipt = buildPaymentReceipt(allocations, totalPaid, targets);

      await settleInvoiceOutstanding(id, method, [...selectedIds], parsedAmount);
      setAmountStr('');
      setSettlementReceipt(receipt);
      await reload();
      notifyDataChanged();
      setSettleState('idle');
    } catch (e) {
      console.error('Settle error:', e);
      if (e?.paymentRecorded) {
        // Money is already recorded — never leave a retry that would record it twice.
        setAmountStr('');
        await reload().catch(() => {});
        notifyDataChanged();
        setSettleState('saved-warn');
        setTimeout(() => setSettleState('idle'), 8000);
      } else {
        setSettleState('error');
        setTimeout(() => setSettleState('idle'), 4000);
      }
    } finally {
      settlingRef.current = false;
    }
  }

  async function handleUndo() {
    if (settlingRef.current) return;
    if (!confirmUndo) { setConfirmUndo(true); setTimeout(() => setConfirmUndo(false), 4000); return; }
    setConfirmUndo(false);
    settlingRef.current = true;
    setSettleState('saving');
    try {
      await voidInvoiceSettlement(id, null, { lastRoundOnly: true });
      await reload();
      notifyDataChanged();
      setSettleState('idle');
    } catch (e) {
      console.error('Undo error:', e);
      setSettleState('error');
      setTimeout(() => setSettleState('idle'), 4000);
    } finally {
      settlingRef.current = false;
    }
  }

  // Per-invoice switch: whether the service address prints on the invoice/receipt (default off).
  // It lives on the invoice row, so the page, the PDF download and the emailed PDF all follow it.
  async function handleToggleServiceAddress(next) {
    setSvcBusy(true); setSvcErr('');
    // A PDF fetched before the tick changed would still carry the old address: drop it.
    setPdfFile(null); setPdfError(false);
    try {
      await setInvoiceShowServiceAddress(id, next);
      // Saved: the tick must show what emails and PDFs will now use, even if the reload fails.
      setInvoice(prev => (prev ? { ...prev, show_service_address: next } : prev));
      await reload({ keepSelections: true }).catch(() => setSvcErr('Saved. Reopen this page to see the change.'));
    } catch (e) {
      console.error('Service address toggle error:', e);
      setSvcErr(e.message || 'Could not change that');
    } finally {
      setSvcBusy(false);
    }
  }

  async function handleEmail() {
    if (!client.email) return;
    clearTimeout(emailTimerRef.current); // a stale reset must not fire mid-send
    setEmailState('sending');
    setEmailNote(null);
    // The server stamps *_sent_at only after the mail goes out. If the response is lost
    // (iOS PWA fetch abort, timeout), a changed stamp is the proof it was sent.
    // Snapshot must hold SERVER stamps only (never client-clock values), else a failed
    // resend would look like a change. If the last post-send re-read failed they may be
    // old: refresh first, and if that fails treat the snapshot as unknown (never 'sent').
    let before = { invoiceSentAt, receiptSentAt };
    if (stampsStaleRef.current) {
      try { before = latestSentStamps(await reload({ keepSelections: true })); stampsStaleRef.current = false; }
      catch { before = null; }
    }
    const startedAt = Date.now();
    const visibilityAtStart = document.visibilityState;
    let status = null; // HTTP status of a non-ok response; stays null for network-level errors
    try {
      const res = await fetch('/api/invoice', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          invoiceId: id,
          clientEmail: client.email,
          clientName: client.first_name,
          clientLastName: invoiceFileLabel(client),
          invoiceNumber: invoice.invoice_number,
          bizName: biz.name || 'Supermom for Hire',
          bizEmail: biz.email,
        }),
      });
      if (!res.ok) { status = res.status; throw new Error(await res.text()); }
      await res.json();
      // Pull the server's real stamps (not the client clock) so the next send's snapshot is exact.
      try { await reload({ keepSelections: true }); stampsStaleRef.current = false; }
      catch (re) { stampsStaleRef.current = true; console.error('Post-send refresh error:', re); }
      notifyDataChanged();
      setEmailState('sent');
      emailTimerRef.current = setTimeout(() => setEmailState(st => (st === 'sent' ? 'idle' : st)), 4000);
    } catch (e) {
      console.error('Email error:', e);
      if (status === 400) {
        // The server refused the address (invalid / mistyped / domain can't receive mail). Show why.
        try { setEmailNote(JSON.parse(e.message)?.error || null); } catch { /* not JSON: keep generic label */ }
      }
      let after = null;
      try { after = latestSentStamps(await reload({ keepSelections: true })); } catch (re) { console.error('Email recheck error:', re); }
      const outcome = resolveEmailFailureOutcome({ before, after, status });
      const logErr = new Error(scrubEmails(e?.message));
      logErr.name = e?.name || 'Error';
      logClientError(logErr, {
        type: 'invoice_email_send',
        severity: outcome === 'sent' ? 'warning' : 'error',
        outcome,
        invoiceId: id,
        httpStatus: status,
        errorName: logErr.name,
        elapsedMs: Date.now() - startedAt,
        visibilityAtStart,
        visibilityNow: document.visibilityState,
        recheckFailed: after === null,
      });
      if (outcome === 'sent') {
        notifyDataChanged();
        setEmailState('sent');
        emailTimerRef.current = setTimeout(() => setEmailState(st => (st === 'sent' ? 'idle' : st)), 4000);
      } else {
        // 'error' | 'unsure'. 'unsure' is the double-send warning: stays until the next click.
        setEmailState(outcome);
      }
    }
  }

  const docLabel   = isReceipt ? 'Receipt' : 'Invoice';

  // iOS home-screen PWA has no browser chrome: navigating to the attachment PDF strands the user
  // on it. Fetch it and open the native share sheet instead (Save to Files, Print, Mail...).
  const standalone = isStandalonePwa();
  const pdfFilename = `${invoiceFileLabel(client)}_${docLabel}_${invoice.invoice_number || 'Invoice'}.pdf`;
  // A held file is only valid for the current doc (invoice vs receipt can flip after a payment).
  const readyFile = pdfFile && pdfFile.name === pdfFilename ? pdfFile : null;

  async function runShare(file) {
    try {
      const outcome = await shareFile(file, file.name.replace(/\.pdf$/, ''));
      if (outcome === 'needs-tap') {
        // Second refusal on a fresh tap means sharing really isn't available right now.
        if (file === readyFile) { setPdfFile(null); setPdfError(true); }
        else setPdfFile(file);
        return;
      }
      setPdfFile(null); // 'shared' | 'cancelled'
    } catch (e) {
      console.error('PDF share error:', e);
      logClientError(e, { type: 'invoice_pdf_share', invoiceId: id, errorName: e?.name });
      setPdfFile(null);
      setPdfError(true);
    }
  }

  async function handleDownloadPdf() {
    if (pdfBusyRef.current) return;
    setPdfError(false);
    // Second tap: share synchronously from this tap (no await first) so iOS counts it as user activation.
    if (readyFile) {
      pdfBusyRef.current = true; // a second tap while the sheet is open must not call share() again
      setPdfBusy(true);
      runShare(readyFile).finally(() => { pdfBusyRef.current = false; setPdfBusy(false); });
      return;
    }
    pdfBusyRef.current = true;
    setPdfBusy(true);
    try {
      const file = await fetchPdfFile(`/api/invoice?id=${id}`, pdfFilename);
      if (!canShareFile(file)) throw new Error('Sharing PDFs is not supported on this device');
      await runShare(file);
    } catch (e) {
      console.error('PDF prepare error:', e);
      logClientError(e, { type: 'invoice_pdf_prepare', invoiceId: id, errorName: e?.name });
      setPdfError(true);
    } finally {
      pdfBusyRef.current = false;
      setPdfBusy(false);
    }
  }

  const emailLabel = emailState === 'sending' ? 'Sending…'
    : emailState === 'sent'    ? '✓ Sent!'
    : emailState === 'error'   ? (emailNote ? `✗ ${emailNote}` : '✗ Failed — retry')
    : emailState === 'unsure'  ? "Couldn't confirm — check Sent mail before resending"
    : client.email             ? `Email ${docLabel}`
    : 'No Email on File';

  return (
    <div className="print-page" style={{ minHeight: '100svh', background: '#f9f9f9', padding: '20px 10px', fontFamily: 'var(--font-ui)' }}>
      <style>{`
        @page { margin: 0; }
        @media print {
          body { background: white !important; padding: 0 !important; margin: 0 !important; }
          .no-print { display: none !important; }
          .print-page { background: white !important; padding: 0 !important; }
          .invoice-box {
            box-shadow: none !important;
            border: none !important;
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 0.4in 0.5in 0.4in !important;
          }
          .table-wrap { overflow: visible !important; }
          .invoice-footer { page-break-inside: avoid; }
        }
        .invoice-box {
          background: white;
          max-width: 800px;
          margin: 0 auto;
          padding: 44px;
          box-shadow: 0 10px 30px rgba(0,0,0,0.05);
          border: 1px solid #eee;
          font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;
          color: #1a1a1a;
        }
        .inv-display { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; }
        .info-grid {
          display: grid;
          grid-template-columns: 1fr 1fr 1fr;
          gap: 24px;
          margin-bottom: 16px;
          font-size: 13px;
          line-height: 1.4;
        }
        .table-wrap {
          width: 100%;
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
          margin-bottom: 10px;
        }
        .table-wrap table {
          width: 100%;
          min-width: 520px;
          border-collapse: collapse;
        }
        @media (max-width: 600px) {
          .invoice-box { padding: 16px 12px; }
        }
        @media print {
          .invoice-scale-wrap { height: auto !important; overflow: visible !important; }
          .invoice-box { transform: none !important; width: 100% !important; max-width: none !important; }
        }
      `}</style>

      {/* Toolbar */}
      <div className="no-print" style={{ maxWidth: 800, margin: '0 auto 15px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ fontSize: 12, color: 'var(--ink-muted)', fontWeight: 600 }}>✦ PREVIEW</div>
          {invoiceSentAt && (
            <div style={{ fontSize: 11, color: '#888' }}>
              Invoice sent {new Date(invoiceSentAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' })}
            </div>
          )}
          {receiptSentAt && (
            <div style={{ fontSize: 11, color: '#16A34A', fontWeight: 600 }}>
              ✓ Receipt sent {new Date(receiptSentAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' })}
            </div>
          )}
          {/* has_service_address: the public read strips locations, so the server says whether one exists. */}
          {isOwner && invoice.has_service_address && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, fontSize: 12, color: 'var(--ink-muted)', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={!!invoice.show_service_address}
                disabled={svcBusy || pdfBusy || emailState === 'sending'}
                onChange={e => handleToggleServiceAddress(e.target.checked)}
                style={{ width: 22, height: 22, flexShrink: 0, accentColor: '#FC4693' }}
              />
              Show service address on this {docLabel.toLowerCase()}
            </label>
          )}
          {svcErr && <div style={{ fontSize: 11, color: '#B91C1C' }}>{svcErr}</div>}
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button
            onClick={() => { if (window.history.length > 1) navigate(-1); else window.close(); }}
            style={{
              background: 'white', color: 'var(--ink-muted)', border: '1.5px solid #ddd',
              padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            ← Back
          </button>
          {isOwner && <button
            onClick={handleEmail}
            disabled={!client.email || svcBusy || emailState === 'sending' || emailState === 'sent'}
            style={{
              background: emailState === 'sent' ? '#16A34A' : 'white',
              color: emailState === 'sent' ? 'white' : emailState === 'unsure' ? '#B45309' : client.email ? 'var(--pink)' : '#bbb',
              border: `1.5px solid ${emailState === 'sent' ? '#16A34A' : emailState === 'unsure' ? '#B45309' : client.email ? 'var(--pink)' : '#ddd'}`,
              padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700,
              // 'unsure' label is long: let it wrap instead of blowing out the toolbar
              ...(emailState === 'unsure' || (emailState === 'error' && emailNote) ? { maxWidth: 240, whiteSpace: 'normal', textAlign: 'left', lineHeight: 1.3 } : {}),
              cursor: client.email && !svcBusy && ['idle', 'error', 'unsure'].includes(emailState) ? 'pointer' : 'not-allowed',
              transition: 'all 0.2s',
            }}
          >
            {emailLabel}
          </button>}
          {standalone ? (
            <button
              onClick={handleDownloadPdf}
              disabled={pdfBusy || svcBusy}
              style={{
                background: 'var(--pink)', color: 'white', border: 'none', textDecoration: 'none',
                padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700,
                cursor: pdfBusy || svcBusy ? 'not-allowed' : 'pointer', boxShadow: '0 4px 12px rgba(233,30,106,0.2)',
                display: 'inline-block', opacity: pdfBusy || svcBusy ? 0.7 : 1,
              }}
            >
              {pdfBusy ? 'Preparing…' : readyFile ? 'Ready — tap to share' : 'Download PDF'}
            </button>
          ) : (
            <a
              href={`/api/invoice?id=${id}`}
              download
              aria-disabled={svcBusy || undefined}
              onClick={svcBusy ? e => e.preventDefault() : undefined}
              style={{
                background: 'var(--pink)', color: 'white', textDecoration: 'none',
                padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700,
                cursor: svcBusy ? 'not-allowed' : 'pointer', boxShadow: '0 4px 12px rgba(233,30,106,0.2)',
                display: 'inline-block', opacity: svcBusy ? 0.7 : 1, pointerEvents: svcBusy ? 'none' : undefined,
              }}
            >
              Download PDF
            </a>
          )}
          <button
            disabled={svcBusy}
            onClick={() => {
              const prev = document.title;
              document.title = `${invoiceFileLabel(client)}_${docLabel}_${invoice.invoice_number || docLabel}`;
              window.print();
              setTimeout(() => { document.title = prev; }, 500);
            }}
            style={{
              background: 'white', color: 'var(--ink-muted)', border: '1.5px solid #ddd',
              padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700,
              cursor: svcBusy ? 'not-allowed' : 'pointer', opacity: svcBusy ? 0.7 : 1,
            }}
          >
            Print
          </button>
          {showUndo && (
            <button
              onClick={handleUndo}
              disabled={settleState === 'saving'}
              style={{
                background: 'white', color: confirmUndo ? '#DC2626' : 'var(--ink-muted)',
                border: `1.5px solid ${confirmUndo ? '#DC2626' : '#ddd'}`,
                padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700, cursor: 'pointer',
              }}
            >
              {settleState === 'saving'
                ? 'Working…'
                : settleState === 'error'
                  ? '✗ Failed — retry'
                  : confirmUndo
                    ? lastRound
                      ? `Undo the $${lastRound.amount.toFixed(2)} payment recorded ${lastRound.dateStr}?`
                      : 'Tap again to undo'
                    : '↩ Undo last payment'}
            </button>
          )}
        </div>
      </div>
      {standalone && pdfError && (
        <div className="no-print" role="alert" style={{ maxWidth: 800, margin: '-5px auto 15px', fontSize: 12, color: '#DC2626', fontWeight: 600 }}>
          Couldn't prepare the PDF. Please try again.
        </div>
      )}

      {/* Owner-only: add other outstanding jobs to this invoice as line items */}
      {isOwner && !invoice.isPaidInFull && otherUnpaidJobs.length > 0 && (
        <div className="no-print" style={{ maxWidth: 800, margin: '0 auto 15px', background: 'white', border: '1.5px solid #EAE2D8', borderRadius: 12, padding: '14px 16px' }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '1px', marginBottom: 10 }}>
            {client.first_name || client.name ? `${client.first_name || client.name}'s other unpaid jobs (not on this invoice yet)` : "Other unpaid jobs (not on this invoice yet)"}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
            {otherUnpaidJobs.map(b => (
              <label key={b.job.id} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13, color: '#333' }}>
                <input type="checkbox" checked={addJobIds.has(b.job.id)} onChange={() => toggleAddJob(b.job.id)} style={{ width: 18, height: 18, accentColor: '#FC4693' }} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  {b.job.service_name || 'Professional Services'}
                  <span style={{ color: '#999' }}>{b.job.scheduled_date ? ` · ${formatDate(b.job.scheduled_date)}` : ''}</span>
                </span>
                <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>${b.owing.toFixed(2)}</span>
              </label>
            ))}
          </div>
          <button
            type="button"
            onClick={handleAddJobs}
            disabled={addableCount === 0 || addState === 'saving'}
            style={{
              width: '100%',
              background: addState === 'saving' ? '#ccc' : addableCount === 0 ? '#eee' : 'var(--pink)',
              color: addableCount === 0 ? '#aaa' : 'white', border: 'none',
              padding: '10px 14px', borderRadius: 8, fontSize: 14, fontWeight: 700,
              cursor: addableCount === 0 || addState === 'saving' ? 'not-allowed' : 'pointer',
            }}
          >
            {addState === 'saving'
              ? 'Updating…'
              : addState === 'error'
                ? '✗ Failed — retry'
                : addableCount > 0
                  ? `Add ${addableCount} job${addableCount !== 1 ? 's' : ''} to invoice`
                  : 'Add jobs to invoice'}
          </button>
        </div>
      )}

      {/* Owner-only payment panel — never printed / not on PDF */}
      {showSettlePanel && (
        <div className="no-print" style={{ maxWidth: 800, margin: '0 auto 15px', background: 'white', border: '1.5px solid #FFD6E8', borderRadius: 12, padding: '14px 16px' }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--pink)', textTransform: 'uppercase', letterSpacing: '1px', marginBottom: 10 }}>Record Payment</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
            {outstandingJobs.map(j => (
              <label key={j.id} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13, color: '#333' }}>
                <input type="checkbox" checked={selectedIds.has(j.id)} onChange={() => toggleJob(j.id)} style={{ width: 18, height: 18, accentColor: '#FC4693' }} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  {j.label}
                  <span style={{ color: '#999' }}>{j.date ? ` · ${formatDate(j.date)}` : ''}</span>
                  {j.paid > 0 && (
                    <span style={{ display: 'block', fontSize: 11, color: '#16A34A', fontWeight: 600 }}>
                      ${j.paid.toFixed(2)} already paid
                    </span>
                  )}
                </span>
                <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>${j.owing.toFixed(2)} owing</span>
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <select value={method} onChange={e => setMethod(e.target.value)} style={{ padding: '8px 10px', borderRadius: 8, border: '1.5px solid #ddd', fontSize: 13, fontWeight: 600, color: '#333' }}>
              <option value="e-Transfer">e-Transfer</option>
              <option value="Cash">Cash</option>
            </select>
            <input
              type="text"
              inputMode="decimal"
              value={amountStr}
              onChange={e => setAmountStr(e.target.value)}
              placeholder={`$${selectedTotal.toFixed(2)}`}
              aria-label="Amount received (leave blank for full amount)"
              style={{ width: 110, padding: '8px 10px', borderRadius: 8, border: `1.5px solid ${amountError ? '#DC2626' : '#ddd'}`, fontSize: 13, fontWeight: 600, color: '#333' }}
            />
            <button
              onClick={handleSettle}
              disabled={selectedIds.size === 0 || settleState === 'saving' || !!amountError}
              style={{
                flex: 1, minWidth: 180,
                background: settleState === 'saving' ? '#ccc' : selectedIds.size === 0 || amountError ? '#eee' : '#16A34A',
                color: selectedIds.size === 0 || amountError ? '#aaa' : 'white', border: 'none',
                padding: '10px 14px', borderRadius: 8, fontSize: 14, fontWeight: 700,
                cursor: selectedIds.size === 0 || settleState === 'saving' || amountError ? 'not-allowed' : 'pointer',
              }}
            >
              {settleState === 'saving' ? 'Saving…' : settleState === 'error' ? '✗ Failed — retry' : isPartialPay ? `Record $${payTotal.toFixed(2)} payment` : `Mark Paid — $${payTotal.toFixed(2)}`}
            </button>
          </div>
          {settleState === 'saved-warn' && (
            <div style={{ marginTop: 8, fontSize: 12, fontWeight: 600, color: '#92400E' }}>
              Payment saved, but a status didn't update — check the jobs before recording again.
            </div>
          )}
          {amountError ? (
            <div style={{ marginTop: 8, fontSize: 12, fontWeight: 600, color: '#DC2626' }}>
              {amountError}
            </div>
          ) : paymentPreview && (paymentPreview.summary || paymentPreview.lines.length > 0) ? (
            <div style={{ marginTop: 8, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {paymentPreview.summary ? (
                <div style={{ fontWeight: 600, color: '#16A34A' }}>{paymentPreview.summary}</div>
              ) : (
                paymentPreview.lines.map((line, idx) => (
                  <div key={idx} style={{ fontWeight: 600, color: line.startsWith('✓') ? '#16A34A' : '#92400E' }}>
                    {line}
                  </div>
                ))
              )}
            </div>
          ) : null}
        </div>
      )}

      {settlementReceipt && (
        <div className="no-print" style={{
          maxWidth: 800, margin: '0 auto 15px', background: '#F0FDF4', border: '1.5px solid #86EFAC',
          borderRadius: 12, padding: '14px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
        }}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: '#166534', marginBottom: 6 }}>
              {settlementReceipt.title}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              {settlementReceipt.lines.map((line, idx) => (
                <div key={idx} style={{ fontWeight: 600, color: line.startsWith('✓') ? '#166534' : '#92400E' }}>
                  {line}
                </div>
              ))}
            </div>
          </div>
          <button
            onClick={() => setSettlementReceipt(null)}
            style={{
              background: 'white', border: '1px solid #86EFAC', borderRadius: 6,
              color: '#166534', fontSize: 12, fontWeight: 600, padding: '4px 10px',
              cursor: 'pointer', marginLeft: 12, whiteSpace: 'nowrap',
            }}
          >
            Dismiss ✕
          </button>
        </div>
      )}



      <div ref={wrapRef} className="invoice-scale-wrap" style={{ overflowX: 'hidden', height: scale < 1 && boxNaturalH ? boxNaturalH * scale : 'auto' }}>
      <div ref={boxRef} className="invoice-box" style={scale < 1 ? { transform: `scale(${scale})`, transformOrigin: 'top left', width: 800, maxWidth: 'none' } : {}}>

        {/* Header */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', marginBottom: 10 }}>
          <img
            src={logoSrc}
            alt={biz.name || 'Supermom for Hire'}
            style={{ width: 140, height: 140, objectFit: 'contain', marginBottom: -8 }}
            onError={e => { e.currentTarget.style.display = 'none'; }}
          />
          <h1 className="inv-display" style={{ fontSize: 22, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', margin: '0 0 3px', color: '#1a1a1a' }}>
            {biz.name || 'Supermom for Hire'}
          </h1>
          {biz.hst_number && (
            <div style={{ fontSize: 11, color: '#999', letterSpacing: '0.5px' }}>
              HST # {biz.hst_number}
            </div>
          )}
        </div>

        {/* Info row */}
        <div className="info-grid">
          <div>
            <div style={LABEL}>Issued to</div>
            <div style={{ fontWeight: 600 }}>{issued.name}</div>
            {issued.street && <div style={{ color: '#555' }}>{issued.street}</div>}
            {clientCity && <div style={{ color: '#555' }}>{clientCity}</div>}
            {client.phone && <div style={{ color: '#888' }}>{formatPhone(client.phone)}</div>}
            {client.email && <div style={{ color: '#888' }}>{client.email}</div>}
          </div>

          <div>
            <div style={LABEL}>From</div>
            <div style={{ fontWeight: 600 }}>{biz.name || 'Supermom for Hire'}</div>
            {biz.address && <div style={{ color: '#555' }}>{biz.address}</div>}
            {bizCity && <div style={{ color: '#555' }}>{bizCity}</div>}
            {biz.phone && <div style={{ color: '#888' }}>{formatPhone(biz.phone)}</div>}
            {biz.email && <div style={{ color: '#888' }}>{biz.email}</div>}
          </div>

          <div className="info-col-right" style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 26, fontWeight: 700, color: '#FC4693', letterSpacing: '2px', textTransform: 'uppercase', lineHeight: 1, marginBottom: 8 }}>{docLabel}</div>
            <div className="invoice-meta" style={{ display: 'grid', gridTemplateColumns: 'auto auto', gap: '5px 14px', justifyContent: 'end' }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: '#6b7280', textAlign: 'right', alignSelf: 'center' }}>#</div>
              <div style={{ fontWeight: 600 }}>{invoice.invoice_number}</div>
              <div style={{ fontSize: 10, fontWeight: 700, color: '#6b7280', textAlign: 'right', alignSelf: 'center' }}>DATE</div>
              <div style={{ whiteSpace: 'nowrap' }}>{formatDate(invoice.invoice_date)}</div>
              <div style={{ fontSize: 10, fontWeight: 700, color: '#6b7280', textAlign: 'right', alignSelf: 'center' }}>DUE DATE</div>
              <div style={{ whiteSpace: 'nowrap' }}>{formatDate(invoice.due_date)}</div>
            </div>
          </div>
        </div>

        {/* Service location (only when switched on for this invoice) - mirrors api/_lib/invoicePdf.ts */}
        {serviceLocs.length > 0 && (
          <div style={{ marginBottom: 14 }}>
            <div style={LABEL}>Service location</div>
            {serviceLocs.map((line, i) => <div key={i} style={{ color: '#555' }}>{line}</div>)}
          </div>
        )}

        {/* Line items — scrollable on mobile */}
        <div className="table-wrap">
          <table>
            <thead>
              <tr style={{ background: '#EAE2D8', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: '#555' }}>
                <th style={{ textAlign: 'left', padding: '8px 14px', width: 130, whiteSpace: 'nowrap' }}>Date</th>
                <th style={{ textAlign: 'left', padding: '8px 14px' }}>Description</th>
                {anyHourly && <th style={{ textAlign: 'center', padding: '8px 14px', width: 85 }}>Rate / Hr</th>}
                {anyHourly && <th style={{ textAlign: 'center', padding: '8px 14px', width: 75 }}>Hours</th>}
                <th style={{ textAlign: 'right', padding: '8px 14px', width: 100 }}>Amount</th>
              </tr>
            </thead>
            <tbody style={{ fontSize: 13, lineHeight: 1.4 }}>
              {/* Period invoice: a single combined row, no per-job rows */}
              {period && (
                <tr style={{ borderBottom: '1px solid #f0f0f0' }}>
                  <td style={{ padding: '8px 14px', color: '#555', verticalAlign: 'top', whiteSpace: 'nowrap' }}>
                    {monthLabel(invoice.period_start) || '—'}
                  </td>
                  <td style={{ padding: '8px 14px', verticalAlign: 'top' }}>
                    <div>{period.description}</div>
                    {period.datesText && (
                      <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>Dates of service: {period.datesText}</div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', padding: '8px 14px', fontWeight: 600, verticalAlign: 'top' }}>
                    ${period.subtotal.toFixed(2)}
                  </td>
                </tr>
              )}
              {(period ? [] : allInvoiceJobs).map((j, idx) => {
                const f = allFinancials[idx];
                return (
                  <Fragment key={j.id}>
                    <tr style={{ borderBottom: '1px solid #f0f0f0' }}>
                      <td style={{ padding: '8px 14px', color: '#555', verticalAlign: 'top', whiteSpace: 'nowrap' }}>
                        {j.scheduled_date ? formatDate(j.scheduled_date) : '—'}
                        {formatJobTime(j) && (
                          <div style={{ fontSize: 11, color: '#999', marginTop: 1 }}>{formatJobTime(j)}</div>
                        )}
                      </td>
                      <td style={{ padding: '8px 14px', verticalAlign: 'top' }}>
                        <div>{j.service_name || 'Professional Services'}</div>
                        {!f.isHourly && <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>Flat rate</div>}
                        {(() => {
                          const badge = getJobPaymentBadge(invoice, j.id);
                          if (!badge) return null;
                          return (
                            <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.5px', marginTop: 3, color: badge.kind === 'paid' ? '#16A34A' : '#B45309' }}>
                              {badge.text}
                            </div>
                          );
                        })()}
                      </td>
                      {anyHourly && <td style={{ textAlign: 'center', padding: '8px 14px', color: '#555', verticalAlign: 'top' }}>{f.isHourly ? `$${f.rate.toFixed(2)}` : ''}</td>}
                      {anyHourly && <td style={{ textAlign: 'center', padding: '8px 14px', color: '#555', verticalAlign: 'top' }}>{f.isHourly ? f.hours.toFixed(1) : ''}</td>}
                      <td style={{ textAlign: 'right', padding: '8px 14px', fontWeight: 600, verticalAlign: 'top' }}>
                        ${f.subtotal.toFixed(2)}
                      </td>
                    </tr>
                    {f.activeCosts.map((item, i) => (
                      <tr key={i} style={{ borderBottom: '1px solid #f0f0f0', background: '#fafafa' }}>
                        <td style={{ padding: '6px 14px', verticalAlign: 'top' }}></td>
                        <td style={{ padding: '6px 14px', verticalAlign: 'top' }}>
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 9, fontWeight: 700, color: '#B01550', letterSpacing: '1px', textTransform: 'uppercase' }}>Additional Cost</span>
                            <span style={{ fontWeight: 500, color: '#333' }}>{item.description || 'Miscellaneous'}</span>
                          </div>
                        </td>
                        {anyHourly && <td style={{ textAlign: 'center', padding: '6px 14px', verticalAlign: 'top' }}></td>}
                        {anyHourly && <td style={{ textAlign: 'center', padding: '6px 14px', verticalAlign: 'top' }}></td>}
                        <td style={{ textAlign: 'right', padding: '6px 14px', fontWeight: 500, verticalAlign: 'top' }}>
                          ${Number(item.amount).toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Consolidated money block — directly under line items */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12, marginBottom: 16 }}>
          <div style={{ width: 340, maxWidth: '100%' }}>
            {/* 1. Subtotal */}
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 12px', fontSize: 13, color: '#555' }}>
              <div>Subtotal</div>
              <div>${shownSubtotal.toFixed(2)}</div>
            </div>

            {/* 2. HST (only when > 0) */}
            {shownTax > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 12px', fontSize: 13, color: '#555' }}>
                <div>HST ({(aggTaxRate * 100).toFixed(0)}%)</div>
                <div>${shownTax.toFixed(2)}</div>
              </div>
            )}

            {/* 3. Invoice total */}
            <div style={{ background: '#EAE2D8', padding: '8px 12px', marginTop: 4, marginBottom: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderRadius: 6 }}>
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: '#555' }}>Invoice Total</div>
              <div className="inv-display" style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                ${shownTotal.toFixed(2)}
              </div>
            </div>

            {/* 4. Payments received (one line each: date · method · amount, with service + date of job if multi-job) */}
            {invoice.payments?.length > 0 && (
              <div style={{ marginTop: 6, marginBottom: 4, padding: '0 12px' }}>
                <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.8px', textTransform: 'uppercase', color: '#999', marginBottom: 4 }}>
                  Payments Received
                </div>
                {invoice.payments.map(p => {
                  const relatedJob = jobByIdMap[p.job_id];
                  const isMulti = allInvoiceJobs.length > 1;
                  return (
                    <div key={p.id ?? `${p.payment_date}-${p.amount}`} style={{ marginBottom: 6 }}>
                      {isMulti && relatedJob && (
                        <div style={{ fontSize: 11, color: '#333', fontWeight: 500, marginBottom: 1 }}>
                          {relatedJob.service_name || 'Professional Services'}
                          {relatedJob.scheduled_date && (
                            <span style={{ color: '#999', fontWeight: 400 }}>
                              {' · '}
                              {formatDate(relatedJob.scheduled_date)}
                              {formatJobTime(relatedJob) ? ` · ${formatJobTime(relatedJob)}` : ''}
                            </span>
                          )}
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12 }}>
                        <div style={{ color: '#888' }}>
                          {formatDate(p.payment_date)}{p.payment_method ? ` · ${p.payment_method}` : ''}
                        </div>
                        <div style={{ color: '#16A34A', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                          ${Number(p.amount).toFixed(2)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* 5. Balance still owing (red) — or Paid in full ✓ (green) on a receipt */}
            {invoice.isPaidInFull ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 12px', marginTop: 2 }}>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: '#555' }}>Balance</div>
                <div style={{ fontSize: 13, fontWeight: 700, color: '#16A34A' }}>Paid in full ✓</div>
              </div>
            ) : invoice.payments?.length > 0 ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 12px', marginTop: 2 }}>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: '#555' }}>Balance still owing</div>
                <div style={{ fontSize: 15, fontWeight: 700, color: '#DC2626', fontVariantNumeric: 'tabular-nums' }}>
                  ${invoice.balanceOwing.toFixed(2)}
                </div>
              </div>
            ) : null}

            {/* 6. Account-credit note */}
            {invoice.creditRemaining > 0.009 && (
              <div style={{ padding: '6px 12px 0', fontSize: 10.5, color: '#888', textAlign: 'right' }}>
                ✦ ${invoice.creditRemaining.toFixed(2)} account credit remaining — applied automatically to your next visit.
              </div>
            )}

            {/* 7. If payment also covered jobs not on this invoice (alsoPaid) */}
            {invoice.alsoPaid?.length > 0 && (
              <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid #eee', paddingLeft: 12, paddingRight: 12 }}>
                <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 600, marginBottom: 4 }}>
                  This payment also covered:
                </div>
                {invoice.alsoPaid.map(({ job: paidJob, total, paid, owing, taxAmount, amountApplied }) => {
                  const dateText = paidJob.scheduled_date ? formatDate(paidJob.scheduled_date) : '—';
                  const timeText = formatJobTime(paidJob);
                  const line1Text = timeText ? `${dateText} · ${timeText}` : dateText;
                  const line2Text = `${paidJob.service_name || 'Professional Services'} · ${describeJobCalc(paidJob, biz)}`;
                  const isPartPaid = paid > 0.009 && owing > 0.009;
                  const line3Text = isPartPaid
                    ? `Job total $${total.toFixed(2)}${taxAmount > 0 ? ' incl. HST' : ''} · paid $${paid.toFixed(2)} · owing $${owing.toFixed(2)}`
                    : null;
                  const displayAmt = typeof amountApplied === 'number' ? amountApplied : total;
                  return (
                    <div key={paidJob.id} style={{ padding: '4px 0', borderBottom: '1px solid #f9f9f9' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12 }}>
                        <div style={{ color: '#555' }}>{line1Text}</div>
                        <div style={{ color: '#16A34A', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                          ${displayAmt.toFixed(2)}
                        </div>
                      </div>
                      <div style={{ fontSize: 11, color: '#666', marginTop: 1 }}>{line2Text}</div>
                      {line3Text && (
                        <div style={{ fontSize: 10.5, color: '#888', marginTop: 1 }}>{line3Text}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Other unpaid jobs for this client (Section B) */}
        {invoice.otherOutstanding?.length > 0 && (
          <div style={{ marginBottom: 14, borderTop: '2px solid #EAE2D8', paddingTop: 14 }}>
            <div style={{ marginBottom: 8 }}>
              <div style={{ ...LABEL, marginBottom: 3 }}>Other unpaid jobs</div>
              <div style={{ fontSize: 11, color: '#888' }}>These are not part of this invoice's total. Shown so you can see everything still owing.</div>
            </div>
            {invoice.otherOutstanding.map(({ job: otherJob, owing, total, paid, taxAmount }) => {
              const dateText = otherJob.scheduled_date ? formatDate(otherJob.scheduled_date) : '—';
              const timeText = formatJobTime(otherJob);
              const line1Text = timeText ? `${dateText} · ${timeText}` : dateText;
              const line2Text = `${otherJob.service_name || 'Professional Services'} · ${describeJobCalc(otherJob, biz)}`;
              const isPartPaid = paid > 0.009 && owing > 0.009;
              const line3Text = isPartPaid
                ? `Job total $${total.toFixed(2)}${taxAmount > 0 ? ' incl. HST' : ''} · paid $${paid.toFixed(2)} · owing $${owing.toFixed(2)}`
                : null;
              return (
                <div key={otherJob.id} style={{ padding: '6px 0', borderBottom: '1px solid #f5f5f5' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12 }}>
                    <div style={{ color: '#555' }}>{line1Text}</div>
                    <div style={{ color: '#DC2626', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>${owing.toFixed(2)}</div>
                  </div>
                  <div style={{ fontSize: 11, color: '#666', marginTop: 1 }}>{line2Text}</div>
                  {line3Text && (
                    <div style={{ fontSize: 10.5, color: '#888', marginTop: 1 }}>{line3Text}</div>
                  )}
                </div>
              );
            })}
            <div style={{ background: '#EAE2D8', padding: '10px 14px', marginTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderRadius: 6 }}>
              <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: '#555' }}>Total still owing, all jobs</div>
              <div className="inv-display" style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: '#DC2626' }}>${invoice.runningTotalOwing.toFixed(2)}</div>
            </div>
          </div>
        )}

        {/* Payment + Thank you — kept together, never split across pages */}
        <div className="invoice-footer">
          {!isReceipt && (
            <div style={{ borderTop: '1px solid #eee', paddingTop: 9, marginBottom: 10 }}>
              <div style={LABEL}>Payment</div>
              <div style={{ fontSize: 13, color: '#444', lineHeight: 1.4 }}>
                e-Transfer to {biz.email || 'sandra@supermomforhire.com'}
                <div style={{ color: '#444', fontSize: 13, marginTop: 2 }}>Reference: Invoice #{invoice.invoice_number}</div>
              </div>
            </div>
          )}

          <div style={{ textAlign: 'center', paddingTop: 2 }}>
            <div className="inv-display" style={{ fontSize: 15, fontWeight: 400, color: '#666', fontStyle: 'italic' }}>
              Thank you for letting Supermom save the day.
            </div>
          </div>
        </div>

      </div>
      </div>{/* end invoice-scale-wrap */}
    </div>
  );
}
