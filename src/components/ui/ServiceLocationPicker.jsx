import { useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchClientById, updateClient } from '../../data/clientsRepo';
import { SectionLabel } from './typography';
import {
  hasServiceAddress, normalizeServiceLocation, normalizeSavedLocations, snapshotFromSaved,
  serviceLocationAddress, savedLocationLabel, contactAfterPick,
} from '../../lib/serviceLocation';
import { normalizePhone, formatPhone } from '../../lib/phone';
import { normalizeLocationPhone } from '../../lib/serviceLocationPhone';
import { streetLine } from '../../lib/address';

// "Where is the job?" + "Who's on site?" for a job (v0.13.126).
//   - Address: the client's own address (default), one of the client's saved places, or a
//     different address typed in. Stored on the job as a snapshot (jobs.service_location).
//   - On-site contact (name + phone): independent of the address, so it works for "client's
//     address, but a neighbour lets me in" too.
// Controlled: `value` is a location object or null; `onChange(next)` gets the object with
// possibly-empty strings. Callers store normalizeServiceLocation(value) (null when empty).
const sameAddress = (a, b) =>
  serviceLocationAddress(a) === serviceLocationAddress(b) && serviceLocationAddress(a) !== '';

export default function ServiceLocationPicker({ T, clientId, clientAddress = '', value, onChange, label = 'Service location' }) {
  const qc = useQueryClient();
  const { data: client } = useQuery({
    queryKey: ['client-service-locations', clientId],
    queryFn: () => fetchClientById(clientId),
    enabled: !!clientId,
    staleTime: 0,
  });
  const saved = normalizeSavedLocations(client?.service_locations);
  const uid = useId();
  // The chosen option lives in state (not derived from the field values), so the address inputs
  // do not vanish while she types and the select does not jump. '' = client's address,
  // 'custom' = a typed address, otherwise a saved place's id. A job that already has an address
  // starts on 'custom' and is upgraded to its saved place once the client's places have loaded.
  const [pickedMode, setMode] = useState(() => (hasServiceAddress(value) ? 'custom' : ''));
  const [touched, setTouched] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');

  // Fallback label for the default option when the caller did not pass the client's address.
  const ownAddress = clientAddress || (client
    ? [streetLine(client.street, client.unit_number), client.city, client.province, client.postal_code].filter(Boolean).join(', ')
    : '');
  const loc = value || {};
  const matchedSaved = hasServiceAddress(loc) ? saved.find(s => sameAddress(s, loc)) : null;

  // Derived, no effects: before she touches the picker, a job whose address is one of the client's
  // saved places shows that place (the list loads after mount). A saved-place choice no longer holds
  // once the caller clears the location (e.g. another client was picked).
  const upgraded = !touched && pickedMode === 'custom' && matchedSaved ? matchedSaved.id : pickedMode;
  const mode = upgraded && upgraded !== 'custom' && !hasServiceAddress(value) ? '' : upgraded;

  const set = (k, v) => { setTouched(true); onChange({ ...loc, [k]: v }); };
  const contact = { contact_name: loc.contact_name || '', contact_phone: loc.contact_phone || '' };

  function onPickMode(next) {
    setTouched(true);
    setSaveMsg('');
    const prevSaved = saved.find(x => x.id === mode) || null;
    const nextSaved = saved.find(x => x.id === next) || null;
    // A saved place's contact travels with it as a pair; a contact she typed herself stays.
    const nextContact = contactAfterPick(loc, prevSaved, nextSaved);
    setMode(next);
    if (next === '') { onChange({ ...nextContact }); return; }
    if (next === 'custom') {
      onChange({ ...nextContact, province: client?.province || '' });
      return;
    }
    const snap = snapshotFromSaved(nextSaved) || {};
    delete snap.contact_name; delete snap.contact_phone;
    onChange({ ...snap, ...nextContact });
  }

  async function saveToClient() {
    const snap = normalizeServiceLocation(normalizeLocationPhone(loc));
    if (!client || !snap || !hasServiceAddress(snap)) return; // never write from a client that has not loaded
    setSaveBusy(true); setSaveMsg('');
    try {
      // The cached client can be stale (another device, or the sheet open for a while): re-read the
      // places right before appending, and abort if that read fails rather than replace the list.
      let fresh;
      try { fresh = await fetchClientById(clientId); } catch { fresh = null; }
      if (!fresh) { setSaveMsg("Couldn't check this client's saved places, so nothing was saved. Try again."); return; }
      const current = normalizeSavedLocations(fresh.service_locations);
      if (current.some(x => sameAddress(x, snap))) {
        await qc.invalidateQueries({ queryKey: ['client-service-locations', clientId] });
        setSaveMsg('Already saved for this client');
        return;
      }
      await updateClient(clientId, { service_locations: [...current, { id: crypto.randomUUID(), ...snap }] });
      await qc.invalidateQueries({ queryKey: ['client-service-locations', clientId] });
      setSaveMsg('Saved to this client');
    } catch (e) {
      setSaveMsg(e.message || 'Could not save');
    } finally {
      setSaveBusy(false);
    }
  }

  const inputStyle = {
    background: T.card, border: `1.5px solid ${T.cardBorder}`, borderRadius: 8,
    padding: '9px 11px', color: T.ink, fontSize: 13, width: '100%', boxSizing: 'border-box',
    fontFamily: T.font,
  };
  const smallLabel = { display: 'block', fontSize: 10, fontWeight: 700, letterSpacing: '0.4px', textTransform: 'uppercase', color: T.inkMuted, marginBottom: 4 };
  const dupe = hasServiceAddress(loc) && saved.some(s => sameAddress(s, loc));
  const fid = (k) => `${uid}-${k}`;
  const field = (k, text, extra = {}) => (
    <div style={extra.wrap}>
      <label htmlFor={fid(k)} style={smallLabel}>{text}</label>
      <input id={fid(k)} style={inputStyle} value={loc[k] || ''} onChange={e => set(k, e.target.value)} placeholder={extra.placeholder} />
    </div>
  );

  return (
    <div>
      {label && <SectionLabel>{label}</SectionLabel>}
      <select
        aria-label="Service location"
        value={mode}
        onChange={e => onPickMode(e.target.value)}
        style={inputStyle}
      >
        <option value="">{ownAddress ? `Client's address (${ownAddress})` : "Client's address"}</option>
        {saved.map(s => (
          <option key={s.id} value={s.id}>{savedLocationLabel(s)}</option>
        ))}
        <option value="custom">A different address…</option>
      </select>

      {mode === 'custom' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 8 }}>
          {field('label', 'Name (optional)', { wrap: { gridColumn: '1 / -1' }, placeholder: "e.g. Mom's house" })}
          {field('street', 'Street', { wrap: { gridColumn: '1 / -1' }, placeholder: 'Street address' })}
          {field('unit', 'Unit / apt')}
          {field('city', 'City')}
          {field('province', 'Province')}
          {field('postal_code', 'Postal code', { placeholder: 'A1A 1A1' })}
          {clientId && ((hasServiceAddress(loc) && !dupe) || saveMsg) && (
            <div style={{ gridColumn: '1 / -1' }}>
              {hasServiceAddress(loc) && !dupe && (
                <button
                  type="button"
                  onClick={saveToClient}
                  disabled={saveBusy || !client}
                  style={{ background: 'none', border: 'none', color: T.pink, fontFamily: T.font, fontSize: 13, fontWeight: 600, cursor: saveBusy || !client ? 'not-allowed' : 'pointer', padding: '4px 0', minHeight: 44, opacity: !client ? 0.5 : 1 }}
                >
                  {saveBusy ? 'Saving…' : `+ Save this address to ${client?.first_name || 'this client'}'s places`}
                </button>
              )}
              {/* Outside the button's gate: saving makes the address a duplicate, which hides the button. */}
              {saveMsg && <div role="status" style={{ fontSize: 12, color: T.inkMuted }}>{saveMsg}</div>}
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
        <div>
          <label htmlFor={fid('cname')} style={smallLabel}>On-site contact</label>
          <input
            id={fid('cname')}
            style={inputStyle}
            value={contact.contact_name}
            onChange={e => set('contact_name', e.target.value)}
            placeholder="Name"
          />
        </div>
        <div>
          <label htmlFor={fid('cphone')} style={smallLabel}>Contact phone</label>
          <input
            id={fid('cphone')}
            style={inputStyle}
            type="tel"
            value={/^\+1\d{10}$/.test(contact.contact_phone) ? formatPhone(contact.contact_phone) : contact.contact_phone}
            onChange={e => set('contact_phone', e.target.value)}
            onBlur={e => { const n = normalizePhone(e.target.value); if (n && n !== contact.contact_phone) set('contact_phone', n); }}
            placeholder="(555) 555-5555"
          />
        </div>
      </div>
    </div>
  );
}
