/** מצב וקטור: המתג בסרגל העליון, פאנל Pathfinder ופאנל צבעי המותג */
import { Icon } from '../../components/Icon';
import { useState } from 'react';
import type { Editor } from '../editor';
import { useEditor } from './widgets';
import { PF_OPS, type PfOp } from '../pathfinder';
import { addBrand, applyBrand, brandOf, editBrand, normHex, setMode } from '../vector-mode';

export function ModeSwitch({ ed }: { ed: Editor }) {
  useEditor(ed);
  const v = ed.mode === 'vector';
  return (
    <div className="pe-mode-switch" role="radiogroup" aria-label="מצב העורך" title="פוטו = עריכת תמונה · וקטור = לוגואים וספרי מותג (המסמך לא משתנה)">
      <button type="button" role="radio" aria-checked={!v} className={!v ? 'on' : ''} onClick={() => setMode(ed, 'photo')}>פוטו</button>
      <button type="button" role="radio" aria-checked={v} className={v ? 'on' : ''} onClick={() => setMode(ed, 'vector')}>וקטור</button>
    </div>
  );
}

/** אייקון לכל פעולה: מלבן מאחור ועיגול מלפנים, החלק שנשאר מלא */
function PfIcon({ op }: { op: PfOp }) {
  const back = 'M3 3h11v11H3z', front = 'M17 12a5.5 5.5 0 1 1-11 0a5.5 5.5 0 1 1 11 0z';
  const id = `pfc-${op}`;
  return (
    <svg width="26" height="22" viewBox="0 0 20 18" aria-hidden="true">
      <defs><clipPath id={id}><path d={back} /></clipPath></defs>
      {op === 'unite' && <><path d={back} fill="currentColor" /><path d={front} fill="currentColor" /></>}
      {op === 'minus' && <path d={`${back}${front}`} fill="currentColor" fillRule="evenodd" clipPath={`url(#${id})`} />}
      {op === 'intersect' && <path d={front} fill="currentColor" clipPath={`url(#${id})`} />}
      {op === 'exclude' && <path d={`${back}${front}`} fill="currentColor" fillRule="evenodd" />}
      <path d={back} fill="none" stroke="currentColor" strokeOpacity=".45" strokeWidth=".8" />
      <path d={front} fill="none" stroke="currentColor" strokeOpacity=".45" strokeWidth=".8" />
    </svg>
  );
}

export function PathfinderPanel({ ed }: { ed: Editor }) {
  useEditor(ed);
  const n = ed.st?.selected.length ?? 0;
  const hasText = ed.topSelected().some((l) => l.type === 'text');
  return (
    <div className="pe-pf" dir="rtl">
      <div className="pe-pf-row" dir="ltr">
        {PF_OPS.map((o) => (
          <button key={o.id} type="button" className="pe-pf-btn" disabled={n < 2} title={`${o.en} · ${o.he}`} onClick={() => ed.run(`pathfinder.${o.id}`)}>
            <PfIcon op={o.id} />
            <span>{o.he}</span>
          </button>
        ))}
      </div>
      <p className="pe-hint">{n < 2 ? 'בחרו שתי צורות או יותר (Shift+קליק בשכבות). טקסט עובר המרה לקווי מתאר.' : `${n} שכבות נבחרו. המראה נלקח מהעליונה (ב"חיסור" — מהתחתונה).`}</p>
      <button type="button" className="pe-btn" disabled={!hasText} onClick={() => ed.run('type.createOutlines')} title="Type › Create Outlines (Ctrl+Shift+O)">Create Outlines · טקסט לקווי מתאר</button>
    </div>
  );
}

export function BrandColorsPanel({ ed }: { ed: Editor }) {
  useEditor(ed);
  const [hex, setHex] = useState('');
  const [orig, setOrig] = useState<string | null>(null);
  if (!ed.doc) return <div className="pe-empty-panel">פתחו מסמך</div>;
  const list = brandOf(ed);
  const ok = normHex(hex);
  return (
    <div className="pe-brand" dir="rtl">
      {!list.length && <p className="pe-hint">צבעי המותג נשמרים בתוך המסמך. הוסיפו את הצבע הקדמי או קוד HEX.</p>}
      <div className="pe-brand-list">
        {list.map((s, i) => (
          <div key={`${s.color}-${i}`} className="pe-brand-item">
            <button type="button" className="pe-brand-chip" style={{ background: s.color }} title={`${s.name ? `${s.name} · ` : ''}${s.color} — לחיצה צובעת את מה שנבחר`} onClick={() => applyBrand(ed, s.color)} />
            <input className="pe-brand-name" value={s.name ?? ''} placeholder="שם (Primary…)" onChange={(e) => { const d = ed.doc!; d.swatches = d.swatches!.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)); ed.emit(); }}
              onFocus={() => setOrig(s.name ?? '')}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              onBlur={() => { const nm = (ed.doc?.swatches?.[i]?.name ?? '').trim(); if (nm !== orig) editBrand(ed, i, { name: nm || undefined }); setOrig(null); }} />
            <span className="pe-brand-hex" dir="ltr">{s.color.toUpperCase()}</span>
            <button type="button" className="pe-brand-del" title="מחיקה" onClick={() => editBrand(ed, i, null)}><Icon n="x" /></button>
          </div>
        ))}
      </div>
      <div className="pe-brand-add">
        <button type="button" className="pe-btn" onClick={() => addBrand(ed, ed.fg)} title="הוספת הצבע הקדמי">
          <span className="pe-brand-dot" style={{ background: ed.fg }} /> הוספת הצבע הקדמי
        </button>
        <input dir="ltr" value={hex} placeholder="#0A2540" onChange={(e) => setHex(e.target.value)} onKeyDown={(e) => { if (e.key !== 'Enter') return; if (ok) { addBrand(ed, ok); setHex(''); } (e.target as HTMLInputElement).blur(); }} />
        <button type="button" className="pe-btn" disabled={!ok} onClick={() => { if (ok) { addBrand(ed, ok); setHex(''); } }}>+</button>
      </div>
    </div>
  );
}
