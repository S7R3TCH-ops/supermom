// "This is a company" toggle + Company name input, shared by NewClientSheet and
// EditClientSheet (Bill-To, v0.13.122). When on, the sheet's name fields read as
// "Contact person" and the company name becomes the client's display name.
export default function CompanyToggleFields({ T, mode, idPrefix, on, onToggle, company, onCompany, inputStyle, labelStyle }) {
  return (
    <div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        onClick={() => onToggle(!on)}
        style={{
          width: '100%', minHeight: 44, display: 'flex', alignItems: 'center', gap: 10,
          padding: '10px 12px', borderRadius: 12, cursor: 'pointer', textAlign: 'left',
          background: on ? T.pinkTint : (mode === 'dark' ? 'rgba(255,255,255,0.05)' : '#fff'),
          border: `1.5px solid ${on ? T.pink : T.cardBorder}`,
          fontFamily: T.font, fontSize: 13, fontWeight: 600, color: T.ink,
        }}
      >
        <span aria-hidden="true" style={{
          width: 18, height: 18, borderRadius: 5, flexShrink: 0,
          border: `1.5px solid ${on ? T.pink : T.cardBorder}`,
          background: on ? T.pink : 'transparent', color: 'white',
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12,
        }}>{on ? '✓' : ''}</span>
        This is a company
      </button>
      {on && (
        <div style={{ marginTop: 10 }}>
          <label htmlFor={`${idPrefix}-company`} style={labelStyle}>Company name *</label>
          <input
            id={`${idPrefix}-company`}
            className="sm-input"
            style={inputStyle}
            value={company}
            onChange={e => onCompany(e.target.value)}
            placeholder="Company name"
            autoComplete="organization"
          />
        </div>
      )}
    </div>
  );
}
