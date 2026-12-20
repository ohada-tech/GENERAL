/**
 * "מה השתנה" בתוך התסריט (אוהד 20.12): כל תיבה שהשתנתה מאז השליחה ללקוח מסומנת במקום, עם הנוסח הקודם מתחתיה,
 * ורקורד קבוע של השינויים בכל גרסה. מחושב לבד מהגרסאות השמורות.
 */
import { changeBases, changesSummary, scriptChanges, type ChangeBase, type ChangeField, type FieldChange, type ScriptChanges, type ScriptVersion } from '@apos/shared';
import { useState, type ReactNode } from 'react';
import { fmtDate, fmtDateTime } from '../lib/format';
import type { ClientTrailData, TrailEvent } from './ClientTrail';
import { Icon } from './Icon';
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

const sentName = (b: ChangeBase) => (b.clientNo ? `גרסה ${b.clientNo} אצל הלקוח (v${b.label})` : `v${b.label}`);

/** שורת הבחירה והסיכום מעל התסריט */
export function ChangeBar({ vc, mode, setMode, translated }: { vc: VersionChanges | undefined; mode: ChangeMode; setMode: (m: ChangeMode) => void; translated: boolean }) {
  if (!vc || (!vc.sent && !vc.previous)) return null;
  const cur = mode === 'off' ? null : pickChanges(vc, mode);
  return (
    <div className={`change-bar ${cur?.changes.any && !translated ? 'has-changes' : ''}`}>
      <div className="row between wrap gap-s">
        <strong className="row gap-s">
          <Icon n="history" /> מה השתנה בתסריט
        </strong>
        <div className="seg" role="group" aria-label="מול מה להשוות">
          {vc.sent && (
            <button className={cur?.base.kind === 'sent' ? 'on' : ''} onClick={() => setMode('sent')}>
              מאז השליחה ללקוח
            </button>
          )}
          {vc.previous && (
            <button className={cur?.base.kind === 'previous' ? 'on' : ''} onClick={() => setMode('previous')}>
              מול v{vc.previous.base.label}
            </button>
          )}
          <button className={mode === 'off' ? 'on' : ''} onClick={() => setMode('off')}>
            בלי סימון
          </button>
        </div>
      </div>
      {translated ? (
        <div className="small muted">הסימון מוצג על המקור. חזור לשפת המקור כדי לראות אותו.</div>
      ) : (
        cur && (
          <div className="small">
            {cur.base.kind === 'sent' ? `מול ${sentName(cur.base)}, שנשלחה ${fmtDate(cur.base.at)}` : `מול הגרסה הקודמת v${cur.base.label}`}:{' '}
            <strong>{cur.changes.any ? changesSummary(cur.changes) : 'לא השתנה כלום'}</strong>
            {mode === 'sent' && !vc.sent && <span className="muted"> · עוד לא נשלחה גרסה ללקוח לפני הגרסה הזו</span>}
          </div>
        )
      )}
    </div>
  );
}

export function pickChanges(vc: VersionChanges | undefined, mode: ChangeMode) {
  if (!vc || mode === 'off') return null;
  return mode === 'sent' ? (vc.sent ?? vc.previous) : (vc.previous ?? vc.sent);
}

/** תיבה בתסריט: אם השתנתה — תווית, המילים החדשות מודגשות, והנוסח הקודם מתחת */
export function ChangedBox({ change, isNew, children }: { change: FieldChange | undefined | null; isNew?: boolean; children: ReactNode }) {
  if (!change || isNew) return <>{children}</>;
  return (
    <div className="chg-box">
      <span className="chg-tag">{change.before ? (change.after ? 'השתנה' : 'הוסר') : 'נוסף'}</span>
      {change.after && (
        <div className="chg-now">
          {change.afterParts.map((p, i) => (p.changed ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
        </div>
      )}
      {change.before && <BeforeText change={change} />}
    </div>
  );
}

function BeforeText({ change }: { change: FieldChange }) {
  return (
    <div className="chg-was">
      <b>היה: </b>
      {change.beforeParts.map((p, i) => (p.changed ? <del key={i}>{p.text}</del> : <span key={i}>{p.text}</span>))}
    </div>
  );
}

const FIELD_LABEL: Array<[ChangeField, string]> = [
  ['narration', 'קריינות'],
  ['onScreenText', 'טקסט על המסך'],
  ['visualAction', 'ויזואל'],
  ['estDurationSec', 'משך'],
  ['notes', 'הערות'],
];

function ChangeDetails({ changes }: { changes: ScriptChanges }) {
  const rows = changes.scenes.filter((s) => s.status !== 'same');
  return (
    <div className="chg-details">
      {changes.title && (
        <div className="chg-line">
          <b>כותרת</b>
          <ChangedBox change={changes.title}>{null}</ChangedBox>
        </div>
      )}
      {changes.logline && (
        <div className="chg-line">
          <b>תקציר</b>
          <ChangedBox change={changes.logline}>{null}</ChangedBox>
        </div>
      )}
      {rows.map((s, k) => (
        <div key={k} className="chg-scene">
          <strong>
            סצנה {(s.index ?? s.beforeIndex ?? 0) + 1}
            {s.status === 'added' ? ' · נוספה' : s.status === 'removed' ? ' · ירדה' : ''}
          </strong>
          {s.status === 'changed'
            ? FIELD_LABEL.filter(([f]) => s.fields[f]).map(([f, label]) => (
                <div key={f} className="chg-line">
                  <b>{label}</b>
                  <ChangedBox change={s.fields[f]}>{null}</ChangedBox>
                </div>
              ))
            : FIELD_LABEL.slice(0, 3)
                .filter(([f]) => (s.after ?? s.before)![f])
                .map(([f, label]) => (
                  <div key={f} className="chg-line">
                    <b>{label}</b>
                    <div dir="auto">{s.status === 'removed' ? <del>{String(s.before![f])}</del> : String(s.after![f])}</div>
                  </div>
                ))}
        </div>
      ))}
    </div>
  );
}

/** רקורד התהליך: כל הגרסאות, מה השתנה בכל אחת, ומה קרה מול הלקוח */
export function ChangeRecord({ versions, all, trail, selectedId, onSelect }: { versions: ScriptVersion[]; all: Record<string, VersionChanges>; trail: ClientTrailData | undefined; selectedId: string; onSelect: (id: string) => void }) {
  if (versions.length < 2 && !trail?.events.length) return null;
  const events = (id: string): TrailEvent[] => (trail?.events ?? []).filter((e) => e.versionId === id && e.kind !== 'fixed' && e.kind !== 'client_edit');
  return (
    <section className="card stack change-record">
      <div className="row between wrap gap-s">
        <h2>רקורד השינויים בתסריט</h2>
        <span className="small muted">נרשם לבד בכל גרסה</span>
      </div>
      {versions.map((v) => {
        const sentNo = trail?.versions[v.id]?.sends.length ? trail.versions[v.id].clientNo : null;
        const vc = all[v.id];
        // גרסה שנשלחה ללקוח: מה השתנה מאז השליחה הקודמת אליו. גרסת ביניים: מול הגרסה שממנה נבנתה
        const main = sentNo && vc?.sent ? vc.sent : vc?.previous;
        return (
          <details key={v.id} className={`chg-version ${v.id === selectedId ? 'on' : ''}`} open={v.id === selectedId || undefined}>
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
