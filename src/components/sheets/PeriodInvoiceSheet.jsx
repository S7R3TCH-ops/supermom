import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAppTheme } from '../../context/AppThemeContext';
import { useToast } from '../../context/ToastContext';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackClose } from '../../hooks/useBackClose';
import { useBusiness, notifyDataChanged } from '../../data/useData';
import { fetchClients } from '../../data/clientsRepo';
import { fetchPeriodInvoiceCandidates, createPeriodInvoice, voidJobPayments } from '../../data/invoicesRepo';
import { buildPeriodLine, lastMonthStr, monthLabel } from '../../lib/periodInvoice';
import { periodInvoiceDueDate, addDaysToDateStr } from '../../lib/billTo';
import { computeJobFinancials } from '../../lib/financialMath';
import { clientDisplayName } from '../../data/selectors';
import { fmtMoney } from '../../lib/money';
import { triggerHaptic } from '../../lib/haptics';
import GrabBar from '../ui/GrabBar';
import WheelDatePicker from '../ui/WheelDatePicker';

const torontoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());

function fmtDay(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function shiftMonth(monthStr, delta) {
  const [y, m] = monthStr.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// "Create invoice for a month" for a company client (Bill-To, v0.13.122, Phase 1 manual).
// Lists the Completed jobs billed to this company in the chosen month that are not yet on a
// period invoice, makes Sandra decide about jobs that merely show "Paid", and creates one
// Draft invoice (Net 15) she then emails with the existing button on the invoice.
export default function PeriodInvoiceSheet({ company, onClose, onCreated }) {
  const { T, mode, privacyOn } = useAppTheme();
  const toast = useToast();
  const { business } = useBusiness();
  const sheetRef = useRef(null);
  useFocusTrap(sheetRef, true, onClose);
  useBackClose(true, onClose);

  const today = useMemo(() => torontoToday(), []);
  const [month, setMonth] = useState(() => lastMonthStr(today));
  const [invoiceDate, setInvoiceDate] = useState(today);
  const [pickingDate, setPickingDate] = useState(false);

  const [excluded, setExcluded] = useState(() => new Set()); // marked-paid jobs Sandra says were really paid
  const [confirmVoid, setConfirmVoid] = useState(false);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);

  const { data: clientRows = [] } = useQuery({ queryKey: ['period-sheet-clients'], queryFn: fetchClients });
  const names = useMemo(() => Object.fromEntries(clientRows.map(c => [c.id, clientDisplayName(c)])), [clientRows]);

  const candidatesKey = ['period-candidates', company.id, month, today, business?.id ?? null];
  const { data, error: queryError, isFetching: loading, refetch: load } = useQuery({
    queryKey: candidatesKey,
    queryFn: () => fetchPeriodInvoiceCandidates(company.id, month, today, business),
    enabled: !!business,
    staleTime: 0,
    gcTime: 0,
  });
  const loadErr = queryError ? (queryError.message || String(queryError)) : '';

  // Moving to another month starts the "really paid" decisions over.
  function changeMonth(delta) {
    setMonth(m => shiftMonth(m, delta));
    setExcluded(new Set());
    setConfirmVoid(false);
  }

  const billable = data?.billable ?? [];
  const markedPaid = data?.markedPaid ?? [];
  const undecidedPaid = markedPaid.filter(j => !excluded.has(j.id));
  const included = billable.filter(j => !excluded.has(j.id));
  const line = useMemo(
    () => buildPeriodLine({ periodStart: `${month}-01`, jobs: included, business }),
    [month, included, business],
  );
  const zeroJobs = (data?.zeroDollar ?? []).filter(j => !excluded.has(j.id));
  const serviceFor = j => names[j.client_id] || 'the client';
  const canCreate = included.length > 0 && undecidedPaid.length === 0 && !busy && !loading;

  async function handleVoidPaid() {
    setBusy(true);
    try {
      await voidJobPayments(undecidedPaid.map(j => j.id));
      setConfirmVoid(false);
      notifyDataChanged();
      await load();
      triggerHaptic('success');
    } catch (e) {
      toast.error(e.message || String(e));
      triggerHaptic('error');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreate() {
    if (!canCreate || submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    try {
      const { invoiceId, invoiceNumber } = await createPeriodInvoice({
        companyId: company.id, monthStr: month, invoiceDate, jobIds: included.map(j => j.id),
      });
      notifyDataChanged();
      triggerHaptic('success');
      toast.success(`Invoice #${invoiceNumber} created. Review it, then send it.`);
      onCreated?.(invoiceId);
      onClose();
    } catch (e) {
      toast.error(e.message || String(e));
      triggerHaptic('error');
      submittingRef.current = false;
      setBusy(false);
    }
  }

  const card = { background: T.card, border: `1.5px solid ${T.cardBorder}`, borderRadius: 13, padding: '10px 12px' };
  const label = { fontFamily: T.font, fontSize: 9, fontWeight: 700, letterSpacing: '0.5px', textTransform: 'uppercase', color: T.inkMuted, marginBottom: 4 };
  const stepBtn = {
    width: 44, height: 44, borderRadius: 10, background: T.card, border: `1.5px solid ${T.cardBorder}`,
    color: T.ink, fontSize: 18, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0,
  };
  const money = v => (privacyOn ? '•••' : fmtMoney(v));

  return (
    <div ref={sheetRef} role="dialog" aria-modal="true" aria-label="Create invoice for a month" style={{
      position: 'fixed', inset: 0, zIndex: 60,
      display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
      background: 'rgba(4,1,12,0.62)',
    }}>
      <div onClick={onClose} style={{ flex: 1, minHeight: 40 }} />
      <div onClick={e => e.stopPropagation()} style={{
        background: T.bg, color: T.ink, borderRadius: '24px 24px 0 0',
        boxShadow: '0 -10px 40px rgba(0,0,0,0.38)',
        maxHeight: 'calc(var(--app-height, 100dvh) * 0.96)', display: 'flex', flexDirection: 'column',
        border: `1px solid ${T.cardBorder}`, borderBottom: 'none',
      }}>
        <GrabBar onDismiss={onClose} />
        <div style={{ padding: '10px 18px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontFamily: T.font, fontSize: 9.5, fontWeight: 700, letterSpacing: '1.1px', textTransform: 'uppercase', color: '#FF78B0' }}>✦ Invoice</div>
            <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, letterSpacing: '-0.4px', color: T.ink, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {company.name}
            </div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{
            width: 44, height: 44, borderRadius: 9, flexShrink: 0,
            background: mode === 'dark' ? 'rgba(255,255,255,0.07)' : T.pinkTint,
            border: `1px solid ${T.cardBorder}`, color: T.inkSub, cursor: 'pointer', padding: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
          </button>
        </div>

        <div className="sm-scroll-sheet" style={{ flex: 1, overflowY: 'auto', padding: '0 18px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <div style={label}>Month</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button type="button" aria-label="Previous month" onClick={() => changeMonth(-1)} style={stepBtn}>‹</button>
              <div style={{ flex: 1, textAlign: 'center', fontFamily: T.serif, fontSize: 17, fontWeight: 500 }}>{monthLabel(month)}</div>
              <button type="button" aria-label="Next month" onClick={() => changeMonth(1)} style={stepBtn}>›</button>
            </div>
          </div>

          <div>
            <div style={label}>Invoice date</div>
            <button type="button" onClick={() => setPickingDate(true)} style={{ ...card, width: '100%', minHeight: 44, textAlign: 'left', cursor: 'pointer', fontFamily: T.font, fontSize: 14, color: T.ink, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>{fmtDay(invoiceDate)}</span>
              <span style={{ fontSize: 12, color: T.inkMuted }}>Due {fmtDay(periodInvoiceDueDate(invoiceDate))}</span>
            </button>
          </div>
          {pickingDate && (
            <WheelDatePicker
              value={invoiceDate}
              onConfirm={iso => { setInvoiceDate(iso); setPickingDate(false); }}
              onCancel={() => setPickingDate(false)}
              T={T}
              mode={mode}
            />
          )}

          {loading && <div style={{ fontFamily: T.font, fontSize: 13, color: T.inkMuted, padding: '12px 0' }}>Loading jobs…</div>}
          {loadErr && (
            <div style={{ background: T.redBg, border: `1px solid ${T.redBorder}`, borderRadius: 10, padding: 12, fontFamily: T.font, fontSize: 13 }}>
              Couldn't load the jobs. {loadErr}
              <button type="button" onClick={load} style={{ marginLeft: 8, minHeight: 44, background: 'none', border: 'none', color: T.pink, fontWeight: 700, cursor: 'pointer', fontFamily: T.font }}>Try again</button>
            </div>
          )}

          {!loading && !loadErr && data && (
            <>
              {billable.length === 0 ? (
                <div style={{ ...card, fontFamily: T.font, fontSize: 13, color: T.inkMuted, textAlign: 'center', padding: '22px 12px' }}>
                  No completed jobs to bill to {company.name} in {monthLabel(month)}.
                </div>
              ) : (
                <div>
                  <div style={label}>Jobs on this invoice</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {billable.map(j => {
                      const out = excluded.has(j.id);
                      const total = computeJobFinancials(j, business).total;
                      return (
                        <div key={j.id} style={{ ...card, display: 'flex', alignItems: 'center', gap: 10, opacity: out ? 0.5 : 1 }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontFamily: T.serif, fontSize: 13.5, fontWeight: 500 }}>{fmtDay(j.scheduled_date)}</div>
                            <div style={{ fontFamily: T.font, fontSize: 10.5, color: T.inkMuted, marginTop: 2 }}>
                              {j.service_name || 'Service'} · for {serviceFor(j)}
                            </div>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <div style={{ fontFamily: T.serif, fontSize: 13.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{money(total)}</div>
                            {(j.payment_status === 'Paid' || j.payment_status === 'Partial') && (
                              <div style={{ fontFamily: T.font, fontSize: 9, fontWeight: 700, color: T.amberFg, textTransform: 'uppercase' }}>
                                {out ? 'left off' : 'marked paid'}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {markedPaid.length > 0 && undecidedPaid.length > 0 && (
                <div role="group" aria-label="Jobs marked paid" style={{ background: T.amberBg, border: `1.5px solid ${T.amberBorder}`, borderRadius: 13, padding: '12px 12px' }}>
                  <div style={{ fontFamily: T.font, fontSize: 13, fontWeight: 600, color: T.amberFg, lineHeight: 1.4 }}>
                    {undecidedPaid.length} of these {undecidedPaid.length === 1 ? 'is' : 'are'} marked paid. Was that real money?
                  </div>
                  {confirmVoid ? (
                    <div style={{ marginTop: 10 }}>
                      <div style={{ fontFamily: T.font, fontSize: 12, color: T.ink, marginBottom: 8, lineHeight: 1.4 }}>
                        This takes the payments off those jobs, so {company.name} gets billed for them. You can't undo it from here.
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button type="button" disabled={busy} onClick={handleVoidPaid} style={{ flex: 1, minHeight: 44, borderRadius: 11, border: 'none', background: T.pink, color: 'white', fontFamily: T.font, fontSize: 13, fontWeight: 700, cursor: busy ? 'default' : 'pointer' }}>
                          {busy ? 'Working…' : 'Yes, take them off'}
                        </button>
                        <button type="button" disabled={busy} onClick={() => setConfirmVoid(false)} style={{ flex: 1, minHeight: 44, borderRadius: 11, background: 'transparent', border: `1.5px solid ${T.cardBorder}`, color: T.inkSub, fontFamily: T.font, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
                      <button type="button" disabled={busy} onClick={() => setConfirmVoid(true)} style={{ minHeight: 44, borderRadius: 11, border: 'none', background: T.pink, color: 'white', fontFamily: T.font, fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
                        Not paid yet, bill the company
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setExcluded(prev => new Set([...prev, ...undecidedPaid.map(j => j.id)]))}
                        style={{ minHeight: 44, borderRadius: 11, background: 'transparent', border: `1.5px solid ${T.cardBorder}`, color: T.inkSub, fontFamily: T.font, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
                      >
                        Really paid, leave them off
                      </button>
                    </div>
                  )}
                </div>
              )}

              {zeroJobs.map(j => (
                <div key={`zero-${j.id}`} role="alert" style={{ background: T.amberBg, border: `1.5px solid ${T.amberBorder}`, borderRadius: 13, padding: '10px 12px', fontFamily: T.font, fontSize: 12.5, color: T.amberFg, fontWeight: 600 }}>
                  {fmtDay(j.scheduled_date)} job is $0, check the rate.
                </div>
              ))}

              {(data.notWrappedUp ?? []).length > 0 && (
                <div>
                  <div style={label}>Not wrapped up</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {data.notWrappedUp.map(j => (
                      <div key={j.id} style={{ ...card, opacity: 0.85 }}>
                        <div style={{ fontFamily: T.serif, fontSize: 13.5, fontWeight: 500 }}>{fmtDay(j.scheduled_date)} · {j.service_name || 'Service'}</div>
                        <div style={{ fontFamily: T.font, fontSize: 11, color: T.inkMuted, marginTop: 2 }}>
                          Not wrapped up, won't be billed until you mark it Complete.
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {included.length > 0 && (
                <div style={{ ...card, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ fontFamily: T.font, fontSize: 12, color: T.inkSub }}>{line.description}</div>
                  <div style={{ fontFamily: T.font, fontSize: 11, color: T.inkMuted }}>Dates of service: {line.datesText}</div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: T.font, fontSize: 12, color: T.inkSub, marginTop: 4 }}><span>Subtotal</span><span>{money(line.subtotal)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: T.font, fontSize: 12, color: T.inkSub }}><span>HST</span><span>{money(line.hst)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: T.serif, fontSize: 16, fontWeight: 600 }}><span>Total</span><span>{money(line.total)}</span></div>
                </div>
              )}
            </>
          )}
        </div>

        <div style={{ padding: '10px 18px calc(14px + env(safe-area-inset-bottom))', borderTop: `1px solid ${T.cardBorder}` }}>
          <button
            type="button"
            disabled={!canCreate}
            onClick={handleCreate}
            style={{
              width: '100%', minHeight: 48, borderRadius: 12, border: 'none',
              background: canCreate ? T.pink : T.cardBorder, color: canCreate ? 'white' : T.inkMuted,
              fontFamily: T.font, fontSize: 14, fontWeight: 700, cursor: canCreate ? 'pointer' : 'default',
              boxShadow: canCreate ? '0 4px 12px rgba(233,30,106,0.3)' : 'none',
            }}
          >
            {busy ? 'Working…' : included.length > 0 ? `Create invoice, due ${fmtDay(addDaysToDateStr(invoiceDate, 15))}` : 'Create invoice'}
          </button>
          {undecidedPaid.length > 0 && (
            <div style={{ fontFamily: T.font, fontSize: 11, color: T.inkMuted, textAlign: 'center', marginTop: 6 }}>
              Answer the paid question above first.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
