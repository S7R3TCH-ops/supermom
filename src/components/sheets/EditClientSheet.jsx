import { scrollMainToTop } from '../../lib/scrollTop';
import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAppTheme } from '../../context/AppThemeContext';
import { fetchClientById, updateClient, softDeleteClient } from '../../data/clientsRepo';
import { notifyDataChanged } from '../../data/useData';
import { useToast } from '../../context/ToastContext';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackClose } from '../../hooks/useBackClose';
import { useKeyboardFocus } from '../../hooks/useKeyboardFocus';
import { RECURRENCE } from '../../data/services';
import GrabBar from '../ui/GrabBar';
import CompanyToggleFields from '../ui/CompanyToggleFields';
import { normalizeSavedLocations } from '../../lib/serviceLocation';
import { normalizeLocationPhone } from '../../lib/serviceLocationPhone';
import { normalizePhone, formatPhone } from '../../lib/phone';
import { triggerHaptic } from '../../lib/haptics';

const STATUS_OPTIONS = [
  { value: 'active',   label: 'Active' },
  { value: 'lead',     label: 'Lead' },
  { value: 'inactive', label: 'Inactive' },
  { value: 'archived', label: 'Archived' },
];

// Tags managed by other fields — keep out of the free-text editor
const SYSTEM_TAGS = ['Lead', 'VIP ★', '⚠ Overdue'];

export default function EditClientSheet({ clientId, onClose }) {
  const { T, mode } = useAppTheme();
  const toast = useToast();
  const navigate = useNavigate();
  const isKeyboardFocused = useKeyboardFocus();
  const sheetRef = useRef(null);
  useFocusTrap(sheetRef, true, onClose);
  useBackClose(true, onClose);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [err, setErr] = useState('');

  const [isCompany, setIsCompany] = useState(false);
  const [company, setCompany] = useState('');
  const [unit, setUnit] = useState('');
  // What the row had when loaded: the columns are only written when they changed or are in use,
  // so editing an ordinary client sends exactly the fields it always did.
  const [orig, setOrig] = useState({ company: '', unit: '' });
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [status, setStatus] = useState('active');
  const [vip, setVip] = useState(false);
  const [recurrence, setRecurrence] = useState(null);
  const [tags, setTags] = useState([]);
  const [tagInput, setTagInput] = useState('');
  const [notes, setNotes] = useState('');
  const [prefs, setPrefs] = useState('');
  const [access, setAccess] = useState('');
  const [comms, setComms] = useState('');
  const [personal, setPersonal] = useState('');
  const [rawAiContext, setRawAiContext] = useState({});
  // Saved service locations (v0.13.126): extra places this client is served at.
  const [places, setPlaces] = useState([]);
  const [origPlaces, setOrigPlaces] = useState('[]');

  useEffect(() => {
    fetchClientById(clientId)
      .then(raw => {
        if (!raw) return;
        setCompany(raw.company_name || '');
        setIsCompany(!!(raw.company_name || '').trim());
        setUnit(raw.unit_number || '');
        setOrig({ company: (raw.company_name || '').trim(), unit: (raw.unit_number || '').trim() });
        // A company saved without a contact has first_name = company name: don't show it as a contact.
        setFirst(raw.company_name && raw.first_name === raw.company_name ? '' : (raw.first_name || ''));
        setLast(raw.last_name || '');
        setPhone(formatPhone(raw.phone));
        setEmail(raw.email || '');
        setStreet(raw.street || '');
        setCity(raw.city || '');
        setPostalCode(raw.postal_code || '');
        setStatus(raw.status || 'active');
        setVip(!!raw.ai_context?.vip);
        setRecurrence(raw.ai_context?.recurrence || null);
        setTags(Array.isArray(raw.tags) ? raw.tags.filter(t => !SYSTEM_TAGS.includes(t)) : []);
        setNotes(raw.notes || '');
        setPrefs(raw.ai_context?.prefs || '');
        setAccess(raw.ai_context?.access || '');
        setComms(raw.ai_context?.comms || '');
        setPersonal(raw.ai_context?.personal || '');
        setRawAiContext(raw.ai_context || {});
        const saved = normalizeSavedLocations(raw.service_locations);
        setPlaces(saved);
        setOrigPlaces(JSON.stringify(saved));
      })
      .catch(e => setErr(e.message))
      .finally(() => setLoading(false));
  }, [clientId]);

  function addTag() {
    const t = tagInput.trim();
    if (!t || tags.includes(t) || SYSTEM_TAGS.includes(t)) return;
    setTags(prev => [...prev, t]);
    setTagInput('');
  }

  function removeTag(t) {
    setTags(prev => prev.filter(x => x !== t));
  }

  async function handleSave() {
    if (isCompany ? !company.trim() : !first.trim()) { setErr(isCompany ? 'Company name is required' : 'First name is required'); return; }
    setBusy(true); setErr('');
    // Saved places keep their on-site phone as E.164, like every other phone in the app.
    const savedPlacesForSave = normalizeSavedLocations(places.map(normalizeLocationPhone));
    try {
      await updateClient(clientId, {
        first_name: first.trim(),
        last_name: last.trim() || null,
        ...((isCompany || orig.company) ? { company_name: isCompany ? company.trim() : null } : {}),
        ...((unit.trim() || orig.unit) ? { unit_number: unit.trim() || null } : {}),
        phone: normalizePhone(phone),
        email: email.trim() || null,
        street: street.trim() || null,
        city: city.trim() || null,
        postal_code: postalCode.trim().toUpperCase() || null,
        // Only sent when changed, so an unrelated client edit never touches the column.
        ...(JSON.stringify(savedPlacesForSave) !== origPlaces ? { service_locations: savedPlacesForSave } : {}),
        status,
        notes: notes.trim() || null,
        tags,
        ai_context: {
          ...rawAiContext,
          vip,
          recurrence,
          prefs: prefs.trim() || null,
          access: access.trim() || null,
          comms: comms.trim() || null,
          personal: personal.trim() || null,
        },
      });
      notifyDataChanged();
      toast.success('Client updated!');
      scrollMainToTop();
      onClose();
    } catch (e) {
      const msg = e.message || String(e);
      setErr(msg);
      toast.error(msg);
      setBusy(false);
    }
  }

  async function handleDelete() {
    triggerHaptic('error');
    setBusy(true);
    try {
      await softDeleteClient(clientId);
      notifyDataChanged();
      toast.success('Client deleted');
      scrollMainToTop();
      onClose();
      navigate('/clients');
    } catch (e) {
      const msg = e.message || String(e);
      toast.error(msg);
      setBusy(false);
    }
  }

  const inputBg = mode === 'dark' ? 'rgba(255,255,255,0.05)' : '#fff';
  const inputStyle = {
    width: '100%', background: inputBg, color: T.ink,
    border: `1.5px solid ${T.cardBorder}`, borderRadius: 12,
    padding: '10px 11px', fontFamily: T.font, fontSize: 13, fontWeight: 500,
  };
  const labelStyle = {
    fontFamily: T.font, fontSize: 9, fontWeight: 700, letterSpacing: '0.5px',
    textTransform: 'uppercase', color: T.inkMuted, marginBottom: 4, display: 'block',
  };

  return (
    <div
      ref={sheetRef}
      role="dialog"
      aria-modal="true"
      aria-label="Edit client"
      style={{
        position: 'fixed', inset: 0, zIndex: 60,
        display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
        background: 'rgba(4,1,12,0.62)',
      }}
    >
      <div onClick={onClose} style={{ flex: 1, minHeight: 40 }} />
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: T.bg, color: T.ink,
          borderRadius: '24px 24px 0 0',
          boxShadow: '0 -10px 40px rgba(0,0,0,0.38)',
          maxHeight: 'calc(var(--app-height, 100dvh) * 0.96)', display: 'flex', flexDirection: 'column',
          border: `1px solid ${T.cardBorder}`, borderBottom: 'none',
          }}
          >
          <GrabBar onDismiss={onClose} />

          {/* Header */}
          <div style={{ padding: '6px 18px 14px', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontFamily: T.font, fontSize: 9.5, fontWeight: 700, letterSpacing: '1.1px', textTransform: 'uppercase', color: '#FF78B0' }}>✦ Edit client</div>
            <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, letterSpacing: '-0.4px', color: T.ink, marginTop: 2 }}>
              {first || '…'}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{
              width: 44, height: 44, borderRadius: 12,
              background: 'transparent',
              color: T.inkSub, cursor: 'pointer', padding: 0,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              marginRight: -12, marginTop: -6,
            }}
          >
            <div style={{
              width: 30, height: 30, borderRadius: 9,
              background: mode === 'dark' ? 'rgba(255,255,255,0.07)' : T.pinkTint,
              border: `1px solid ${T.cardBorder}`,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </div>
          </button>
        </div>

        {loading ? (
          <div style={{ padding: 32, textAlign: 'center', color: T.inkMuted, fontFamily: T.font, fontSize: 13 }}>Loading…</div>
        ) : (
          <div
            className="sm-scroll-sheet"
            style={{
              flex: 1, overflowY: 'auto',
              padding: '0 18px 14px',
              display: 'flex', flexDirection: 'column', gap: 10,
            }}
          >
            <CompanyToggleFields
              T={T} mode={mode} idPrefix="ec" on={isCompany} onToggle={setIsCompany}
              company={company} onCompany={setCompany} inputStyle={inputStyle} labelStyle={labelStyle}
            />
            {/* Name (the contact person, for a company) */}
            <div style={{ display: 'flex', gap: 8 }}>
              <div style={{ flex: 1 }}>
                <label style={labelStyle}>{isCompany ? 'Contact first name' : 'First name *'}</label>
                <input className="sm-input" style={inputStyle} value={first} onChange={e => setFirst(e.target.value)} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={labelStyle}>{isCompany ? 'Contact last name' : 'Last name'}</label>
                <input className="sm-input" style={inputStyle} value={last} onChange={e => setLast(e.target.value)} />
              </div>
            </div>

            <div>
              <label style={labelStyle}>Phone</label>
              <input className="sm-input" style={inputStyle} type="tel" value={phone} onChange={e => setPhone(e.target.value)} placeholder="(555) 555-5555" />
            </div>
            <div>
              <label style={labelStyle}>Email</label>
              <input className="sm-input" style={inputStyle} type="email" value={email} onChange={e => setEmail(e.target.value)} />
            </div>
            <div>
              <label style={labelStyle}>Street</label>
              <input className="sm-input" style={inputStyle} value={street} onChange={e => setStreet(e.target.value)} placeholder="Street address" />
            </div>
            <div>
              <label style={labelStyle}>Unit / apt</label>
              <input className="sm-input" style={inputStyle} value={unit} onChange={e => setUnit(e.target.value)} placeholder="e.g. 4 or Suite 200" />
            </div>
            <div>
              <label style={labelStyle}>City</label>
              <input className="sm-input" style={inputStyle} value={city} onChange={e => setCity(e.target.value)} />
            </div>
            <div>
              <label style={labelStyle}>Postal code</label>
              <input className="sm-input" style={inputStyle} value={postalCode} onChange={e => setPostalCode(e.target.value)} placeholder="A1A 1A1" />
            </div>

            {/* Other places we serve this client (service locations) */}
            <div style={{ gridColumn: '1 / -1' }}>
              <label style={labelStyle}>Other service locations</label>
              <div style={{ fontSize: 11, color: T.inkMuted, marginBottom: 8 }}>
                Places other than the address above, each with an optional on-site contact. Pick one when booking a job.
              </div>
              {places.map((pl, i) => {
                const upd = (k, v) => setPlaces(list => list.map((x, j) => j === i ? { ...x, [k]: v } : x));
                return (
                  <div key={pl.id || i} style={{ border: `1px solid ${T.cardBorder}`, borderRadius: 10, padding: 10, marginBottom: 8, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <input className="sm-input" style={{ ...inputStyle, gridColumn: '1 / -1' }} value={pl.label || ''} onChange={e => upd('label', e.target.value)} placeholder="Name, e.g. Mom's house" aria-label="Location name" />
                    <input className="sm-input" style={{ ...inputStyle, gridColumn: '1 / -1' }} value={pl.street || ''} onChange={e => upd('street', e.target.value)} placeholder="Street address" aria-label="Location street" />
                    <input className="sm-input" style={inputStyle} value={pl.unit || ''} onChange={e => upd('unit', e.target.value)} placeholder="Unit / apt" aria-label="Location unit" />
                    <input className="sm-input" style={inputStyle} value={pl.city || ''} onChange={e => upd('city', e.target.value)} placeholder="City" aria-label="Location city" />
                    <input className="sm-input" style={inputStyle} value={pl.province || ''} onChange={e => upd('province', e.target.value)} placeholder="Province" aria-label="Location province" />
                    <input className="sm-input" style={inputStyle} value={pl.postal_code || ''} onChange={e => upd('postal_code', e.target.value)} placeholder="Postal code" aria-label="Location postal code" />
                    <input className="sm-input" style={inputStyle} value={pl.contact_name || ''} onChange={e => upd('contact_name', e.target.value)} placeholder="On-site contact" aria-label="Location contact name" />
                    <input className="sm-input" style={inputStyle} type="tel" value={/^\+1\d{10}$/.test(pl.contact_phone || '') ? formatPhone(pl.contact_phone) : (pl.contact_phone || '')} onChange={e => upd('contact_phone', e.target.value)} placeholder="Contact phone" aria-label="Location contact phone" />
                    <button type="button" aria-label={`Remove ${pl.label || pl.street || 'this location'}`} onClick={() => setPlaces(list => list.filter((_, j) => j !== i))}
                      style={{ gridColumn: '1 / -1', background: 'none', border: 'none', color: T.inkMuted, fontSize: 13, cursor: 'pointer', textAlign: 'left', padding: '2px 0', minHeight: 44, fontFamily: T.font }}>
                      Remove this location
                    </button>
                  </div>
                );
              })}
              <button type="button" onClick={() => setPlaces(list => [...list, { id: crypto.randomUUID(), label: '', street: '', city: '', province: '', postal_code: '' }])}
                style={{ background: 'none', border: 'none', color: T.pink, fontSize: 13, fontWeight: 600, cursor: 'pointer', padding: '4px 0', minHeight: 44, fontFamily: T.font }}>
                + Add a location
              </button>
            </div>

            {/* Status */}
            <div>
              <label style={labelStyle}>Status</label>
              <select
                className="sm-input"
                value={status}
                onChange={e => setStatus(e.target.value)}
                style={{ ...inputStyle, width: '100%' }}
              >
                {STATUS_OPTIONS.map(s => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
            </div>

            {/* Recurrence */}
            <div>
              <div style={labelStyle}>Recurrence</div>
              <div style={{ display: 'flex', background: mode === 'dark' ? 'rgba(255,255,255,0.04)' : T.pinkTint, borderRadius: 10, padding: 3 }}>
                {RECURRENCE.map(r => {
                  const on = r.key === recurrence;
                  return (
                    <button
                      key={r.label}
                      type="button"
                      onClick={() => setRecurrence(r.key)}
                      style={{
                        flex: 1, padding: '8px 0', borderRadius: 8, border: 'none',
                        background: on ? '#FC4693' : 'transparent',
                        fontFamily: T.font, fontSize: 11, fontWeight: 600,
                        color: on ? 'white' : T.inkSub, cursor: 'pointer',
                        minHeight: 36,
                      }}
                    >{r.label}</button>
                  );
                })}
              </div>
            </div>

            {/* VIP */}
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontFamily: T.font, fontSize: 13, color: T.ink, padding: '4px 0' }}>
              <input type="checkbox" checked={vip} onChange={e => setVip(e.target.checked)} style={{ width: 20, height: 20 }} />
              Mark as VIP ★
            </label>

            {/* Tags */}
            <div>
              <div style={labelStyle}>Tags</div>
              {tags.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                  {tags.map(t => (
                    <span
                      key={t}
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: 5,
                        background: mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(233,30,106,0.08)',
                        border: `1px solid ${T.cardBorder}`,
                        borderRadius: 20, padding: '3px 10px',
                        fontFamily: T.font, fontSize: 11, color: T.ink,
                      }}
                    >
                      {t}
                      <button
                        type="button"
                        onClick={() => removeTag(t)}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px', color: T.inkMuted, lineHeight: 1, fontSize: 14, marginRight: -4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                        aria-label={`Remove tag ${t}`}
                      >×</button>
                    </span>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="sm-input"
                  style={{ ...inputStyle, flex: 1 }}
                  value={tagInput}
                  onChange={e => setTagInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } }}
                  placeholder="Add tag…"
                />
                <button
                  type="button"
                  onClick={addTag}
                  disabled={!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())}
                  style={{
                    padding: '0 16px', borderRadius: 12, border: 'none',
                    background: (!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) ? T.cardBorder : T.pink,
                    color: (!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) ? T.inkMuted : 'white',
                    fontFamily: T.font, fontSize: 12, fontWeight: 700,
                    cursor: (!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) ? 'default' : 'pointer',
                    minWidth: 60,
                  }}
                >Add</button>
              </div>
              {tagInput.trim() && (tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) && (
                <div style={{ fontSize: 11, color: T.inkMuted, marginTop: 4 }}>Already tagged.</div>
              )}
            </div>

            {/* Intel section */}
            <div style={{ borderTop: `1px solid ${T.cardBorder}`, paddingTop: 10, marginTop: 4 }}>
              <div style={{ fontFamily: T.font, fontSize: 9.5, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: '#FF78B0', marginBottom: 10 }}>✦ Intel</div>
              {[
                { label: 'Notes', value: notes, set: setNotes },
                { label: 'Preferences', value: prefs, set: setPrefs },
                { label: 'Access', value: access, set: setAccess },
                { label: 'Communication', value: comms, set: setComms },
                { label: 'Personal', value: personal, set: setPersonal },
              ].map(f => (
                <div key={f.label} style={{ marginBottom: 10 }}>
                  <label style={labelStyle}>{f.label}</label>
                  <textarea
                    className="sm-input"
                    value={f.value}
                    onChange={e => f.set(e.target.value)}
                    placeholder={`Enter ${f.label.toLowerCase()}…`}
                    rows={2}
                    style={{ ...inputStyle, minHeight: 44, resize: 'none' }}
                  />
                </div>
              ))}
            </div>

            {err && (
              <div style={{ padding: 10, borderRadius: 8, background: T.redBg, border: `1px solid ${T.redBorder}`, fontFamily: T.font, fontSize: 13, color: T.ink }}>{err}</div>
            )}

            <button
              type="button"
              onClick={handleSave}
              disabled={busy}
              style={{
                marginTop: 4, padding: '14px 16px', borderRadius: 12, border: 'none',
                background: T.pink, color: '#fff', fontFamily: T.font, fontSize: 14, fontWeight: 600,
                opacity: busy ? 0.5 : 1, cursor: busy ? 'not-allowed' : 'pointer',
                minHeight: 48,
              }}
            >{busy ? 'Saving…' : 'Save changes'}</button>

            {/* Delete zone */}
            <div style={{ borderTop: `1px solid ${T.cardBorder}`, paddingTop: 16, marginTop: 6, marginBottom: 14 }}>
              {!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  style={{
                    width: '100%', padding: '11px 0', borderRadius: 12,
                    background: 'transparent', border: `1.5px solid rgba(233,30,106,0.3)`,
                    color: '#FC4693', fontFamily: T.font, fontSize: 13, fontWeight: 600, cursor: 'pointer',
                    minHeight: 44,
                  }}
                >Delete client</button>
              ) : (
                <div style={{ background: mode === 'dark' ? 'rgba(233,30,106,0.12)' : 'rgba(233,30,106,0.07)', borderRadius: 12, padding: '12px 14px', border: '1px solid rgba(233,30,106,0.25)' }}>
                  <div style={{ fontFamily: T.font, fontSize: 13, fontWeight: 600, color: T.ink, marginBottom: 10 }}>
                    Delete {first}? This can't be undone. Jobs will be preserved.
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      style={{ flex: 1, minHeight: 44, borderRadius: 10, background: T.card, border: `1.5px solid ${T.cardBorder}`, color: T.inkSub, fontFamily: T.font, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
                    >Keep</button>
                    <button
                      type="button"
                      onClick={handleDelete}
                      disabled={busy}
                      style={{ flex: 1, minHeight: 44, borderRadius: 10, background: '#FC4693', border: 'none', color: 'white', fontFamily: T.font, fontSize: 13, fontWeight: 700, cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1 }}
                    >{busy ? 'Deleting…' : 'Yes, delete'}</button>
                  </div>
                </div>
              )}
            </div>

            <div style={{ height: isKeyboardFocused || 8 }} />
          </div>
        )}
      </div>
    </div>
  );
}
