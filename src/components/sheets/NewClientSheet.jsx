import { scrollMainToTop } from '../../lib/scrollTop';
import { useState, useRef } from 'react';
import { useAppTheme } from '../../context/AppThemeContext';
import { createClient } from '../../data/clientsRepo';
import { RECURRENCE } from '../../data/services';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackClose } from '../../hooks/useBackClose';
import { useKeyboardFocus } from '../../hooks/useKeyboardFocus';
import { useToast } from '../../context/ToastContext';
import { notifyDataChanged } from '../../data/useData';
import GrabBar from '../ui/GrabBar';
import CompanyToggleFields from '../ui/CompanyToggleFields';
import { normalizePhone } from '../../lib/phone';

const STATUS_OPTIONS = [
  { value: 'active',   label: 'Active' },
  { value: 'lead',     label: 'Lead' },
  { value: 'inactive', label: 'Inactive' },
  { value: 'archived', label: 'Archived' },
];

const SYSTEM_TAGS = ['Lead', 'VIP ★', '⚠ Overdue'];

export default function NewClientSheet({ onClose, onCreated }) {
  const { T, mode } = useAppTheme();
  const toast = useToast();
  const isKeyboardFocused = useKeyboardFocus();
  const sheetRef = useRef(null);
  const submittingRef = useRef(false);
  useFocusTrap(sheetRef, true, onClose);
  useBackClose(true, onClose);

  const [isCompany, setIsCompany] = useState(false);
  const [company, setCompany] = useState('');
  const [unit, setUnit] = useState('');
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
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const inputBg = mode === 'dark' ? 'rgba(255,255,255,0.05)' : '#fff';
  const input = {
    width: '100%', background: inputBg, color: T.ink,
    border: `1.5px solid ${T.cardBorder}`, borderRadius: 12,
    padding: '10px 11px', fontFamily: T.font, fontSize: 13, fontWeight: 500,
  };
  const label = { fontFamily: T.font, fontSize: 9, fontWeight: 700, letterSpacing: '0.5px', textTransform: 'uppercase', color: T.inkMuted, marginBottom: 4 };

  function addTag() {
    const t = tagInput.trim();
    if (!t || tags.includes(t) || SYSTEM_TAGS.includes(t)) return;
    setTags(prev => [...prev, t]);
    setTagInput('');
  }

  function removeTag(t) {
    setTags(prev => prev.filter(x => x !== t));
  }

  async function submit(e) {
    e.preventDefault();
    if (submittingRef.current) return;
    if (isCompany ? !company.trim() : !first.trim()) { setErr(isCompany ? 'Company name required' : 'First name required'); return; }
    submittingRef.current = true;
    setBusy(true); setErr('');
    try {
      const created = await createClient({
        first_name: first.trim(),
        last_name: last.trim() || null,
        // Only sent for companies / when filled, so ordinary clients write exactly what they did before.
        ...(isCompany ? { company_name: company.trim() } : {}),
        ...(unit.trim() ? { unit_number: unit.trim() } : {}),
        phone: normalizePhone(phone),
        email: email.trim() || null,
        street: street.trim() || null,
        city: city.trim() || null,
        province: 'ON',
        postal_code: postalCode.trim().toUpperCase() || null,
        status,
        notes: notes.trim() || null,
        tags,
        ai_context: {
          vip,
          recurrence,
          prefs: prefs.trim() || null,
          access: access.trim() || null,
          comms: comms.trim() || null,
          personal: personal.trim() || null,
        },
      });
      notifyDataChanged();
      toast.success(`${(isCompany ? company : first).trim()} added!`);
      scrollMainToTop();
      if (onCreated) onCreated(created);
      onClose();
    } catch (err) {
      console.error('[NewClientSheet] createClient failed:', err);
      const isKnown = err?.message?.includes('already exists') || err?.message?.includes('No active business');
      const msg = isKnown ? err.message : 'Something went wrong — please try again.';
      setErr(msg);
      toast.error(msg);
      submittingRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div ref={sheetRef} role="dialog" aria-modal="true" aria-label="Add new client" style={{
      position: 'fixed', inset: 0, zIndex: 60,
      display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
      background: 'rgba(4,1,12,0.62)',
    }}>
      <div onClick={onClose} style={{ flex: 1, minHeight: 40 }} />
      <div onClick={e => e.stopPropagation()} style={{
        background: T.bg, color: T.ink,
        borderRadius: '24px 24px 0 0',
        boxShadow: '0 -10px 40px rgba(0,0,0,0.38)',
        maxHeight: 'calc(var(--app-height, 100dvh) * 0.96)', display: 'flex', flexDirection: 'column',
        border: `1px solid ${T.cardBorder}`, borderBottom: 'none',
      }}>
        <GrabBar onDismiss={onClose} />
        <div style={{ padding: '10px 18px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontFamily: T.font, fontSize: 9.5, fontWeight: 700, letterSpacing: '1.1px', textTransform: 'uppercase', color: '#FF78B0' }}>✦ New Client</div>
            <div style={{ fontFamily: T.serif, fontSize: 20, fontWeight: 500, letterSpacing: '-0.4px', color: T.ink, marginTop: 2 }}>Add to roster</div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{
            width: 44, height: 44, borderRadius: 9,
            background: mode === 'dark' ? 'rgba(255,255,255,0.07)' : T.pinkTint,
            border: `1px solid ${T.cardBorder}`, color: T.inkSub, cursor: 'pointer', padding: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <form onSubmit={submit} className="sm-scroll-sheet" style={{
          flex: 1,
          overflowY: 'auto',
          padding: '0 18px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}>
          <CompanyToggleFields
            T={T} mode={mode} idPrefix="nc" on={isCompany} onToggle={setIsCompany}
            company={company} onCompany={setCompany} inputStyle={input} labelStyle={label}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <label htmlFor="nc-first" style={label}>{isCompany ? 'Contact first name' : 'First name *'}</label>
              <input id="nc-first" required={!isCompany} className="sm-input" style={input} value={first} onChange={e => setFirst(e.target.value)} />
            </div>
            <div style={{ flex: 1 }}>
              <label htmlFor="nc-last" style={label}>{isCompany ? 'Contact last name' : 'Last name'}</label>
              <input id="nc-last" className="sm-input" style={input} value={last} onChange={e => setLast(e.target.value)} />
            </div>
          </div>
          <div>
            <label htmlFor="nc-phone" style={label}>Phone</label>
            <input id="nc-phone" className="sm-input" style={input} type="tel" value={phone} onChange={e => setPhone(e.target.value)} placeholder="(555) 555-5555" />
          </div>
          <div>
            <label htmlFor="nc-email" style={label}>Email</label>
            <input id="nc-email" className="sm-input" style={input} type="email" value={email} onChange={e => setEmail(e.target.value)} />
          </div>
          <div>
            <label htmlFor="nc-street" style={label}>Street</label>
            <input id="nc-street" className="sm-input" style={input} value={street} onChange={e => setStreet(e.target.value)} placeholder="Street address" />
          </div>
          <div>
            <label htmlFor="nc-unit" style={label}>Unit / apt</label>
            <input id="nc-unit" className="sm-input" style={input} value={unit} onChange={e => setUnit(e.target.value)} placeholder="e.g. 4 or Suite 200" />
          </div>
          <div>
            <label htmlFor="nc-city" style={label}>City</label>
            <input id="nc-city" className="sm-input" style={input} value={city} onChange={e => setCity(e.target.value)} />
          </div>
          <div>
            <label htmlFor="nc-postal" style={label}>Postal code</label>
            <input id="nc-postal" className="sm-input" style={input} value={postalCode} onChange={e => setPostalCode(e.target.value)} placeholder="A1A 1A1" />
          </div>

          <div>
            <label htmlFor="nc-status" style={label}>Status</label>
            <select
              id="nc-status"
              value={status}
              onChange={e => setStatus(e.target.value)}
              className="sm-input"
              style={{ ...input, width: '100%' }}
            >
              {STATUS_OPTIONS.map(s => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </select>
          </div>

          <div>
            <div id="nc-recurrence-label" style={label}>Recurrence</div>
            <div role="group" aria-labelledby="nc-recurrence-label" style={{ display: 'flex', background: mode === 'dark' ? 'rgba(255,255,255,0.04)' : T.pinkTint, borderRadius: 10, padding: 3 }}>
              {RECURRENCE.map(r => {
                const on = r.key === recurrence;
                return (
                  <button type="button" key={r.label} role="radio" aria-checked={on} onClick={() => setRecurrence(r.key)} style={{
                    flex: 1, padding: '8px 0', borderRadius: 8, border: 'none',
                    background: on ? T.pink : 'transparent',
                    fontFamily: T.font, fontSize: 11, fontWeight: 600,
                    color: on ? 'white' : T.inkSub, cursor: 'pointer',
                  }}>{r.label}</button>
                );
              })}
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontFamily: T.font, fontSize: 12, color: T.ink }}>
            <input type="checkbox" checked={vip} onChange={e => setVip(e.target.checked)} style={{ width: 18, height: 18, cursor: 'pointer', accentColor: T.pink }} />
            Mark as VIP ★
          </label>

          <div>
            <div style={label}>Tags</div>
            {tags.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                {tags.map(t => (
                  <span
                    key={t}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 5,
                      background: mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(233,30,106,0.08)',
                      border: `1px solid ${T.cardBorder}`,
                      borderRadius: 20, padding: '3px 10px 3px 10px',
                      fontFamily: T.font, fontSize: 11, color: T.ink,
                    }}
                  >
                    {t}
                    <button
                      type="button"
                      onClick={() => removeTag(t)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: T.inkMuted, lineHeight: 1, fontSize: 13 }}
                    >×</button>
                  </span>
                ))}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="sm-input"
                style={{ ...input, flex: 1 }}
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
                  padding: '0 14px', borderRadius: 12, border: 'none',
                  background: (!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) ? T.cardBorder : T.pink,
                  color: (!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) ? T.inkMuted : 'white',
                  fontFamily: T.font, fontSize: 12, fontWeight: 700,
                  cursor: (!tagInput.trim() || tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) ? 'default' : 'pointer',
                }}
              >Add</button>
            </div>
            {tagInput.trim() && (tags.includes(tagInput.trim()) || SYSTEM_TAGS.includes(tagInput.trim())) && (
              <div style={{ fontSize: 11, color: T.inkMuted, marginTop: 4 }}>Already tagged.</div>
            )}
          </div>

          <div style={{ borderTop: `1px solid ${T.cardBorder}`, paddingTop: 10, marginTop: 4 }}>
            <div style={{ fontFamily: T.font, fontSize: 9.5, fontWeight: 700, letterSpacing: '1.1px', textTransform: 'uppercase', color: '#FF78B0', marginBottom: 10 }}>✦ Intel</div>
            {[
              { label: 'Notes', key: 'notes', value: notes, set: setNotes, placeholder: 'General notes about this client…' },
              { label: 'Preferences', key: 'prefs', value: prefs, set: setPrefs, placeholder: 'Likes, dislikes, special requests…' },
              { label: 'Access notes', key: 'access', value: access, set: setAccess, placeholder: 'How to enter, where to park, alarm code…' },
              { label: 'Communication style', key: 'comms', value: comms, set: setComms, placeholder: 'How they like to be contacted…' },
              { label: 'Personal details', key: 'personal', value: personal, set: setPersonal, placeholder: 'Family, pets, anything useful to remember…' },
            ].map(f => (
              <div key={f.key} style={{ marginBottom: 10 }}>
                <div style={label}>{f.label}</div>
                <textarea
                  value={f.value}
                  onChange={e => f.set(e.target.value)}
                  placeholder={f.placeholder}
                  rows={2}
                  className="sm-input"
                  style={{ ...input, minHeight: 44, resize: 'none' }}
                />
              </div>
            ))}
          </div>

          {err && (
            <div style={{ padding: 10, borderRadius: 8, background: T.redBg, border: `1px solid ${T.redBorder}`, font: `13px/1.3 ${T.font}`, color: T.ink }}>{err}</div>
          )}

          <button type="submit" disabled={busy} style={{
            marginTop: 4, padding: '14px 16px', borderRadius: 12, border: 'none',
            background: T.pink, color: '#fff', font: `600 14px/1 ${T.font}`,
            opacity: busy ? 0.5 : 1, cursor: busy ? 'not-allowed' : 'pointer',
          }}>{busy ? 'Saving…' : 'Save client'}</button>

          {isKeyboardFocused > 0 && <div style={{ height: isKeyboardFocused }} aria-hidden="true" />}
        </form>
      </div>
    </div>
  );
}
