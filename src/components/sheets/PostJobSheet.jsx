import { scrollMainToTop } from '../../lib/scrollTop';
import { useEffect, useRef, useState, useMemo } from 'react';
import { useAppTheme } from '../../context/AppThemeContext';
import { SectionLabel } from '../ui/typography';
import { fetchJobById, recordPayment, fetchOutstandingJobsForClient } from '../../data/jobsRepo';
import { addJobsToInvoice } from '../../data/invoicesRepo';
import { billingClientId, isBilledElsewhere } from '../../lib/billTo';
import { computeJobTotal } from '../../lib/financialMath';
import { useBusiness } from '../../data/useData';
import { notifyDataChangedNow } from '../../data/events';
import { useToast } from '../../context/ToastContext';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackClose } from '../../hooks/useBackClose';
import { supabase } from '../../lib/supabase';
import GrabBar from '../ui/GrabBar';
import FinancialMathBreakdown from '../ui/FinancialMathBreakdown';
import { triggerHaptic } from '../../lib/haptics';
import { getWorkerLabel } from '../../lib/labels';
import { validatePaymentAmount } from '../../lib/jobDraftPolicy';
import { getClientCreditBalance, applyCreditToJobs, moveCreditBackFromJob } from '../../data/creditsRepo';
import { splitSurplusToJobs } from '../../lib/paymentPreview';
import { setPendingNote, fetchClientById } from '../../data/clientsRepo';
import { setJobNoteResolved } from '../../data/jobsRepo';
import { isNoteOpen } from '../../lib/noteState';
import { openInvoice } from '../../lib/openInvoice';
import { useNavigate } from 'react-router-dom';

export default function PostJobSheet({ jobId, onClose }) {
  const { T, mode } = useAppTheme();
  const { business } = useBusiness();
  const toast = useToast();
  const navigate = useNavigate();
  const sheetRef = useRef(null);
  useFocusTrap(sheetRef, true, onClose);
  useBackClose(true, onClose);
  const [job, setJob] = useState(null);
  // Who owes for this visit: the Bill-To company (name resolved by fetchJobById) or the service client.
  const billedElsewhere = isBilledElsewhere(job);
  const billName = (billedElsewhere ? job?.billing_client_name : null) || job?.client_name;
  const [loading, setLoading] = useState(true);
  const [fetchErr, setFetchErr] = useState(null);
  const [method, setMethod] = useState('Cash');
  const [amount, setAmount] = useState('');
  const [actualMinutes, setActualMinutes] = useState(60);
  const [jobNotes, setJobNotes] = useState('');
  const [carryNoteForward, setCarryNoteForward] = useState(false);
  // The wrap-up gate for the pre-job note (job_notes): null until she picks
  // one of the two options, 'done' | 'carry' after. Required when the gate is
  // showing — see showNoteGate below (design doc §3.4).
  const [noteChoice, setNoteChoice] = useState(null);
  const noteGateRef = useRef(null);
  const applyingSpilloverRef = useRef(false);
  // True when this job already had a note carried forward to the client's next
  // booking (client.pending_note_source_job_id === this job, not yet consumed)
  // *before* this sheet session — used to prompt keep/remove once this job is
  // fully paid, since "resolved and paid" often means the carried note is stale.
  const [hadCarriedNoteFromThisJob, setHadCarriedNoteFromThisJob] = useState(false);
  // payStatus: 'paid' | 'partial' | 'unpaid'. A company-billed visit is never paid per visit
  // (the company pays the monthly invoice), so it always completes unpaid.
  const [payStatusPick, setPayStatus] = useState('paid');
  const payStatus = billedElsewhere ? 'unpaid' : payStatusPick;
  const [busy, setBusy] = useState(false);
  // phase: 'form' | 'checking' | 'bundle' | 'nudge'
  const [phase, setPhase] = useState('form');
  const [savedPs, setSavedPs] = useState(null);
  // Job is saved once the success/nudge screen shows: put the screen underneath at the top.
  useEffect(() => { if (phase === 'nudge') scrollMainToTop(); }, [phase]);
  const [invoiceId, setInvoiceId] = useState(null);
  const [clientOutstanding, setClientOutstanding] = useState([]);
  const [bundleSelected, setBundleSelected] = useState(new Set());
  const [bundleBusy, setBundleBusy] = useState(false);
  const [jobPayments, setJobPayments] = useState([]);
  const [costs, setCosts] = useState([{ amount: '', description: '' }]);
  const [workerPaid, setWorkerPaid] = useState(false);
  const [taxEnabled, setTaxEnabled] = useState(false);
  const [availableCredit, setAvailableCredit] = useState(0);
  const [surplusNotice, setSurplusNotice] = useState(null);
  const [appliedReceipt, setAppliedReceipt] = useState(null);
  const [surplusSpilloverBusy, setSurplusSpilloverBusy] = useState(false);
  const [undoCreditBusy, setUndoCreditBusy] = useState(false);
  const [recordedPaidAmt, setRecordedPaidAmt] = useState(0);
  const [savedSurplus, setSavedSurplus] = useState(0);
  const [surplusAmount, setSurplusAmount] = useState(0);

  // Derived state defined early to satisfy linter and simplify logic
  // Use flat_rate (pre-tax base set at booking) or subtotal DB column (pre-tax base written by recordPayment).
  // Never use total_amount — it becomes tax-inclusive after recordPayment runs, causing double-HST.
  const totalAmt = parseFloat(job?.flat_rate ?? job?.subtotal ?? 0);
  const isHourly = job?.pricing_type === 'Hourly';
  const hourlyRate = useMemo(() => {
    if (!job) return 0;
    return (Number(job.flat_rate) || (job.estimated_hours > 0 ? totalAmt / job.estimated_hours : totalAmt));
  }, [job, totalAmt]);
  
  const liveSubtotal = useMemo(() => {
    const base = isHourly ? hourlyRate * (actualMinutes / 60) : totalAmt;
    const addl = costs.reduce((s, c) => s + (parseFloat(c.amount) || 0), 0);
    return Math.round((base + addl) * 100) / 100;
  }, [isHourly, hourlyRate, actualMinutes, totalAmt, costs]);

  const liveHst = useMemo(() => {
    if (!job) return 0;
    if (taxEnabled) {
      return Math.round(liveSubtotal * Number(business?.hst_rate ?? 0.13) * 100) / 100;
    }
    return 0;
  }, [job, taxEnabled, liveSubtotal, business]);

  const liveTotal = useMemo(() => {
    return Math.round((liveSubtotal + liveHst) * 100) / 100;
  }, [liveSubtotal, liveHst]);

  const liveBreakdownForm = useMemo(() => {
    if (!job) return null;
    return {
      pricing_type: job.pricing_type,
      estimated_hours: actualMinutes / 60,
      hourly_rate: isHourly ? hourlyRate : undefined,
      total_amount: isHourly ? undefined : totalAmt,
      tax_enabled: taxEnabled,
      additional_costs_json: costs
        .filter(c => parseFloat(c.amount) > 0)
        .map(c => ({ amount: parseFloat(c.amount), description: c.description })),
    };
  }, [job, actualMinutes, isHourly, hourlyRate, totalAmt, taxEnabled, costs]);

  const realPaid = useMemo(
    () => jobPayments.reduce((s, p) => s + Number(p.amount), 0),
    [jobPayments]
  );

  // Client account credit auto-applies toward this job's balance, silently —
  // a preview only (recordPayment independently applies it server-side, the
  // source of truth). Skipped if this job already has its own Credit-method
  // payment on file (already applied, don't double-count the balance).
  const creditToApply = useMemo(() => {
    if (jobPayments.some(p => p.payment_method === 'Credit')) return 0;
    const remaining = Math.max(0, Math.round((liveTotal - realPaid) * 100) / 100);
    return Math.min(Math.max(0, availableCredit), remaining);
  }, [availableCredit, jobPayments, liveTotal, realPaid]);

  const alreadyPaid = realPaid + creditToApply;
  const isPaidRecord = job?.payment_status === 'Paid';
  const surplus = Math.max(0, Math.round(((isPaidRecord ? 0 : parseFloat(amount) || 0) + alreadyPaid - liveTotal) * 100) / 100);

  const displayPayments = useMemo(() => {
    if (creditToApply <= 0.009) return jobPayments;
    return [...jobPayments, { amount: creditToApply, payment_method: 'Credit', payment_date: new Date().toISOString().slice(0, 10) }];
  }, [jobPayments, creditToApply]);

  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    Promise.resolve().then(() => setFetchErr(null));
    fetchJobById(jobId)
      .then(j => { 
        if (alive) { 
          setJob(j);
          setJobNotes(j?.completion_notes || '');
          setNoteChoice(null);
          setHadCarriedNoteFromThisJob(!!j?.client_pending_note && j?.client_pending_note_source_job_id === jobId);
          setWorkerPaid(!!j?.worker_paid);
          setTaxEnabled(j?.tax_enabled ?? (business?.tax_enabled ?? false));
          supabase
            .from('payments')
            .select('amount, payment_date, payment_method')
            .eq('job_id', jobId)
            .eq('is_void', false)
            .order('payment_date', { ascending: true })
            .then(({ data: pays }) => {
              setJobPayments(pays ?? []);
              if (j?.payment_status === 'Partial') {
                setPayStatus('paid');
              }
            });
          if (billingClientId(j) && business?.id) {
            getClientCreditBalance(business.id, billingClientId(j))
              .then(bal => { if (alive) setAvailableCredit(bal); })
              .catch(() => { if (alive) setAvailableCredit(0); });
          }
          // Round to nearest 30-min increment
          const initHours = j?.actual_duration || j?.estimated_hours || 1;
          const rawMin = Math.round(initHours * 60);
          const snapped = Math.max(30, Math.round(rawMin / 30) * 30);
          setActualMinutes(snapped);
          setCosts([{ amount: '', description: '' }]);
          if (j?.additional_costs_json?.length > 0) {
            setCosts(j.additional_costs_json.map(c => ({ amount: String(c.amount), description: c.description || '' })));
          } else if (j?.additional_cost > 0) {
            setCosts([{ amount: String(j.additional_cost), description: j.additional_cost_notes || '' }]);
          }

          supabase
            .from('invoice_jobs')
            .select('invoice_id')
            .eq('job_id', jobId)
            .maybeSingle()
            .then(({ data }) => {
              if (data && alive) setInvoiceId(data.invoice_id);
            });
        } 
      })
      .catch(e => { if (alive) setFetchErr(e.message || String(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [jobId, business?.tax_enabled, business?.id]);

  // Keep the payment amount field in sync with the live total (HST-inclusive).
  // Whenever liveTotal, alreadyPaid, or payStatus changes, re-derive the default.
  // 'partial' is skipped so the user can type a custom partial amount freely.
  useEffect(() => {
    if (!job || payStatus === 'partial') return;
    const balance = Math.max(0, Math.round((liveTotal - alreadyPaid) * 100) / 100);
    setAmount(String(balance));
  }, [liveTotal, alreadyPaid, payStatus, job]);

  // Runs after payment is recorded (and, if applicable, after the carried-note
  // keep/remove decision is resolved) — checks for other open invoices for the
  // same client before landing on the success/nudge screen.
  async function advanceToOutstandingCheck(explicitPs, explicitSurplus) {
    const ps = explicitPs ?? savedPs;
    const currentSurplus = explicitSurplus ?? savedSurplus ?? surplus;
    setPhase('checking');
    triggerHaptic('success');
    try {
      // Billed to a company: this visit waits for that company's period invoice, so there
      // is nothing to bundle or settle on the service client's account.
      if (isBilledElsewhere(job)) {
        setPhase('nudge');
        return;
      }
      const outstanding = await fetchOutstandingJobsForClient(billingClientId(job), jobId);
      if (ps !== 'Paid' && ps !== 'Partial') {
        if (outstanding.length > 0) {
          setClientOutstanding(outstanding);
          setBundleSelected(new Set(outstanding.map(j => j.id)));
          setPhase('bundle');
        } else {
          setPhase('nudge');
        }
      } else {
        const clientCredit = await getClientCreditBalance(business.id, billingClientId(job));
        const spill = Math.min(currentSurplus, Math.max(0, clientCredit));
        if (spill > 0.009) {
          let jobsWithOwing = outstanding;
          if (outstanding.length > 0) {
            const { data: pays } = await supabase
              .from('payments')
              .select('job_id, amount')
              .in('job_id', outstanding.map(j => j.id))
              .eq('business_id', business.id)
              .eq('is_void', false);
            const paidByJob = {};
            (pays || []).forEach(p => { paidByJob[p.job_id] = (paidByJob[p.job_id] || 0) + Number(p.amount); });
            jobsWithOwing = outstanding.map(j => {
              const tot = computeJobTotal(j);
              const paid = paidByJob[j.id] || 0;
              const owing = Math.max(0, Math.round((tot - paid) * 100) / 100);
              return {
                ...j,
                owing,
                service_name: j.services?.name || 'Service',
              };
            }).filter(j => j.owing > 0.009);
          }

          setSurplusAmount(spill);
          if (jobsWithOwing.length > 0) {
            setClientOutstanding(jobsWithOwing);
            setPhase('surplus-spillover');
          } else {
            setPhase('nudge');
            setSurplusNotice(spill);
          }
        } else {
          setPhase('nudge');
        }
      }
    } catch {
      setPhase('nudge');
    }
  }

  async function handleKeepCarriedNote() {
    setBusy(true);
    await advanceToOutstandingCheck();
    setBusy(false);
  }

  async function handleRemoveCarriedNote() {
    setBusy(true);
    try {
      // Re-check right before clearing — if the client picked up a newer carried
      // note from a different job in the meantime, that one wins; never clobber it.
      const current = await fetchClientById(job.client_id);
      if (current?.pending_note_source_job_id === jobId) {
        await setPendingNote(job.client_id, null, null);
      }
    } catch (e) {
      toast.error(e.message || 'Failed to remove the carried note.');
    }
    await advanceToOutstandingCheck();
    setBusy(false);
  }

  async function handleLogPayment() {
    if (!job) return;
    const balance = Math.max(0, Math.round((liveTotal - alreadyPaid) * 100) / 100);
    if (!isPaidRecord && payStatus !== 'unpaid' && balance > 0.009) {
      const check = validatePaymentAmount(amount, balance);
      if (!check.ok) { toast.error(check.error); return; }
    }
    if (showNoteGate && !noteChoice) {
      toast.error('Was the visit note done? Pick one above.');
      noteGateRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const totalDuration = actualMinutes / 60;

    setBusy(true);
    triggerHaptic('light');
    try {
      // Required, one tap, at the natural wrap-up moment — see design doc §3.4.
      // Non-fatal on failure, like the setPendingNote calls below: a note-state
      // write failing must never block the actual payment from recording.
      if (noteChoice === 'done') {
        try {
          await setJobNoteResolved(jobId, new Date().toISOString());
        } catch (e) {
          console.warn('setJobNoteResolved failed (non-fatal — payment still proceeds):', e);
        }
      }

      const paidAmt = isPaidRecord ? 0 : (payStatus === 'paid' || payStatus === 'partial') ? (parseFloat(amount) || 0) : 0;
      setRecordedPaidAmt(paidAmt);
      let ps = payStatus === 'paid' ? 'Paid' : payStatus === 'partial' ? 'Partial' : '';
      if (ps === 'Paid' && alreadyPaid + paidAmt < liveTotal - 0.01) ps = 'Partial';
      if (ps === 'Partial' && alreadyPaid + paidAmt >= liveTotal - 0.01) ps = 'Paid';

      const curSurplus = Math.max(0, Math.round((paidAmt + alreadyPaid - liveTotal) * 100) / 100);
      setSavedSurplus(curSurplus);

      const validCosts = costs
        .filter(c => parseFloat(c.amount) > 0)
        .map(c => ({ amount: parseFloat(c.amount), description: c.description }));

      await recordPayment(jobId, paidAmt, method, ps, totalDuration, null, validCosts, jobNotes, job?.worker_name ? workerPaid : null, taxEnabled);

      // "Still to do" on the pre-job note — carries it the same way a
      // completion note already can (existing v0.13.62 path, no new
      // mechanism). Runs before the completion-note carry below so, if both
      // fire in the same wrap-up, the existing same-source append rule
      // (clientsRepo.js setPendingNote) merges them into one note instead of
      // one clobbering the other (design doc §3.4, punch-list step 7c).
      if (noteChoice === 'carry' && job?.job_notes?.trim() && job?.client_id) {
        try {
          await setPendingNote(job.client_id, job.job_notes.trim(), jobId);
        } catch (e) {
          console.warn('setPendingNote (pre-job note carry) failed (non-fatal — payment already recorded):', e);
        }
      }

      if (carryNoteForward && jobNotes.trim() && job?.client_id) {
        try {
          await setPendingNote(job.client_id, jobNotes.trim(), jobId);
        } catch (e) {
          console.warn('setPendingNote failed (non-fatal — payment already recorded):', e);
        }
      }

      const { data } = await supabase
        .from('invoice_jobs')
        .select('invoice_id')
        .eq('job_id', jobId)
        .maybeSingle();
      if (data) setInvoiceId(data.invoice_id);

      notifyDataChangedNow();
      setSavedPs(ps);

      // Paid off, and a note from this exact job is still riding along uncomsumed
      // on the client's next booking, and this submission didn't just reaffirm it —
      // ask instead of letting a possibly-stale note carry silently.
      if (ps === 'Paid' && hadCarriedNoteFromThisJob && !carryNoteForward) {
        setPhase('carried-note-check');
        setBusy(false);
        return;
      }

      await advanceToOutstandingCheck(ps, curSurplus);
      setBusy(false);
    } catch (e) {
      const msg = e.message || String(e);
      toast.error(msg);
      setBusy(false);
      triggerHaptic('error');
    }
  }

  function fmtMins(min) {
    if (!min) return '0 hrs';
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (h === 0) return `${m} min`;
    if (m === 0) return h === 1 ? '1 hr' : `${h} hrs`;
    if (m === 30) return h === 1 ? '1½ hrs' : `${h}½ hrs`;
    return `${h}h ${m}m`;
  }

  // Exactly: job.job_status === 'Scheduled' && job.job_notes?.trim() &&
  // !job.notes_resolved_at (design doc §3.4). isNoteOpen() now also covers
  // recent Completed jobs (job-card pill), so the Scheduled check stays
  // explicit here. Never shows on a partial→final re-entry or isPaidRecord since
  // the job is already Completed by then, nor once the note's been marked
  // Done from the sheet or a Home hero card.
  const showNoteGate = job?.job_status === 'Scheduled' && isNoteOpen(job);
  const isNudge = phase === 'nudge';
  const isBundle = phase === 'bundle';
  const isChecking = phase === 'checking';
  const isCarriedNoteCheck = phase === 'carried-note-check';
  const isSurplusSpillover = phase === 'surplus-spillover';

  return (
    <div ref={sheetRef} role="dialog" aria-modal="true" aria-label="Complete job" style={{
      position: 'fixed', inset: 0, zIndex: 60,
      display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
      background: 'rgba(4,1,12,0.65)',
      animation: 'pjFade 180ms ease-out',
    }}>
      <style>{`
        @keyframes pjFade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes pjSlide { from { transform: translateY(100%); } to { transform: translateY(0); } }
      `}</style>
      <div style={{
        background: T.bg, width: '100%', maxWidth: 500, margin: '0 auto',
        maxHeight: 'calc(var(--app-height, 100dvh) * 0.96)', borderTopLeftRadius: 28, borderTopRightRadius: 28,
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
        animation: 'pjSlide 300ms cubic-bezier(0.16, 1, 0.3, 1)',
        boxShadow: '0 -8px 40px rgba(0,0,0,0.4)',
      }}>
        <GrabBar onDismiss={onClose} />

        {/* Header with Live Total */}
        <div style={{ padding: '16px 20px', borderBottom: `1px solid ${T.cardBorder}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: T.bg }}>
          <div>
            <SectionLabel serif={false} style={{ marginBottom: 4 }}>Job wrap-up</SectionLabel>
            <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, color: T.ink }}>
              {loading ? 'Loading...' : job?.client_name || 'Done!'}
            </div>
            {!loading && job?.worker_name && (
              <div style={{ fontSize: 11, color: T.inkMuted, marginTop: 3 }}>
                {getWorkerLabel(business, job.assignee_type)}: {job.worker_name}{job.worker_pay != null ? <span style={{ opacity: 0.7 }}> · ${Number(job.worker_pay).toFixed(0)} pay</span> : ''}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ textAlign: 'right' }}>
              {alreadyPaid > 0 ? (
                <>
                  <div style={{ fontSize: 22, fontWeight: 900, color: T.pink, fontFamily: T.font }}>
                    ${(liveTotal - alreadyPaid).toFixed(2)}
                  </div>
                  <div style={{ fontSize: 9, fontWeight: 700, color: T.inkMuted, textTransform: 'uppercase', letterSpacing: 0.5 }}>Balance due</div>
                  <div style={{ fontSize: 9, color: T.inkMuted, marginTop: 1 }}>
                    ${liveTotal.toFixed(2)} total · ${alreadyPaid.toFixed(2)} paid
                  </div>
                </>
              ) : liveHst > 0 ? (
                <>
                  <div style={{ fontSize: 22, fontWeight: 900, color: T.pink, fontFamily: T.font }}>
                    ${liveTotal.toFixed(2)}
                  </div>
                  <div style={{ fontSize: 9, fontWeight: 700, color: T.inkMuted, textTransform: 'uppercase', letterSpacing: 0.5 }}>Total to collect</div>
                  <div style={{ fontSize: 9, color: T.inkMuted, marginTop: 1 }}>
                    ${liveSubtotal.toFixed(2)} + ${liveHst.toFixed(2)} HST
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontSize: 22, fontWeight: 900, color: T.pink, fontFamily: T.font }}>
                    ${liveTotal.toFixed(2)}
                  </div>
                  <div style={{ fontSize: 9, fontWeight: 700, color: T.inkMuted, textTransform: 'uppercase', letterSpacing: 0.5 }}>Live total</div>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              style={{
                width: 44, height: 44, borderRadius: '50%',
                background: 'transparent', border: 'none', color: T.ink, cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                marginRight: -10, marginTop: -4,
              }}
            >
              <div style={{
                width: 32, height: 32, borderRadius: '50%',
                background: 'rgba(0,0,0,0.07)', border: '1.5px solid rgba(0,0,0,0.08)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
              </div>
            </button>
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', color: T.inkMuted }}>Initializing...</div>
        ) : fetchErr ? (
          <div style={{ padding: 40, textAlign: 'center', color: T.errorFg }}>{fetchErr}</div>
        ) : isCarriedNoteCheck ? (
          /* ── Carried-note keep/remove check ── */
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '24px 20px', gap: 16 }}>
            <div>
              <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, color: T.ink, marginBottom: 8 }}>
                This job had a note flagged for next time
              </div>
              <div style={{ fontSize: 13, color: T.inkMuted, lineHeight: 1.45 }}>
                It's paid off now — still want this note carried onto {job?.client_name || "the client"}'s next booking, or is it resolved?
              </div>
            </div>
            <div style={{ background: T.pinkTint, border: `1.5px solid ${T.pink}`, borderRadius: 12, padding: '11px 13px' }}>
              <div style={{ fontFamily: T.font, fontSize: 13, fontWeight: 500, color: T.ink, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                {/* This phase shows the note actually riding forward on the
                    client (client_pending_note) — not the completion-note
                    textarea state or job.completion_notes, which is what this
                    used to (and could) show before pre-job notes could also be
                    carried (design doc §9 correction 2). */}
                {job?.client_pending_note}
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
              <button
                type="button"
                disabled={busy}
                onClick={handleKeepCarriedNote}
                style={{ width: '100%', padding: '14px', borderRadius: 12, background: 'transparent', border: `1.5px solid ${T.cardBorder}`, color: T.ink, fontFamily: T.font, fontSize: 14, fontWeight: 600, cursor: 'pointer', minHeight: 44 }}
              >
                Keep it on their next job
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleRemoveCarriedNote}
                style={{ width: '100%', padding: '14px', borderRadius: 12, background: T.pink, color: 'white', border: 'none', fontFamily: T.font, fontSize: 14, fontWeight: 700, cursor: 'pointer', minHeight: 44, boxShadow: '0 4px 12px rgba(233,30,106,0.3)' }}
              >
                {busy ? 'Removing…' : "Resolved — remove it"}
              </button>
            </div>
          </div>

        ) : isChecking ? (
          /* ── Checking outstanding jobs ── */
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '32px 24px', gap: 16, textAlign: 'center' }}>
            <div style={{ fontSize: 32 }}>✓</div>
            <div style={{ fontSize: 14, color: T.inkMuted }}>Checking outstanding invoices…</div>
          </div>

        ) : isSurplusSpillover ? (
          /* ── Surplus spillover panel ── */
          (() => {
            const clientName = billName || 'This client';
            const totalPaidOnJob = recordedPaidAmt + alreadyPaid;
            const { allocations, leftoverCredit, lines, appliedTotal } = splitSurplusToJobs(clientOutstanding, surplusAmount);

            return (
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '24px 20px', gap: 16 }}>
                <div>
                  <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, color: T.ink, marginBottom: 6 }}>
                    {clientName}'s account now has ${surplusAmount.toFixed(2)} in credit
                  </div>
                  <div style={{ fontSize: 13, color: T.inkMuted, lineHeight: 1.45 }}>
                    ${totalPaidOnJob.toFixed(2)} covers this job (${liveTotal.toFixed(2)}) — the extra ${surplusAmount.toFixed(2)} is already saved as credit. Send it to other open jobs now, or leave it for next time.
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: T.inkMuted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 }}>
                    Send it toward:
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 220, overflowY: 'auto' }}>
                    {lines.map((line, idx) => (
                      <div
                        key={idx}
                        style={{
                          background: T.card,
                          border: `1.5px solid ${T.cardBorder}`,
                          borderRadius: 12,
                          padding: '12px 14px',
                          fontSize: 13,
                          fontWeight: 600,
                          color: T.ink,
                          fontFamily: T.font,
                        }}
                      >
                        {line}
                      </div>
                    ))}
                  </div>
                  {leftoverCredit > 0 && (
                    <div style={{ fontSize: 12.5, color: T.inkMuted, marginTop: 10 }}>
                      ${leftoverCredit.toFixed(2)} stays as credit for {clientName}'s next job.
                    </div>
                  )}
                </div>

                <div style={{ paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 10, marginTop: 'auto' }}>
                  <button
                    type="button"
                    disabled={surplusSpilloverBusy || allocations.length === 0}
                    onClick={async () => {
                      if (applyingSpilloverRef.current) return;
                      applyingSpilloverRef.current = true;
                      setSurplusSpilloverBusy(true);
                      try {
                        const res = await applyCreditToJobs(business.id, billingClientId(job), allocations);
                        if (res.totalApplied > 0.009) {
                          setAppliedReceipt({
                            amount: res.totalApplied,
                            allocations: res.applied.map(a => ({ jobId: a.jobId, amount: a.amount })),
                          });
                        }
                        notifyDataChangedNow();
                        setPhase('nudge');
                      } catch (err) {
                        toast.error(err.message || 'Failed to apply credit to other jobs.');
                      } finally {
                        applyingSpilloverRef.current = false;
                        setSurplusSpilloverBusy(false);
                      }
                    }}
                    style={{
                      width: '100%', padding: '14px', borderRadius: 12,
                      background: T.pink, color: 'white', border: 'none',
                      fontFamily: T.font, fontSize: 14, fontWeight: 700,
                      cursor: surplusSpilloverBusy ? 'default' : 'pointer',
                      boxShadow: '0 4px 12px rgba(233,30,106,0.3)',
                      minHeight: 44,
                    }}
                  >
                    {surplusSpilloverBusy ? 'Sending…' : `Send $${appliedTotal.toFixed(2)} to these jobs`}
                  </button>
                  <button
                    type="button"
                    disabled={surplusSpilloverBusy}
                    onClick={() => {
                      toast.success(`Left $${surplusAmount.toFixed(2)} as credit for ${clientName}'s next job.`);
                      setPhase('nudge');
                    }}
                    style={{
                      width: '100%', padding: '13px', borderRadius: 12,
                      background: 'transparent', border: `1.5px solid ${T.cardBorder}`,
                      color: T.inkMuted, fontFamily: T.font, fontSize: 14, fontWeight: 600,
                      cursor: 'pointer', minHeight: 44,
                    }}
                  >
                    Leave ${surplusAmount.toFixed(2)} as credit
                  </button>
                </div>
              </div>
            );
          })()

        ) : isBundle ? (
          /* ── Bundle outstanding jobs pre-flight ── */
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '24px 20px', gap: 0 }}>
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, color: T.ink, marginBottom: 6 }}>
                {billName || 'This client'} has other open invoices
              </div>
              <div style={{ fontSize: 13, color: T.inkMuted, lineHeight: 1.45 }}>
                Add these to the same invoice, so {billName || 'the client'} gets one bill?
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {clientOutstanding.map(j => {
                const svcName = j.services?.name || 'Service';
                const dateStr = j.scheduled_date
                  ? new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric', timeZone: 'America/Toronto' }).format(new Date(j.scheduled_date + 'T12:00:00'))
                  : '';
                const total = computeJobTotal(j);
                const isSelected = bundleSelected.has(j.id);
                return (
                  <label
                    key={j.id}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer',
                      background: isSelected ? T.pinkTint : T.card,
                      border: `1.5px solid ${isSelected ? T.pink : T.cardBorder}`,
                      borderRadius: 12, padding: '12px 14px', transition: 'all 0.15s',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => {
                        setBundleSelected(prev => {
                          const next = new Set(prev);
                          next.has(j.id) ? next.delete(j.id) : next.add(j.id);
                          return next;
                        });
                      }}
                      style={{ width: 18, height: 18, accentColor: T.pink, flexShrink: 0 }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>{svcName}</div>
                      <div style={{ fontSize: 11, color: T.inkMuted, marginTop: 2 }}>
                        {dateStr}
                        {j.payment_status === 'Partial' && (
                          <span style={{ marginLeft: 6, background: T.amberBg, color: T.amberFg, borderRadius: 4, padding: '1px 5px', fontSize: 10, fontWeight: 700 }}>Partial</span>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: T.ink, fontVariantNumeric: 'tabular-nums' }}>
                      ${total.toFixed(2)}
                    </div>
                  </label>
                );
              })}
            </div>

            <div style={{ paddingTop: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {(() => {
                const addableBundleCount = clientOutstanding.filter(j => bundleSelected.has(j.id)).length;
                return (
                  <button
                    type="button"
                    disabled={bundleBusy || addableBundleCount === 0}
                    onClick={async () => {
                      const ids = clientOutstanding.filter(j => bundleSelected.has(j.id)).map(j => j.id);
                      if (ids.length === 0) { setPhase('nudge'); return; }
                      setBundleBusy(true);
                      try {
                        await addJobsToInvoice(invoiceId, ids);
                        toast.success(`Done: these jobs are on ${billName || 'the client'}'s invoice now. You don't need to add them again.`);
                        notifyDataChangedNow();
                      } catch (err) {
                        toast.error(err.message || 'Failed to add jobs to invoice.');
                      }
                      setBundleBusy(false);
                      setPhase('nudge');
                    }}
                    style={{
                      width: '100%', padding: '14px', borderRadius: 12,
                      background: addableBundleCount === 0 ? T.cardBorder : T.pink,
                      color: addableBundleCount === 0 ? T.inkMuted : 'white',
                      border: 'none', fontFamily: T.font, fontSize: 14, fontWeight: 700,
                      cursor: bundleBusy || addableBundleCount === 0 ? 'default' : 'pointer',
                      boxShadow: addableBundleCount > 0 ? '0 4px 12px rgba(233,30,106,0.3)' : 'none',
                      minHeight: 44,
                    }}
                  >
                    {bundleBusy ? 'Saving…' : addableBundleCount > 0 ? `Add ${addableBundleCount} job${addableBundleCount !== 1 ? 's' : ''} to invoice` : 'Add jobs to invoice'}
                  </button>
                );
              })()}
              <button
                type="button"
                onClick={() => setPhase('nudge')}
                disabled={bundleBusy}
                style={{
                  width: '100%', padding: '13px', borderRadius: 12,
                  background: 'transparent', border: `1.5px solid ${T.cardBorder}`,
                  color: T.inkMuted, fontFamily: T.font, fontSize: 14, fontWeight: 600,
                  cursor: 'pointer', minHeight: 44,
                }}
              >
                No, keep separate
              </button>
            </div>
          </div>

        ) : isNudge ? (
          /* ── Success + send nudge ── */
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '32px 24px', gap: 20, textAlign: 'center' }}>
            <div style={{ fontSize: 48 }}>✓</div>
            <div>
              <div style={{ fontFamily: T.serif, fontSize: 22, fontWeight: 500, color: T.ink, marginBottom: 6 }}>
                {billedElsewhere ? 'Visit saved!' : savedPs === 'Paid' ? 'Receipt ready!' : savedPs === 'Partial' ? 'Payment saved!' : 'Invoice ready!'}
              </div>
              {billedElsewhere && (
                <div style={{ fontSize: 14, color: T.inkMuted, lineHeight: 1.4 }}>
                  This visit is billed to {billName || 'the company'}. It goes on their invoice when you create it from their profile.
                </div>
              )}
              {invoiceId && !billedElsewhere && (
                <div style={{ fontSize: 14, color: T.inkMuted, lineHeight: 1.4 }}>
                  {savedPs === 'Paid'
                    ? `Want to send the receipt to ${job?.client_name || 'the client'}?`
                    : `Want to send ${savedPs === 'Partial' ? 'the updated invoice' : 'the invoice'} to ${job?.client_name || 'the client'}?`}
                </div>
              )}
            </div>

            {/* Receipt banner or Surplus notice */}
            {appliedReceipt && (
              <div style={{
                background: T.card,
                border: `1.5px solid ${T.cardBorder}`,
                borderRadius: 12,
                padding: '10px 14px',
                fontSize: 13,
                color: T.ink,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                flexWrap: 'wrap',
                width: '100%',
                maxWidth: 400,
              }}>
                <span>✓ ${appliedReceipt.amount.toFixed(2)} went to other jobs.</span>
                <button
                  type="button"
                  disabled={undoCreditBusy}
                  onClick={async () => {
                    setUndoCreditBusy(true);
                    try {
                      for (const a of (appliedReceipt.allocations || [])) {
                        await moveCreditBackFromJob(business.id, job.client_id, a.jobId);
                      }
                      const movedAmt = appliedReceipt.amount;
                      setAppliedReceipt(null);
                      setSurplusNotice(movedAmt);
                      notifyDataChangedNow();
                      toast.success(`Moved back: $${movedAmt.toFixed(2)} is now credit for ${billName || 'the client'}'s next job.`);
                    } catch (err) {
                      toast.error(err.message || 'Failed to move credit back.');
                    } finally {
                      setUndoCreditBusy(false);
                    }
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    color: T.pink,
                    fontFamily: T.font,
                    fontSize: 13,
                    fontWeight: 600,
                    textDecoration: 'underline',
                    cursor: undoCreditBusy ? 'default' : 'pointer',
                  }}
                >
                  {undoCreditBusy ? 'Moving…' : 'Change to credit instead'}
                </button>
              </div>
            )}
            {surplusNotice && !appliedReceipt && (
              <div style={{
                background: T.card,
                border: `1.5px solid ${T.cardBorder}`,
                borderRadius: 12,
                padding: '10px 14px',
                fontSize: 13,
                color: T.ink,
                textAlign: 'center',
                width: '100%',
                maxWidth: 400,
              }}>
                ${surplusNotice.toFixed(2)} extra saved as credit for {billName || 'the client'}'s next job.
              </div>
            )}

            {invoiceId && !billedElsewhere ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>
                <button
                  type="button"
                  onClick={() => openInvoice({ invoiceId, navigate, onClose, closeAfterOpen: true })}
                  style={{ width: '100%', padding: '14px', borderRadius: 12, background: T.pink, color: 'white', border: 'none', fontFamily: T.font, fontSize: 14, fontWeight: 700, cursor: 'pointer', boxShadow: '0 4px 12px rgba(233,30,106,0.3)' }}
                >
                  {savedPs === 'Paid' ? 'Review & Send Receipt' : 'Review & Send Invoice'}
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  style={{ width: '100%', padding: '13px', borderRadius: 12, background: 'transparent', border: `1.5px solid ${T.cardBorder}`, color: T.inkMuted, fontFamily: T.font, fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
                >
                  Not now
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={onClose}
                style={{ width: '100%', padding: '14px', borderRadius: 12, background: T.pink, color: 'white', border: 'none', fontFamily: T.font, fontSize: 14, fontWeight: 700, cursor: 'pointer' }}
              >
                Done
              </button>
            )}
          </div>
        ) : (
          <>
          <div className="sm-scroll-sheet" style={{ flex: '0 1 auto', minHeight: 0, overflowY: 'auto', padding: '20px' }}>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>

          {/* Section 0: pre-job note wrap-up gate — required, not a hard block
              (the Complete/Log-payment button stays enabled; submitting with
              neither option picked fires the inline error below). Design doc
              §3.4. */}
          {showNoteGate && (
            <div ref={noteGateRef}>
              <div style={{ fontFamily: T.serif, fontSize: 17, fontWeight: 500, color: T.ink, marginBottom: 4 }}>
                Before you wrap up
              </div>
              <div style={{ fontSize: 12.5, color: T.inkMuted, marginBottom: 10 }}>
                The note for this visit — is it done, or does it still need doing?
              </div>
              <div style={{ background: T.pinkTint, border: `1.5px solid ${T.pink}`, borderRadius: 12, padding: '11px 13px', marginBottom: 10 }}>
                <div style={{ fontFamily: T.font, fontSize: 13, fontWeight: 500, color: T.ink, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                  {job.job_notes}
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <button
                  type="button"
                  onClick={() => setNoteChoice('done')}
                  style={{
                    width: '100%', padding: '13px', borderRadius: 12, minHeight: 44,
                    background: noteChoice === 'done' ? T.pink : T.card,
                    border: `1.5px solid ${noteChoice === 'done' ? T.pink : T.cardBorder}`,
                    color: noteChoice === 'done' ? '#fff' : T.ink,
                    fontFamily: T.font, fontSize: 14, fontWeight: 700, cursor: 'pointer',
                  }}
                >
                  Done ✓
                </button>
                <button
                  type="button"
                  onClick={() => setNoteChoice('carry')}
                  style={{
                    width: '100%', padding: '13px', borderRadius: 12, minHeight: 44,
                    background: noteChoice === 'carry' ? T.pinkTint : 'transparent',
                    border: `1.5px solid ${noteChoice === 'carry' ? T.pink : T.cardBorder}`,
                    color: noteChoice === 'carry' ? T.pink : T.inkSub,
                    fontFamily: T.font, fontSize: 14, fontWeight: 600, cursor: 'pointer',
                  }}
                >
                  Still to do — carry to next job
                </button>
              </div>
            </div>
          )}

          {/* Section 1: Duration Adjustment */}
          <div>
          <SectionLabel>Actual duration</SectionLabel>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <button type="button" onClick={() => setActualMinutes(m => Math.max(30, m - 30))} aria-label="Decrease duration" style={{ width: 44, height: 44, borderRadius: 12, border: `1.5px solid ${T.cardBorder}`, background: T.card, color: T.ink, fontSize: 20, fontWeight: 600, cursor: 'pointer' }}>–</button>
            <div style={{ flex: 1, textAlign: 'center', background: T.card, border: `1.5px solid ${T.cardBorder}`, borderRadius: 12, padding: '10px 0' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: T.pink }}>{fmtMins(actualMinutes)}</div>
            </div>
            <button type="button" onClick={() => setActualMinutes(m => m + 30)} aria-label="Increase duration" style={{ width: 44, height: 44, borderRadius: 12, border: `1.5px solid ${T.cardBorder}`, background: T.card, color: T.ink, fontSize: 20, fontWeight: 600, cursor: 'pointer' }}>+</button>
          </div>
          </div>

          {/* Section 2: Payment Toggle (company-billed visits are paid on the monthly invoice) */}
          {!isPaidRecord && billedElsewhere && (
          <div>
          <SectionLabel>Payment</SectionLabel>
          <div style={{ background: T.card, borderRadius: 12, padding: '12px 14px', border: `1px solid ${T.cardBorder}`, fontSize: 13, color: T.inkSub, lineHeight: 1.45 }}>
            Billed to {billName || 'the company'} — paid on the monthly invoice.
          </div>
          </div>
          )}
          {!isPaidRecord && !billedElsewhere && (
          <div>
          <SectionLabel>Payment status</SectionLabel>
          <div style={{ display: 'flex', background: T.card, borderRadius: 12, padding: 4, border: `1px solid ${T.cardBorder}` }}>
            {['paid', 'partial', 'unpaid'].map(s => (
              <button
                key={s}
                type="button"
                onClick={() => setPayStatus(s)}
                style={{
                  flex: 1, padding: '10px 0', borderRadius: 8, border: 'none',
                  background: payStatus === s ? T.pink : 'transparent',
                  color: payStatus === s ? 'white' : T.inkMuted,
                  fontSize: 12, fontWeight: 700, cursor: 'pointer', transition: 'all 0.2s',
                  textTransform: 'capitalize'
                }}
              >
                {s}
              </button>
            ))}
          </div>
          </div>
          )}

          {/* Section 3: Amount & Method */}
          {payStatus !== 'unpaid' && !isPaidRecord && (
            <div style={{ background: T.card, padding: 16, borderRadius: 16, border: `1px solid ${T.cardBorder}` }}>
              <SectionLabel>{alreadyPaid > 0 ? 'Remaining balance' : 'Payment method & amount'}</SectionLabel>
              <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
                {['Cash', 'e-Transfer'].map(m => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMethod(m)}
                    style={{
                      flex: 1, padding: '10px 0', borderRadius: 10,
                      background: method === m ? (mode === 'dark' ? 'rgba(255,255,255,0.1)' : T.pinkPale) : 'transparent',
                      border: `1.5px solid ${method === m ? T.pink : T.cardBorder}`,
                      color: method === m ? T.pink : T.inkMuted,
                      fontSize: 12, fontWeight: 700, cursor: 'pointer'
                    }}
                  >
                    {m}
                  </button>
                ))}
              </div>
              {alreadyPaid > 0 && (
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  background: 'rgba(245,158,11,0.10)',
                  border: '1px solid rgba(245,158,11,0.35)',
                  borderRadius: 10,
                  padding: '8px 12px',
                  marginBottom: 10,
                }}>
                  <span style={{ fontSize: 14 }}>✓</span>
                  <span style={{ fontSize: 12, fontWeight: 700, color: '#92400E' }}>
                    Pre-paid: ${alreadyPaid.toFixed(2)}
                  </span>
                  <span style={{ fontSize: 11, color: '#B45309', marginLeft: 'auto' }}>
                    of ${liveTotal.toFixed(2)} total
                  </span>
                </div>
              )}
              <div style={{ position: 'relative' }}>
                <span style={{ position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)', color: T.inkMuted, fontSize: 16, fontWeight: 600 }}>$</span>
                <input
                  type="number"
                  className="sm-input"
                  value={amount}
                  onChange={e => {
                    const v = e.target.value;
                    setAmount(v);
                    // Typing less than the owed balance while the toggle still says
                    // "Paid" silently mismatched the visible status from what would
                    // actually be logged — auto-switch the toggle so it's honest
                    // about what's about to save (Joel, 2026-07-15).
                    const balance = Math.max(0, liveTotal - alreadyPaid);
                    if (payStatus === 'paid' && balance > 0.009 && (parseFloat(v) || 0) < balance - 0.009) {
                      setPayStatus('partial');
                    }
                  }}
                  onFocus={e => e.target.select()}
                  placeholder={alreadyPaid > 0 ? `Remaining: $${Math.max(0, liveTotal - alreadyPaid).toFixed(2)}` : '0.00'}
                  style={{
                    width: '100%', padding: '12px 14px 12px 30px', borderRadius: 12,
                    background: T.bg, border: `1px solid ${T.cardBorder}`,
                    color: T.ink, fontSize: 16, fontWeight: 600
                  }}
                />
              </div>
              <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 8, textAlign: 'center', fontWeight: 500 }}>
                {alreadyPaid > 0
                  ? `Balance after pre-payment of $${alreadyPaid.toFixed(2)}`
                  : payStatus === 'paid'
                    ? 'Full amount for this job'
                    : 'Partial amount being paid today'}
              </div>
              {(() => {
                const over = Math.round(((parseFloat(amount) || 0) - Math.max(0, liveTotal - alreadyPaid)) * 100) / 100;
                return over > 0.009 ? (
                  <div style={{ fontSize: 10, color: '#16A34A', marginTop: 4, textAlign: 'center', fontWeight: 600 }}>
                    Includes ${over.toFixed(2)} over the total — credited to their account automatically
                  </div>
                ) : null;
              })()}
            </div>
          )}

          {/* Section 4: Additional Costs */}
          <div>
          <SectionLabel>Additional costs</SectionLabel>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {costs.map((c, i) => (
              <div key={i} style={{ display: 'flex', gap: 8 }}>
                <div style={{ position: 'relative', width: 90 }}>
                  <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: T.inkMuted, fontSize: 12 }}>$</span>
                  <input
                    type="number"
                    className="sm-input"
                    value={c.amount}
                    onChange={e => {
                      const newCosts = [...costs];
                      newCosts[i].amount = e.target.value;
                      setCosts(newCosts);
                    }}
                    onFocus={e => e.target.select()}
                    placeholder="0"
                    style={{ width: '100%', padding: '10px 10px 10px 22px', borderRadius: 10, background: T.card, border: `1px solid ${T.cardBorder}`, color: T.ink, fontSize: 13 }}
                  />
                </div>
                <input
                  className="sm-input"
                  value={c.description}
                  onChange={e => {
                    const newCosts = [...costs];
                    newCosts[i].description = e.target.value;
                    setCosts(newCosts);
                  }}
                  placeholder="e.g. Supplies, Parking"
                  style={{ flex: 1, padding: '10px 12px', borderRadius: 10, background: T.card, border: `1px solid ${T.cardBorder}`, color: T.ink, fontSize: 13 }}
                />
                {costs.length > 1 && (
                  <button type="button" onClick={() => setCosts(costs.filter((_, idx) => idx !== i))} aria-label="Remove cost" style={{ background: 'none', border: 'none', color: T.errorFg, fontSize: 24, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 4px' }}>×</button>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setCosts([...costs, { amount: '', description: '' }])}
              style={{ background: 'none', border: 'none', color: T.pink, fontSize: 11, fontWeight: 700, cursor: 'pointer', alignSelf: 'flex-start', padding: '8px 0' }}
            >
              + Add another cost
            </button>
          </div>
          </div>

          {/* Section 5: Worker Pay confirmation */}
          {job?.worker_name && job?.worker_pay != null && (
          <div style={{ background: T.card, padding: 14, borderRadius: 14, border: `1px solid ${T.cardBorder}` }}>
            <SectionLabel style={{ marginBottom: 8 }}>Worker pay</SectionLabel>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ fontFamily: T.font, fontSize: 13, color: T.ink }}>
                {job.assignee_type === 'staff' ? '🌟' : '🦸'} {job.worker_name}
                <span style={{ color: T.inkMuted, marginLeft: 6 }}>· ${Number(job.worker_pay).toFixed(0)}</span>
              </div>
              <button
                type="button"
                onClick={() => setWorkerPaid(p => !p)}
                style={{
                  background: workerPaid ? T.greenBg : T.amberBg,
                  border: `1.5px solid ${workerPaid ? T.greenFg : T.amberFg}`,
                  borderRadius: 8, padding: '5px 12px', cursor: 'pointer',
                  fontFamily: T.font, fontSize: 11, fontWeight: 700,
                  color: workerPaid ? T.greenFg : T.amberFg,
                  minHeight: 32,
                }}
              >
                {workerPaid ? 'Paid ✓' : 'Mark paid'}
              </button>
            </div>
          </div>
          )}

          {/* Section 6: HST Toggle — only show when business has HST enabled */}
          {business?.tax_enabled && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: T.card, padding: '12px 16px', borderRadius: 14, border: `1px solid ${T.cardBorder}` }}>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Charge HST</div>
              <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 2 }}>
                {taxEnabled ? `+$${liveHst.toFixed(2)} HST included in total` : 'No HST on this job'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={taxEnabled}
              onClick={() => setTaxEnabled(v => !v)}
              style={{ width: 44, height: 26, borderRadius: 13, background: taxEnabled ? T.pink : T.inkMuted, border: 'none', cursor: 'pointer', position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
            >
              <span style={{ position: 'absolute', top: 3, left: taxEnabled ? 21 : 3, width: 20, height: 20, borderRadius: '50%', background: 'white', transition: 'left 0.2s', boxShadow: '0 1px 3px rgba(0,0,0,0.25)', display: 'block' }} />
            </button>
          </div>
          )}

          {/* Section 7: Completion Notes */}
          <div>
          <SectionLabel>Post-job notes</SectionLabel>
          <textarea
            className="sm-input"
            value={jobNotes}
            onChange={e => setJobNotes(e.target.value)}
            placeholder="Anything special happen? Client wasn't home, dog was extra cute..."
            style={{
              width: '100%', height: 80, padding: '12px', borderRadius: 12,
              background: T.card, border: `1px solid ${T.cardBorder}`,
              color: T.ink, fontSize: 13, resize: 'none', fontFamily: T.font
            }}
          />
          {jobNotes.trim() && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={carryNoteForward}
                onChange={e => setCarryNoteForward(e.target.checked)}
                style={{ width: 16, height: 16, accentColor: T.pink, flexShrink: 0 }}
              />
              <span style={{ fontSize: 12, color: T.inkSub, fontFamily: T.font }}>
                ✦ Also flag this for {job?.client_name || 'their'}'s next job
              </span>
            </label>
          )}
          </div>

          {/* Financial Breakdown */}
          <FinancialMathBreakdown
            job={job}
            liveForm={liveBreakdownForm}
            payments={displayPayments}
            business={business}
            T={T}
            mode={mode}
          />


          <div style={{ height: 40 }} />
        </div>
        </div>

        {/* Footer */}
        <div style={{ padding: '10px 18px 18px', borderTop: `1px solid ${T.cardBorder}`, display: 'flex', gap: 10, background: T.bg }}>
          <button type="button" onClick={onClose} style={{ flex: 1, background: 'transparent', border: `1.5px solid ${T.cardBorder}`, color: T.inkMuted, borderRadius: 12, padding: '12px 0', fontFamily: T.font, fontSize: 13, fontWeight: 600, cursor: 'pointer', minHeight: 44 }}>Later</button>
          <button type="button" onClick={() => handleLogPayment()} disabled={busy} style={{ flex: 2, background: busy ? T.pinkTint : T.pink, color: 'white', border: 'none', borderRadius: 12, padding: '12px 0', fontFamily: T.font, fontSize: 13, fontWeight: 700, cursor: busy ? 'default' : 'pointer', boxShadow: '0 4px 12px rgba(233,30,106,0.3)', minHeight: 44 }}>
            {busy ? 'Saving…' : payStatus === 'paid' ? 'Save & log paid' : payStatus === 'partial' ? 'Save & log partial' : 'Save & close'}
          </button>
        </div>
        </>
      )}

      </div>
    </div>
  );
}
