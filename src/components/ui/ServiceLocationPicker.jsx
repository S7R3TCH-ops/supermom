import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchClientById, updateClient } from '../../data/clientsRepo';
import { SectionLabel } from './typography';
import {
  hasServiceAddress, normalizeServiceLocation, normalizeSavedLocations, snapshotFromSaved,
  serviceLocationAddress, savedLocationLabel,
} from '../../lib/serviceLocation';
import { normalizePhone } from '../../lib/phone';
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
  const [customOpen, setCustomOpen] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');

  // Fallback label for the default option when the caller did not pass the client's address.
  const ownAddress = clientAddress || (client
    ? [streetLine(client.street, client.unit_number), client.city, client.province, client.postal_code].filter(Boolean).join(', ')
    : '');
  const loc = value || {};
  const matchedSaved = hasServiceAddress(loc) ? saved.find(s => sameAddress(s, loc)) : null;
  const mode = matchedSaved ? matchedSaved.id
    : (hasServiceAddress(loc) || customOpen) ? 'custom'
    : '';

  const set = (k, v) => onChange({ ...loc, [k]: v });
  const contact = { contact_name: loc.contact_name || '', contact_phone: loc.contact_phone || '' };

  function onPickMode(next) {
    setSaveMsg('');
    if (next === '') { setCustomOpen(false); onChange({ ...contact }); return; }
    if (next === 'custom') {
      setCustomOpen(true);
      onChange({ ...contact, province: client?.province || '' });
      return;
    }
    const s = saved.find(x => x.id === next);
    setCustomOpen(false);
    const snap = snapshotFromSaved(s) || {};
    onChange({ ...snap, contact_name: snap.contact_name || contact.contact_name, contact_phone: snap.contact_phone || contact.contact_phone });
  }

  async function saveToClient() {
    const snap = normalizeServiceLocation({ ...loc, contact_name: loc.contact_name, contact_phone: loc.contact_phone });
    if (!snap || !hasServiceAddress(snap)) return;
    setSaveBusy(true); setSaveMsg('');
    try {
      const current = normalizeSavedLocations(client?.service_locations);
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
  const smallLabel = { fontSize: 10, fontWeight: 700, letterSpacing: '0.4px', textTransform: 'uppercase', color: T.inkMuted, marginBottom: 4 };
  const dupe = hasServiceAddress(loc) && saved.some(s => sameAddress(s, loc));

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
          <div style={{ gridColumn: '1 / -1' }}>
            <div style={smallLabel}>Name (optional)</div>
            <input style={inputStyle} value={loc.label || ''} onChange={e => set('label', e.target.value)} placeholder="e.g. Mom's house" />
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <div style={smallLabel}>Street</div>
            <input style={inputStyle} value={loc.street || ''} onChange={e => set('street', e.target.value)} placeholder="Street address" />
          </div>
          <div>
            <div style={smallLabel}>Unit / apt</div>
            <input style={inputStyle} value={loc.unit || ''} onChange={e => set('unit', e.target.value)} />
          </div>
          <div>
            <div style={smallLabel}>City</div>
            <input style={inputStyle} value={loc.city || ''} onChange={e => set('city', e.target.value)} />
          </div>
          <div>
            <div style={smallLabel}>Province</div>
            <input style={inputStyle} value={loc.province || ''} onChange={e => set('province', e.target.value)} />
          </div>
          <div>
            <div style={smallLabel}>Postal code</div>
            <input style={inputStyle} value={loc.postal_code || ''} onChange={e => set('postal_code', e.target.value)} placeholder="A1A 1A1" />
          </div>
          {clientId && hasServiceAddress(loc) && !dupe && (
            <div style={{ gridColumn: '1 / -1' }}>
              <button
                type="button"
                onClick={saveToClient}
                disabled={saveBusy}
                style={{ background: 'none', border: 'none', color: T.pink, fontFamily: T.font, fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: '4px 0' }}
              >
                {saveBusy ? 'Saving…' : `+ Save this address to ${client?.first_name || 'this client'}'s places`}
              </button>
              {saveMsg && <span style={{ fontSize: 11, color: T.inkMuted, marginLeft: 8 }}>{saveMsg}</span>}
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
        <div>
          <div style={smallLabel}>On-site contact</div>
          <input
            style={inputStyle}
            aria-label="On-site contact name"
            value={contact.contact_name}
            onChange={e => set('contact_name', e.target.value)}
            placeholder="Name"
          />
        </div>
        <div>
          <div style={smallLabel}>Contact phone</div>
          <input
            style={inputStyle}
            aria-label="On-site contact phone"
            type="tel"
            value={contact.contact_phone}
            onChange={e => set('contact_phone', e.target.value)}
            onBlur={e => { const n = normalizePhone(e.target.value); if (n && n !== e.target.value) set('contact_phone', n); }}
            placeholder="(555) 555-5555"
          />
        </div>
      </div>
    </div>
  );
}
