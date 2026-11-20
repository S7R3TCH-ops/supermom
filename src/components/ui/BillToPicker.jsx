import { useQuery } from '@tanstack/react-query';
import { fetchCompanyClients } from '../../data/clientsRepo';
import { SectionLabel } from './typography';

// "Bill to" picker for job sheets (Bill-To, v0.13.122). Default is the service client
// themselves; the other choices are company clients. Renders nothing at all when the
// business has no company clients, so it adds no clutter for everyone else.
//
// On a series job whose Bill to was changed, shows the scope choice: this visit only,
// or this visit and every later one (a dedicated path in jobsRepo.setJobBillTo).
export default function BillToPicker({
  T, serviceClientId, serviceClientName, value, onChange,
  hasSeries = false, changed = false, scope = 'this', onScopeChange, disabled = false, label = null,
}) {
  const { data: companies = [] } = useQuery({
    queryKey: ['bill-to-companies'],
    queryFn: fetchCompanyClients,
    staleTime: 0,
  });

  const options = companies.filter(c => c.id !== serviceClientId);
  // A saved bill-to that is not (or no longer) in the company list must still show.
  const missingCurrent = value && !options.some(c => c.id === value);
  if (options.length === 0 && !value) return null;

  const selectStyle = {
    background: T.card, border: `1.5px solid ${T.cardBorder}`, borderRadius: 8,
    padding: '9px 11px', color: T.ink, fontSize: 13, width: '100%', boxSizing: 'border-box',
    fontFamily: T.font,
  };

  return (
    <div>
      {label && <SectionLabel>{label}</SectionLabel>}
      <select
        aria-label="Bill to"
        value={value || ''}
        disabled={disabled}
        onChange={e => onChange(e.target.value || '')}
        style={selectStyle}
      >
        <option value="">{serviceClientName ? `${serviceClientName} (themselves)` : 'The client (themselves)'}</option>
        {missingCurrent && <option value={value}>Selected company</option>}
        {options.map(c => <option key={c.id} value={c.id}>{c.company_name}</option>)}
      </select>
      {hasSeries && changed && (
        <div role="radiogroup" aria-label="Apply Bill to" style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
          {[
            ['this', 'This visit only'],
            ['future', 'This visit and every later one'],
          ].map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={scope === k}
              onClick={() => onScopeChange?.(k)}
              style={{
                textAlign: 'left', padding: '10px 12px', minHeight: 44, borderRadius: 10,
                background: scope === k ? T.pinkTint : T.card,
                border: `1.5px solid ${scope === k ? T.pink : T.cardBorder}`,
                color: T.ink, fontFamily: T.font, fontSize: 13, fontWeight: scope === k ? 700 : 500, cursor: 'pointer',
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
