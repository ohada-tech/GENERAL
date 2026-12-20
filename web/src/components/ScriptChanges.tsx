/**
 * "מה השתנה" בתוך התסריט (אוהד 20.12): המילים שהשתנו מאז השליחה ללקוח מסומנות בעדינות במקום (בלי לשנות את מבנה התסריט),
 * ורקורד קבוע של השינויים בכל גרסה. מחושב לבד מהגרסאות השמורות.
 */
import { changeBases, changesSummary, scriptChanges, type ChangeBase, type ChangeField, type FieldChange, type ScriptChanges, type ScriptVersion } from '@apos/shared';
import { useState, type ReactNode } from 'react';
import { fmtDateTime } from '../lib/format';
import { ClientWordsBlock } from './ClientWords';
import type { ClientTrailData, TrailEvent } from './ClientTrail';
import { Tag } from './ui';

export type ChangeMode = 'sent' | 'previous' | 'off';
const KEY = 'apos.script.changes';

export function useChangeMode(): [ChangeMode, (m: ChangeMode) => void] {
  const [mode, set] = useState<ChangeMode>(() => {
    try {
      const v = localStorage.getItem(KEY);
      return v === 'previous' || v === 'off' ? v : 'sent';
    } catch {
      return 'sent';
    }
  });
  return [
    mode,
    (m) => {
      set(m);
      try {
        localStorage.setItem(KEY, m);
      } catch {
        /* אין אחסון */
      }
    },
  ];
}

export interface VersionChanges {
  sent: { base: ChangeBase; changes: ScriptChanges } | null;
  previous: { base: ChangeBase; changes: ScriptChanges } | null;
}

/** השינויים של כל גרסה: מול מה שנשלח ללקוח ומול הגרסה הקודמת */
export function allVersionChanges(versions: ScriptVersion[], trail: ClientTrailData | undefined): Record<string, VersionChanges> {
  const out: Record<string, VersionChanges> = {};
  for (const v of versions) {
    const b = changeBases(versions, trail?.versions ?? {}, v);
    const calc = (base: ChangeBase | null) => base && { base, changes: scriptChanges(base.content, v.content) };
    out[v.id] = { sent: calc(b.sent), previous: calc(b.previous) };
  }
  return out;
}

/** שורה אחת שקטה ליד בחירת התצוגה: מול מה משווים, כמה השתנה, והצגת הנוסח הקודם */
export function ChangeLine({ vc, mode, setMode, showBefore, setShowBefore }: { vc: VersionChanges | undefined; mode: ChangeMode; setMode: (m: ChangeMode) => void; showBefore: boolean; setShowBefore: (b: boolean) => void }) {
  if (!vc || (!vc.sent && !vc.previous)) return null;
  const cur = pickChanges(vc, mode);
  return (
    <span className="row gap-s wrap small muted chg-line-top">
      {cur && <span>{cur.changes.any ? changesSummary(cur.changes) : 'לא השתנה כלום'}</span>}
      <select value={mode === 'off' ? 'off' : cur!.base.kind} onChange={(e) => setMode(e.target.value as ChangeMode)} aria-label="מה השתנה בתסריט">
        {vc.sent && <option value="sent">שינויים מאז השליחה ללקוח (v{vc.sent.base.label})</option>}
        {vc.previous && <option value="previous">שינויים מול v{vc.previous.base.label}</option>}
        <option value="off">בלי סימון שינויים</option>
      </select>
      {cur?.changes.any && (
        <button className="btn-link small" onClick={() => setShowBefore(!showBefore)}>
          {showBefore ? 'הסתר נוסח קודם' : 'הצג נוסח קודם'}
        </button>
      )}
    </span>
  );
}

export function pickChanges(vc: VersionChanges | undefined, mode: ChangeMode) {
  if (!vc || mode === 'off') return null;
  return mode === 'sent' ? (vc.sent ?? vc.previous) : (vc.previous ?? vc.sent);
}

/** הטקסט בתסריט נשאר כמו שהוא; המילים שהשתנו בקו תחתון דק, ולידן נקודה קטנה שפותחת את הנוסח הקודם */
export function Marked({ change, showBefore, children }: { change: FieldChange | undefined | null; showBefore?: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!change) return <>{children}</>;
  const label = change.before ? (change.after ? 'עודכן' : 'הוסר') : 'נוסף';
  const shown = !!change.before && (open || showBefore);
  return (
    <>
      <MarkedText change={change} />{' '}
      {change.before ? (
        <button className="chg-dot" onClick={() => setOpen(!open)} title={`${label} · הנוסח הקודם: ${change.before}`} aria-label={`${label}, הצג את הנוסח הקודם`} aria-expanded={shown} />
      ) : (
        <span className="chg-dot" title={label} aria-label={label} />
      )}
      {shown && <span className="chg-was">{change.before}</span>}
    </>
  );
}

export function MarkedText({ change }: { change: FieldChange }) {
  return <>{change.afterParts.map((p, i) => (p.changed ? <mark key={i} className="chg-mark">{p.text.trimEnd()}</mark> : <span key={i}>{p.text}</span>)).flatMap((el, i) => (change.afterParts[i].changed ? [el, ' '] : [el]))}</>;
}

const FIELD_LABEL: Array<[ChangeField, string]> = [
  ['narration', 'קריינות'],
  ['onScreenText', 'טקסט על המסך'],
  ['visualAction', 'ויזואל'],
  ['estDurationSec', 'משך'],
  ['notes', 'הערות'],
];

function ChangeDetails({ changes }: { changes: ScriptChanges }) {
  const line = (key: string, label: string, c: FieldChange) => (
    <div key={key} className="small">
      <span className="muted">{label}: </span>
      <Marked change={c} showBefore />
    </div>
  );
  return (
    <div className="stack chg-details">
      {changes.title && line('title', 'כותרת', changes.title)}
      {changes.logline && line('logline', 'תקציר', changes.logline)}
      {changes.scenes
        .filter((s) => s.status !== 'same')
        .map((s, k) => (
          <div key={k}>
            <strong className="small">
              סצנה {(s.index ?? s.beforeIndex ?? 0) + 1}
              {s.status === 'added' ? ' · נוספה' : s.status === 'removed' ? ' · ירדה' : ''}
            </strong>
            {s.status === 'changed'
              ? FIELD_LABEL.filter(([f]) => s.fields[f]).map(([f, label]) => line(f, label, s.fields[f]!))
              : FIELD_LABEL.slice(0, 3)
                  .filter(([f]) => (s.after ?? s.before)![f])
                  .map(([f, label]) => (
                    <div key={f} className="small">
                      <span className="muted">{label}: </span>
                      {String((s.after ?? s.before)![f])}
                    </div>
                  ))}
          </div>
        ))}
    </div>
  );
}

/** רקורד התהליך: כל הגרסאות, מה השתנה בכל אחת, ומה קרה מול הלקוח */
export function ChangeRecord({ who, versions, all, trail, selectedId, onSelect }: { who: string; versions: ScriptVersion[]; all: Record<string, VersionChanges>; trail: ClientTrailData | undefined; selectedId: string; onSelect: (id: string) => void }) {
  if (versions.length < 2 && !trail?.events.length) return null;
  const events = (id: string): TrailEvent[] => (trail?.events ?? []).filter((e) => e.versionId === id && e.kind !== 'fixed' && e.kind !== 'client_edit');
  return (
    <section className="card stack change-record">
      <h2>רקורד השינויים בתסריט</h2>
      {versions.map((v) => {
        const sentNo = trail?.versions[v.id]?.sends.length ? trail.versions[v.id].clientNo : null;
        const vc = all[v.id];
        // גרסה שנשלחה ללקוח: מה השתנה מאז השליחה הקודמת אליו. גרסת ביניים: מול הגרסה שממנה נבנתה
        const main = sentNo && vc?.sent ? vc.sent : vc?.previous;
        return (
          <details key={v.id} className="chg-version">
            <summary>
              <strong>v{v.label}</strong>
              {sentNo ? <Tag tone="info">גרסה {sentNo} אצל הלקוח</Tag> : null}
              <span className="small muted">{fmtDateTime(v.createdAt)}</span>
              <span className="small">
                {main ? `${main.changes.any ? changesSummary(main.changes) : 'לא השתנה כלום'} · מול ${main.base.kind === 'sent' ? `גרסה ${main.base.clientNo ?? ''} אצל הלקוח (v${main.base.label})` : `v${main.base.label}`}` : 'הגרסה הראשונה'}
              </span>
            </summary>
            {events(v.id).length > 0 && (
              <ul className="trail-list">
                {events(v.id)
                  .slice()
                  .reverse()
                  .map((e, i) => (
                    <li key={i} className="small">
                      <span className="muted">{fmtDateTime(e.at)}</span> · {e.text}
                    </li>
                  ))}
              </ul>
            )}
            <ClientWordsBlock who={who} words={(trail?.versions[v.id]?.words ?? []).map((w) => ({ ...w, label: v.label }))} />
            {main?.changes.any && <ChangeDetails changes={main.changes} />}
            {v.id !== selectedId && (
              <button className="btn btn-sm btn-ghost" onClick={() => onSelect(v.id)}>
                פתח את v{v.label}
              </button>
            )}
          </details>
        );
      })}
    </section>
  );
}
