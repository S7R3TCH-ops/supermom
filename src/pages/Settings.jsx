import { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { normalizePhone, formatPhone } from '../lib/phone';
import { useAppTheme } from '../context/AppThemeContext';
import { useAuth } from '../context/AuthContext';
import { notifyDataChanged, useBusiness } from '../data/useData';
import { useToast } from '../context/ToastContext';
import { getCurrentBusinessId } from '../data/currentBusiness';
import { uploadAsset, getSignedUrl } from '../lib/storage';
import { useKeyboardFocus } from '../hooks/useKeyboardFocus';
import { usePushSubscription } from '../hooks/usePushSubscription';
import { SectionLabel } from '../components/ui/typography';
import WorkerCatalogSheet from '../components/sheets/WorkerCatalogSheet';
import { triggerHaptic } from '../lib/haptics';
import { requestGoogleConnectUrl } from '../lib/googleConnect';
import { isStandalonePwa } from '../lib/pdfShare';

function ToggleBtn({ show, onToggle }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={show ? 'Hide password' : 'Show password'}
      style={{
        position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)',
        background: 'transparent', border: 'none', cursor: 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '14px', color: 'var(--ink-muted)',
        minWidth: 44, minHeight: 44,
      }}
    >
      {show ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
          <line x1="1" y1="1" x2="23" y2="23" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      )}
    </button>
  );
}

function ToggleSwitch({ checked, onChange, pink, inkMuted }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      style={{
        width: 44, height: 26, borderRadius: 13,
        background: checked ? pink : inkMuted,
        border: 'none', cursor: 'pointer', position: 'relative',
        transition: 'background 0.2s',
        flexShrink: 0,
      }}
    >
      <span style={{
        position: 'absolute',
        top: 3, left: checked ? 21 : 3,
        width: 20, height: 20, borderRadius: '50%',
        background: 'white',
        transition: 'left 0.2s',
        boxShadow: '0 1px 3px rgba(0,0,0,0.25)',
        display: 'block',
      }} />
    </button>
  );
}

export default function Settings() {
  const { T, mode, toggleMode } = useAppTheme();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, signOut, profile } = useAuth();
  const { business, loading: bizLoading, error: bizError, refresh: refreshBusiness } = useBusiness();
  const isKeyboardFocused = useKeyboardFocus();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(null);
  const [gcalOn, setGcalOn] = useState(false);
  const [gcalExpired, setGcalExpired] = useState(false);
  const [gcalBusinessId, setGcalBusinessId] = useState(null);
  const [gcalBusy, setGcalBusy] = useState(false);
  const gcalBusyRef = useRef(false);
  const gcalBusyTimer = useRef(null);
  const mountedRef = useRef(true);
  const [showWorkers, setShowWorkers] = useState(false);
  const [resetConfirm, setResetConfirm] = useState(false);

  const [pw, setPw] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState(null);
  const [avatarUrl, setAvatarUrl] = useState(null);
  const fileInputRef = useRef(null);
  const formInitialized = useRef(false);

  useEffect(() => {
    if (business && !formInitialized.current) {
      setForm({
        name:               business.name        ?? '',
        owner_name:         business.owner_name  ?? '',
        phone:              formatPhone(business.phone),
        email:              business.email       ?? '',
        address:            business.address     ?? '',
        city:               business.city        ?? '',
        postal_code:        business.postal_code ?? '',
        hourly_rate:        business.hourly_rate != null ? String(business.hourly_rate) : '',
        tax_enabled:        business.tax_enabled ?? false,
        hst_number:         business.hst_number  ?? '',
        signature:          business.ai_profile?.signature ?? '',
        mileage_tracking:   business.ai_profile?.mileage_tracking ?? false,
        mileage_rate_per_km: business.ai_profile?.mileage_rate_per_km != null
          ? String(business.ai_profile.mileage_rate_per_km)
          : '',
        worker_label:       business.ai_profile?.worker_labels?.worker ?? '',
        staff_label:        business.ai_profile?.worker_labels?.staff ?? '',
        revenue_goal_monthly: business.ai_profile?.revenue_goal_monthly != null
          ? String(business.ai_profile.revenue_goal_monthly)
          : '',
      });
      formInitialized.current = true;

      if (business.logo_url) {
        getSignedUrl(business.logo_url).then(setAvatarUrl);
      }
    }
  }, [business]);

  useEffect(() => {
    async function checkIntegration() {
      if (!user) return;
      const businessId = await getCurrentBusinessId();
      if (!businessId) return;
      setGcalBusinessId(businessId);
      const { data } = await supabase.from('integrations').select('sync_status').eq('business_id', businessId).eq('service_name', 'google_calendar').maybeSingle();
      if (data) {
        setGcalOn(true);
        setGcalExpired(data.sync_status === 'token_expired');
      }
    }
    checkIntegration();

    // Google can open over the installed app and be closed there: this page never reloads,
    // so read the connection again when it comes back into view.
    const onVisible = () => { if (document.visibilityState === 'visible') checkIntegration(); };
    document.addEventListener('visibilitychange', onVisible);

    const handleExpired = () => setGcalExpired(true);
    window.addEventListener('gcal-token-expired', handleExpired);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('gcal-token-expired', handleExpired);
    };
  }, [user]);

  function setGcalConnecting(on) {
    clearTimeout(gcalBusyTimer.current);
    gcalBusyRef.current = on;
    setGcalBusy(on);
  }

  // Coming back from Google with the browser's back button restores this page as it was left.
  useEffect(() => {
    mountedRef.current = true;
    const onPageShow = (e) => { if (e.persisted) setGcalConnecting(false); };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('pageshow', onPageShow);
      clearTimeout(gcalBusyTimer.current);
    };
  }, []);

  async function handleConnectGoogle() {
    if (gcalBusyRef.current) return;
    setGcalConnecting(true);
    try {
      // Resolved at tap time: an admin can switch viewpoint while this screen is open.
      const url = await requestGoogleConnectUrl(await getCurrentBusinessId());
      if (!mountedRef.current) return; // they moved to another screen meanwhile
      window.location.href = url;
      // If Google opened over the app and was dismissed, this page never reloads: free the button.
      gcalBusyTimer.current = setTimeout(() => setGcalConnecting(false), 8000);
    } catch (e) {
      setGcalConnecting(false);
      toast.error(e.message || 'Could not start Google Calendar connect.');
    }
  }

  // Handle OAuth callback params (?sync=success or ?error=...)
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const sync = params.get('sync');
    const oauthError = params.get('error');
    if (!sync && !oauthError) return;

    // Clear URL params immediately
    navigate('/settings', { replace: true });

    if (oauthError) {
      toast.error(`Google Calendar connect failed: ${oauthError}`);
      return;
    }

    if (sync === 'success') {
      toast.success('Google Calendar connected!');
      setGcalOn(true);
      setGcalExpired(false);
      // Trigger sync for upcoming jobs so they appear in GCal immediately
      async function syncUpcomingJobs() {
        const businessId = await getCurrentBusinessId();
        if (!businessId) return;
        const today = new Date().toISOString().slice(0, 10);
        const { data: jobs } = await supabase
          .from('jobs')
          .select('id')
          .eq('business_id', businessId)
          .is('deleted_at', null)
          .gte('scheduled_date', today)
          .order('scheduled_date', { ascending: true })
          .limit(30);
        if (!jobs?.length) return;
        jobs.forEach(j => {
          fetch('/api/sync/gcal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId: j.id, action: 'upsert' }),
          }).catch(err => console.error('GCal re-sync error:', err));
        });
      }
      syncUpcomingJobs();
    }
  }, [location.search]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleSave() {
    if (!form.name.trim()) { setError('Business name is required.'); return; }
    setBusy(true); setError(null);
    try {
      const bid = await getCurrentBusinessId();
      const { error: err } = await supabase
        .from('businesses')
        .update({
          name:        form.name.trim(),
          owner_name:  form.owner_name.trim(),
          phone:       normalizePhone(form.phone),
          email:       form.email,
          address:     form.address,
          city:        form.city,
          postal_code: form.postal_code,
          hourly_rate: form.hourly_rate === '' ? null : Number(form.hourly_rate),
          tax_enabled: form.tax_enabled,
          hst_number:  form.hst_number || null,
          ai_profile: {
            ...(business?.ai_profile || {}),
            signature: form.signature,
            mileage_tracking: form.mileage_tracking,
            // Blank = unset; Finance falls back to the CRA rate at read time.
            mileage_rate_per_km: form.mileage_rate_per_km === '' ? null : Number(form.mileage_rate_per_km),
            worker_labels: {
              // Blank = unset; getWorkerLabel falls back to its built-in names at read time.
              worker: form.worker_label.trim() || null,
              staff: form.staff_label.trim() || null,
            },
            revenue_goal_monthly: form.revenue_goal_monthly === '' ? null : Number(form.revenue_goal_monthly),
          }
        })
        .eq('id', bid);
      if (err) throw err;
      formInitialized.current = false; // allow re-init so isDirty resets
      refreshBusiness();
      toast.success('Settings saved!');
    } catch (err) {
      console.error('Settings save error:', err);
      setError('Failed to save settings. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdatePassword(e) {
    e.preventDefault();
    if (pw.length < 8) { setPwError('Password must be at least 8 characters.'); return; }
    setPwBusy(true); setPwError(null);
    const { error: err } = await supabase.auth.updateUser({ password: pw });
    setPwBusy(false);
    if (err) setPwError('Password update failed. Please try again.');
    else { toast.success('Password updated!'); setPw(''); setShowPw(false); }
  }

  async function handleAvatarClick() {
    fileInputRef.current.click();
  }

  async function handleFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      const bid = await getCurrentBusinessId();
      const path = await uploadAsset(bid, file, 'avatars');
      const { error: err } = await supabase.from('businesses').update({ logo_url: path }).eq('id', bid);
      if (err) throw err;
      const url = await getSignedUrl(path);
      setAvatarUrl(url);
      toast.success('Avatar updated!');
      refreshBusiness();
    } catch {
      toast.error('Failed to upload avatar.');
    } finally {
      setBusy(false);
    }
  }

  async function handleResetData() {
    triggerHaptic('error');
    const bid = await getCurrentBusinessId();
    if (!bid) return;

    setBusy(true);
    try {
      const failedTables = [];
      for (const table of RESET_TABLES) {
        const { error: err } = await supabase.from(table).delete().eq('business_id', bid);
        if (err) {
          console.error(`Error deleting from ${table}:`, err);
          failedTables.push(table);
        }
      }
      notifyDataChanged();
      if (failedTables.length > 0) {
        toast.error(`Data reset incomplete — failed: ${failedTables.join(', ')}`);
      } else {
        toast.success('Data reset complete.');
        navigate('/');
      }
    } catch {
      toast.error('Data reset failed.');
    } finally {
      setBusy(false);
      setResetConfirm(false);
    }
  }

  async function handleSignOut() {
    await signOut();
    navigate('/login');
  }

  // ── Job alerts (lockscreen push) ──────────────────────────────────────────
  const pushSub = usePushSubscription();
  const [pushBizBusy, setPushBizBusy] = useState(false);
  const [pushTestBusy, setPushTestBusy] = useState(false);

  async function handleTogglePushAlertsEnabled(value) {
    setPushBizBusy(true);
    try {
      const bid = await getCurrentBusinessId();
      const { error } = await supabase.from('businesses').update({ push_alerts_enabled: value }).eq('id', bid);
      if (error) throw error;
      await refreshBusiness();
      toast.success(value ? 'Job alerts turned on for this business.' : 'Job alerts turned off for this business.');
    } catch {
      toast.error('Could not update job alerts.');
    } finally {
      setPushBizBusy(false);
    }
  }

  async function handleTogglePushDevice(nextOn) {
    if (nextOn) {
      const ok = await pushSub.enable();
      if (!ok && pushSub.permission === 'denied') {
        // No toast — the section renders its own "blocked in phone settings" copy.
      } else if (!ok) {
        toast.error('Could not enable job alerts on this device.');
      }
    } else {
      const ok = await pushSub.disable();
      if (!ok) toast.error('Could not disable job alerts on this device.');
    }
  }

  async function handleSendTestPush() {
    setPushTestBusy(true);
    try {
      await pushSub.sendTest();
      toast.success('Test alert sent — check your lock screen.');
    } catch (e) {
      toast.error(e.message || 'Could not send a test alert.');
    } finally {
      setPushTestBusy(false);
    }
  }

  const isDirty = form && business && (
    form.name        !== (business.name        ?? '') ||
    form.owner_name  !== (business.owner_name  ?? '') ||
    normalizePhone(form.phone) !== (normalizePhone(business.phone) ?? null) ||
    form.email       !== (business.email       ?? '') ||
    form.address     !== (business.address     ?? '') ||
    form.city        !== (business.city        ?? '') ||
    form.postal_code !== (business.postal_code ?? '') ||
    form.hourly_rate !== (business.hourly_rate != null ? String(business.hourly_rate) : '') ||
    form.tax_enabled !== (business.tax_enabled ?? false) ||
    form.hst_number  !== (business.hst_number  ?? '') ||
    form.signature   !== (business.ai_profile?.signature ?? '') ||
    form.mileage_tracking !== (business.ai_profile?.mileage_tracking ?? false) ||
    form.mileage_rate_per_km !== (business.ai_profile?.mileage_rate_per_km != null ? String(business.ai_profile.mileage_rate_per_km) : '') ||
    form.worker_label !== (business.ai_profile?.worker_labels?.worker ?? '') ||
    form.staff_label !== (business.ai_profile?.worker_labels?.staff ?? '') ||
    form.revenue_goal_monthly !== (business.ai_profile?.revenue_goal_monthly != null ? String(business.ai_profile.revenue_goal_monthly) : '')
  );

  const inputStyle = {
    width: '100%', boxSizing: 'border-box',
    padding: '9px 11px', borderRadius: 'var(--r-input)',
    border: `1.5px solid ${T.cardBorder}`,
    fontSize: 13, color: T.ink,
    background: T.surface,
    fontFamily: 'var(--font-ui)',
  };

  const cardStyle = {
    marginBottom: 20,
    background: T.card,
    borderRadius: 'var(--r-card)',
    border: `1.5px solid ${T.cardBorder}`,
    padding: 16,
  };

  const labelStyle = {
    fontSize: 10, fontWeight: 700, color: T.inkMuted,
    textTransform: 'uppercase', display: 'block', marginBottom: 4,
  };

  if (bizLoading) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: T.inkMuted, fontSize: 13 }}>
      Loading…
    </div>
  );

  if (!form) return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 32, textAlign: 'center', gap: 12 }}>
      <div style={{ fontSize: 32 }}>⚠️</div>
      <div style={{ fontSize: 15, fontWeight: 700, color: T.ink }}>Account not fully set up</div>
      <div style={{ fontSize: 13, color: T.inkMuted, maxWidth: 280 }}>
        This account isn't linked to a business. Ask your admin to provision it via the Admin panel.
      </div>
      {bizError && <div style={{ fontSize: 11, color: T.errorFg, marginTop: 8 }}>Contact support if this persists.</div>}
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: T.bg, color: T.ink }}>
      {/* Hero */}
      <div style={{
        background: T.hero,
        borderBottom: mode === 'dark' ? '3px solid #FC4693' : 'none',
        padding: '13px 15px 15px',
        position: 'relative',
        overflow: 'hidden',
      }}>
        <div style={{ position: 'absolute', top: -60, right: -40, width: 180, height: 180, borderRadius: '50%', background: `radial-gradient(circle,${T.pinkGlow} 0%,transparent 70%)`, pointerEvents: 'none' }} />
        <h2 style={{ fontFamily: T.serif, fontSize: 24, margin: 0, color: mode === 'dark' ? 'white' : T.ink, position: 'relative' }}>
          Settings
        </h2>
      </div>

      {/* Scroll area */}
      <div className="sm-scroll" style={{ flex: 1, overflowY: 'auto', padding: '16px 14px' }}>

        {isDirty && (
          <div style={{
            background: T.pinkTint, border: `1px solid ${T.cardBorder}`,
            borderRadius: 8, padding: '8px 12px', marginBottom: 12,
            fontSize: 12, fontWeight: 600, color: T.pink,
            display: 'flex', alignItems: 'center', gap: 6,
          }}>
            <span style={{ fontSize: 8 }}>●</span> Unsaved changes
          </div>
        )}

        <SectionLabel style={{ color: T.secLabel, marginBottom: 4 }}>
          Preferences
        </SectionLabel>
        <div style={cardStyle}>
          <span style={{ fontSize: 14, fontWeight: 600, color: T.ink, display: 'block', marginBottom: 14 }}>Personal Profile</span>

          <div style={{ display: 'flex', gap: 16, alignItems: 'center', marginBottom: 20 }}>
            <button
              type="button"
              onClick={handleAvatarClick}
              aria-label="Change avatar photo"
              style={{
                width: 64, height: 64, borderRadius: '50%',
                background: T.surface, border: `2px solid ${T.cardBorder}`,
                cursor: 'pointer', overflow: 'hidden',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                position: 'relative', flexShrink: 0, padding: 0,
              }}
            >
              {avatarUrl ? <img src={avatarUrl} style={{ width: '100%', height: '100%', objectFit: 'cover' }} alt="Avatar" /> : <span style={{ fontSize: 24 }}>👤</span>}
              <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: 'rgba(0,0,0,0.45)', color: 'white', fontSize: 9, fontWeight: 700, textAlign: 'center', padding: '3px 0', letterSpacing: '0.5px' }}>EDIT</div>
            </button>
            <input type="file" ref={fileInputRef} onChange={handleFileChange} style={{ display: 'none' }} accept="image/*" aria-label="Avatar upload" />

            <div style={{ flex: 1 }}>
              <label style={labelStyle}>Full Name</label>
              <input className="sm-input" value={form.owner_name} onChange={e => setForm({...form, owner_name: e.target.value})} style={inputStyle} />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <label style={labelStyle}>Business Name</label>
              <input className="sm-input" value={form.name} onChange={e => setForm({...form, name: e.target.value})} style={inputStyle} />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div>
                <label style={labelStyle}>Phone</label>
                <input className="sm-input" type="tel" value={form.phone} onChange={e => setForm({...form, phone: e.target.value})} placeholder="(555) 555-5555" style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Email</label>
                <input className="sm-input" value={form.email} onChange={e => setForm({...form, email: e.target.value})} style={inputStyle} />
              </div>
            </div>

            <div>
              <label style={labelStyle}>Address</label>
              <input className="sm-input" value={form.address} onChange={e => setForm({...form, address: e.target.value})} placeholder="Street address" style={inputStyle} />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div>
                <label style={labelStyle}>City</label>
                <input className="sm-input" value={form.city} onChange={e => setForm({...form, city: e.target.value})} style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Postal Code</label>
                <input className="sm-input" value={form.postal_code} onChange={e => setForm({...form, postal_code: e.target.value})} placeholder="A1A 1A1" style={inputStyle} />
              </div>
            </div>

            <div>
              <label style={labelStyle}>Base Hourly Rate ($)</label>
              <input className="sm-input" type="number" value={form.hourly_rate} onChange={e => setForm({...form, hourly_rate: e.target.value})} onFocus={e => e.target.select()} style={inputStyle} />
            </div>

            <div style={{ borderTop: `1px solid ${T.cardBorder}`, marginTop: 4, paddingTop: 14 }}>
              <label style={labelStyle}>Your personality in words</label>
              <input
                className="sm-input"
                value={form.signature}
                onChange={e => setForm({...form, signature: e.target.value})}
                placeholder="e.g. Warm and organized, calm under pressure"
                style={inputStyle}
              />
              <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 4 }}>How AI describes your style in messages and briefings</div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0', borderTop: `1px solid ${T.cardBorder}`, marginTop: 4 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Tax Calculation</div>
                <div style={{ fontSize: 10, color: T.inkMuted }}>Automatically add 13% HST to invoices</div>
              </div>
              <ToggleSwitch
                checked={form.tax_enabled}
                onChange={v => setForm({...form, tax_enabled: v})}
                pink={T.pink}
                inkMuted={T.inkMuted}
              />
            </div>
            {form.tax_enabled && (
              <div>
                <label style={labelStyle}>HST Registration #</label>
                <input className="sm-input" value={form.hst_number} onChange={e => setForm({...form, hst_number: e.target.value})} placeholder="123456789 RT0001" style={inputStyle} />
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0', borderTop: `1px solid ${T.cardBorder}`, marginTop: 4 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Mileage Tracking</div>
                <div style={{ fontSize: 10, color: T.inkMuted }}>Log km driven per job for CRA deductions</div>
              </div>
              <ToggleSwitch
                checked={form.mileage_tracking}
                onChange={v => setForm({...form, mileage_tracking: v})}
                pink={T.pink}
                inkMuted={T.inkMuted}
              />
            </div>
            {form.mileage_tracking && (
              <div>
                <label style={labelStyle}>CRA rate ($/km)</label>
                <input
                  className="sm-input"
                  type="number"
                  step="0.01"
                  value={form.mileage_rate_per_km}
                  placeholder="0.00"
                  onChange={e => setForm({...form, mileage_rate_per_km: e.target.value})}
                  onFocus={e => e.target.select()}
                  style={inputStyle}
                />
                <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 4 }}>Leave blank to use the 2024 CRA rate: $0.70/km (first 5,000 km)</div>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0', borderTop: `1px solid ${T.cardBorder}`, marginTop: 4 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Dark mode</div>
                <div style={{ fontSize: 10, color: T.inkMuted }}>Switch between light and dark theme</div>
              </div>
              <ToggleSwitch
                checked={mode === 'dark'}
                onChange={toggleMode}
                pink={T.pink}
                inkMuted={T.inkMuted}
              />
            </div>
          </div>
        </div>

        {/* Job alerts (lockscreen push). Hidden for super-admin accounts —
            push_subscriptions' RLS requires a business scope Joel's unlinked
            admin row doesn't have; QA via the Bright Path owner account. */}
        {profile?.role !== 'admin' && (
          <>
            <SectionLabel>Job alerts</SectionLabel>
            <div style={cardStyle}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 0' }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Job alerts on this phone</div>
                  <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 2 }}>
                    {typeof Notification === 'undefined'
                      ? "Not supported in this browser."
                      : pushSub.permission === 'denied'
                        ? "Blocked for this app in your phone's settings."
                        : 'A nudge when it\'s time to leave, and before each job wraps up.'}
                  </div>
                </div>
                {typeof Notification !== 'undefined' && pushSub.permission !== 'denied' && (
                  <ToggleSwitch
                    checked={pushSub.subscribed}
                    onChange={handleTogglePushDevice}
                    pink={T.pink}
                    inkMuted={T.inkMuted}
                  />
                )}
              </div>
              {pushSub.subscribed && (
                <button
                  type="button"
                  onClick={handleSendTestPush}
                  disabled={pushTestBusy}
                  style={{
                    width: '100%', marginTop: 10, padding: '10px 12px',
                    borderRadius: 'var(--r-input)', border: `1.5px solid ${T.cardBorder}`,
                    background: T.card, color: T.ink, fontSize: 12, fontWeight: 700,
                    cursor: pushTestBusy ? 'default' : 'pointer', opacity: pushTestBusy ? 0.6 : 1,
                    minHeight: 44,
                  }}
                >
                  {pushTestBusy ? 'Sending…' : 'Send me a test'}
                </button>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0 4px', borderTop: `1px solid ${T.cardBorder}`, marginTop: 12 }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Job alerts for this business</div>
                  <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 2 }}>Master switch — turn off to stop all leave-time and wrap-up alerts.</div>
                </div>
                <ToggleSwitch
                  checked={business?.push_alerts_enabled ?? true}
                  onChange={handleTogglePushAlertsEnabled}
                  pink={T.pink}
                  inkMuted={T.inkMuted}
                />
              </div>
              {pushBizBusy && <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 4 }}>Saving…</div>}
            </div>
          </>
        )}

        <SectionLabel>Integrations</SectionLabel>
        <div style={{ ...cardStyle, borderColor: gcalExpired ? T.amberFg : T.cardBorder }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ width: 32, height: 32, borderRadius: 8, background: T.surface, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18 }}>📅</div>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Google Calendar</div>
                <div style={{ fontSize: 10, fontWeight: 600, color: gcalExpired ? T.amberFg : gcalOn ? T.greenFg : T.inkMuted }}>
                  {gcalExpired ? '⚠ Token expired — reconnect below' : gcalOn ? 'Connected' : 'Not connected'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleConnectGoogle}
              disabled={!gcalBusinessId || gcalBusy}
              style={{
                background: gcalExpired ? T.amberFg : 'transparent',
                border: `1.5px solid ${gcalExpired ? T.amberFg : T.cardBorder}`,
                borderRadius: 8, padding: '6px 12px',
                fontSize: 11, fontWeight: 700,
                color: gcalExpired ? 'white' : T.pink,
                cursor: !gcalBusinessId || gcalBusy ? 'default' : 'pointer',
                opacity: !gcalBusinessId || gcalBusy ? 0.6 : 1,
              }}
            >
              {gcalBusy ? 'Opening…' : gcalOn ? 'Reconnect' : 'Connect'}
            </button>
          </div>
          {gcalExpired && (
            <div style={{ marginTop: 10, padding: '8px 10px', background: 'rgba(245,158,11,0.08)', borderRadius: 8, fontSize: 11, color: '#92400E', lineHeight: 1.5 }}>
              Calendar sync has stopped working. Tap Reconnect to restore it — your jobs won't sync until then.
            </div>
          )}
          {/* iPhone home-screen app: Google may open in a separate browser view without this app's cookie. */}
          {isStandalonePwa() && (
            <div style={{ marginTop: 8, fontSize: 11, color: T.inkMuted, lineHeight: 1.5 }}>
              If connecting doesn't finish here, open {window.location.host} in Safari, sign in, and connect from Settings there.
            </div>
          )}
        </div>

        <SectionLabel>Team</SectionLabel>
        <div style={cardStyle}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ width: 32, height: 32, borderRadius: 8, background: T.surface, border: `1.5px solid ${T.cardBorder}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16 }}>👥</div>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>Workers</div>
                <div style={{ fontSize: 10, color: T.inkMuted }}>Manage who you assign to jobs</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowWorkers(true)}
              style={{ background: 'transparent', border: `1.5px solid ${T.cardBorder}`, borderRadius: 8, padding: '6px 12px', fontSize: 11, fontWeight: 700, color: T.pink, cursor: 'pointer' }}
            >
              Manage
            </button>
          </div>
        </div>

        <SectionLabel>Branding &amp; Goals</SectionLabel>
        <div style={cardStyle}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <span style={{ fontSize: 14, fontWeight: 600, color: T.ink, display: 'block', marginBottom: 4 }}>Team labels</span>
              <div style={{ fontSize: 11, color: T.inkMuted, marginBottom: 10 }}>How your helpers are called in the app</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label style={labelStyle}>Worker label</label>
                  <input className="sm-input" value={form.worker_label} onChange={e => setForm({...form, worker_label: e.target.value})} style={inputStyle} />
                </div>
                <div>
                  <label style={labelStyle}>Staff label</label>
                  <input className="sm-input" value={form.staff_label} onChange={e => setForm({...form, staff_label: e.target.value})} style={inputStyle} />
                </div>
              </div>
            </div>
            <div style={{ borderTop: `1px solid ${T.cardBorder}`, paddingTop: 12 }}>
              <label style={labelStyle}>Monthly revenue goal ($)</label>
              <input
                className="sm-input"
                type="number"
                value={form.revenue_goal_monthly}
                onChange={e => setForm({...form, revenue_goal_monthly: e.target.value})}
                onFocus={e => e.target.select()}
                placeholder="e.g. 5000"
                style={inputStyle}
              />
              <div style={{ fontSize: 10, color: T.inkMuted, marginTop: 4 }}>Shows a progress ring on your home screen</div>
            </div>
          </div>
        </div>

        <SectionLabel>Security</SectionLabel>
        <div style={cardStyle}>
          <div style={{ fontSize: 14, fontWeight: 600, color: T.ink, marginBottom: 14 }}>Password</div>

          <form onSubmit={handleUpdatePassword} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ position: 'relative' }}>
              <label style={labelStyle}>New password</label>
              <input className="sm-input" type={showPw ? 'text' : 'password'} value={pw} onChange={e => setPw(e.target.value)} placeholder="Min 8 characters" style={{ ...inputStyle, paddingRight: 44 }} />
              <ToggleBtn show={showPw} onToggle={() => setShowPw(!showPw)} />
            </div>
            {pwError && <div style={{ fontSize: 11, color: '#FC4693' }}>{pwError}</div>}
            {!pw && !pwBusy && (
              <div style={{ fontSize: 10.5, color: T.inkMuted, marginTop: -6 }}>Enter a new password to continue</div>
            )}
            <button type="submit" disabled={pwBusy || !pw} style={{ width: '100%', padding: '10px', borderRadius: 10, background: pwBusy || !pw ? T.surface : T.pink, color: pwBusy || !pw ? T.inkMuted : 'white', border: 'none', fontWeight: 700, fontSize: 12, cursor: pwBusy || !pw ? 'default' : 'pointer' }}>
              {pwBusy ? 'Updating...' : 'Update password'}
            </button>
          </form>
        </div>

        {/* Sign Out — account-level, separate from security */}
        <div style={{ marginBottom: 20 }}>
          <button
            type="button"
            onClick={handleSignOut}
            style={{ width: '100%', background: 'transparent', border: `1.5px solid ${T.cardBorder}`, color: T.inkMuted, padding: '10px', borderRadius: 10, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
          >
            Sign out
          </button>
        </div>

        {/* Danger zone */}
        <div style={{ borderTop: `2px solid ${T.redBorder}`, paddingTop: 16, paddingBottom: 40 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={T.errorFg} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <span style={{ fontSize: 9, fontWeight: 800, color: T.errorFg, textTransform: 'uppercase', letterSpacing: '1px' }}>Danger zone</span>
          </div>
          <div style={{
            background: T.redBg,
            borderRadius: 'var(--r-card)',
            border: `1.5px solid ${T.redBorder}`,
            padding: 16,
          }}>
            {resetConfirm ? (
              <div>
                <div style={{ fontSize: 13, fontWeight: 700, color: T.errorFg, marginBottom: 6 }}>Delete everything?</div>
                <div style={{ fontSize: 12, color: T.inkMid, marginBottom: 14 }}>
                  This permanently deletes all clients, jobs, and expenses. It cannot be undone.
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    onClick={() => setResetConfirm(false)}
                    style={{ flex: 1, padding: '10px', borderRadius: 10, background: T.card, border: `1.5px solid ${T.cardBorder}`, color: T.inkMuted, fontWeight: 700, fontSize: 12, cursor: 'pointer' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleResetData}
                    disabled={busy}
                    style={{ flex: 1, padding: '10px', borderRadius: 10, background: T.errorFg, color: 'white', border: 'none', fontWeight: 700, fontSize: 12, cursor: busy ? 'default' : 'pointer' }}
                  >
                    {busy ? 'Deleting...' : 'Yes, delete everything'}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  onClick={() => setResetConfirm(true)}
                  style={{ width: '100%', background: 'transparent', border: `1.5px solid ${T.errorFg}`, color: T.errorFg, padding: '12px', borderRadius: 10, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                >
                  Reset all data
                </button>
                <div style={{ marginTop: 8, fontSize: 10, color: T.inkMuted, textAlign: 'center' }}>
                  Permanently deletes all clients, jobs, and expenses.
                </div>
              </div>
            )}
          </div>
        </div>
        {isKeyboardFocused > 0 && <div style={{ height: isKeyboardFocused }} aria-hidden="true" />}
      </div>

      {/* Persistent save footer */}
      <div style={{
        padding: '10px 14px 8px',
        borderTop: `1.5px solid ${T.cardBorder}`,
        background: T.card,
      }}>
        {error && <div style={{ marginBottom: 8, textAlign: 'center', color: '#FC4693', fontSize: 12, fontWeight: 600 }}>{error}</div>}
        <button
          type="button"
          onClick={handleSave}
          disabled={busy || !isDirty}
          style={{
            width: '100%', padding: '14px', borderRadius: 12,
            background: busy || !isDirty ? T.surface : T.pink,
            color: busy || !isDirty ? T.inkMuted : 'white',
            border: 'none', fontWeight: 700, fontSize: 14,
            cursor: busy || !isDirty ? 'default' : 'pointer',
            boxShadow: !isDirty || busy ? 'none' : '0 4px 12px rgba(233,30,106,0.3)',
          }}
        >
          {busy ? 'Saving...' : isDirty ? 'Save settings' : 'No changes'}
        </button>
      </div>

      <WorkerCatalogSheet isOpen={showWorkers} onClose={() => setShowWorkers(false)} />
    </div>
  );
}

// FK-safe deletion order: leaf tables first so no constraint violations
const RESET_TABLES = [
  'audit_log',
  'communication_log',
  'notification_log',
  'payments',
  'invoice_jobs',
  'invoices',
  'jobs',
  'job_templates',
  'template_schedule',
  'clients',
  'expense_log',
  'workers',
];
