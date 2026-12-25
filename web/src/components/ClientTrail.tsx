/**
 * מעקב מול הלקוח (אוהד 14.12): בכל גרסת תסריט כתוב אם נשלחה ללקוח (ומתי, איך, אם נפתחה),
 * ואם היא תיקון לפי הערות לקוח — ועל איזו גרסה. ובנוסף יומן אחד לכל הפרויקט.
 * הנתונים מגיעים מהשרת (`clientTrail` ב-GET /api/projects/:id/scripts) — כולל קישורי "שלח ללקוח" והערות שיובאו.
 */
import type { ScriptContent } from '@apos/shared';
import { useState } from 'react';
import { api, useAction } from '../lib/api';
import { fmtDate, fmtDateTime } from '../lib/format';
import { ConfirmButton, InlineError, Tag } from './ui';
import { Icon } from './Icon';
import type { ClientWordsItem } from './ClientWords';

export interface TrailSend {
  id: string;
  via: string;
  note: string;
  at: string;
  url?: string;
  lang?: string | null;
  views?: number;
  lastViewedAt?: string | null;
  revoked?: boolean;
}
export interface TrailFeedback {
  id: string;
  source: string;
  sourceName: string;
  count: number;
  at: string;
  status: string;
  resultVersionId: string | null;
  resultLabel: string | null;
  laterSent?: string | null;
}
export interface VersionTrail {
  clientNo: number | null;
  sends: TrailSend[];
  asSent?: ScriptContent | null;
  feedback: TrailFeedback[];
  words?: ClientWordsItem[];
  fixOf: { versionId: string; label: string; kind: 'feedback' | 'client_edit' } | null;
  after: { versionId: string; label: string; clientNo: number | null; viaFeedback: boolean } | null;
  clientDecision: { decision: 'approved' | 'changes_requested'; at: string; note: string } | null;
}
export interface TrailEvent {
  at: string;
  kind: 'sent' | 'viewed' | 'feedback' | 'fixed' | 'client_edit' | 'client_approved' | 'client_changes';
  versionId: string;
  label: string;
  text: string;
}
export interface ClientTrailData {
  versions: Record<string, VersionTrail>;
  events: TrailEvent[];
}

const VIA: Record<string, string> = { link: 'קישור', whatsapp: 'וואטסאפ', word: 'Word', email: 'מייל', gdoc: 'Google Docs', other: 'אחר' };

/** שורת התגים בכרטיס הגרסה ברשימה */
export function TrailChips({ t }: { t: VersionTrail | undefined }) {
  if (!t) return null;
  const sent = t.sends.length > 0;
  const viewed = t.sends.some((s) => s.views && s.views > 0);
  const pending = t.feedback.filter((f) => !f.resultVersionId && !f.laterSent).length;
  const chips = [];
  if (sent) {
    const first = t.sends[0];
    chips.push(
      <Tag key="sent" tone="info" title={t.sends.map((s) => `${fmtDateTime(s.at)} · ${VIA[s.via] ?? s.via}${s.note ? ` · ${s.note}` : ''}`).join('\n')}>
        <Icon n="send" /> נשלח ללקוח{t.clientNo ? ` · גרסה ${t.clientNo}` : ''} · {fmtDate(first.at)}
        {viewed ? ' · נפתח' : ''}
      </Tag>,
    );
  }
  if (t.fixOf)
    chips.push(
      <Tag key="fix" tone="manual" title={t.fixOf.kind === 'feedback' ? 'נוצרה מהערות הלקוח שיובאו' : 'נשמרה מ"הוספה ידנית" עם "הלקוח ערך את הנוסח"'}>
        <Icon n="history" /> {t.fixOf.kind === 'feedback' ? `תיקון לפי הערות הלקוח על v${t.fixOf.label}` : `הנוסח של הלקוח (על v${t.fixOf.label})`}
      </Tag>,
    );
  if (t.feedback.length)
    chips.push(
      <Tag key="fb" tone={pending ? 'warn' : 'neutral'}>
        <Icon n="chat" /> הערות לקוח{pending ? ' · ממתין לתיקון' : <> <Icon n="arrowLeft" /> v{t.feedback[t.feedback.length - 1].resultLabel ?? t.feedback[t.feedback.length - 1].laterSent}</>}
      </Tag>,
    );
  if (t.clientDecision)
    chips.push(
      <Tag key="dec" tone={t.clientDecision.decision === 'approved' ? 'ok' : 'warn'}>
        {t.clientDecision.decision === 'approved' ? 'הלקוח אישר' : 'הלקוח ביקש שינויים'}
      </Tag>,
    );
  if (sent && t.after?.viaFeedback && !t.fixOf)
    chips.push(
      <Tag key="afterfb" tone="manual" title="נבנתה מהתיקון לפי הערות הלקוח">
        <Icon n="history" /> אחרי הערות הלקוח על v{t.after.label}
      </Tag>,
    );
  if (!sent && t.after && !t.fixOf)
    chips.push(
      <Tag key="after" tone="planned" title={`הגרסה האחרונה שנשלחה ללקוח בשושלת הזו: v${t.after.label}`}>
        טרם נשלח · {t.after.viaFeedback ? 'אחרי הערות לקוח על ' : 'אחרי '}v{t.after.label}
      </Tag>,
    );
  if (!sent && t.fixOf) chips.push(<Tag key="notsent" tone="planned">טרם נשלח</Tag>);
  if (!chips.length) return null;
  return <span className="row gap-s wrap trail-chips">{chips}</span>;
}

/** כרטיס "מול הלקוח" לגרסה הנבחרת: מה נשלח, מתי, איך, ומה חזר — וסימון ידני לשליחה מחוץ למערכת */
export function ClientTrailCard({
  versionId,
  label,
  trail,
  events,
  onChanged,
}: {
  versionId: string;
  label: string;
  trail: VersionTrail | undefined;
  events: TrailEvent[];
  onChanged: () => Promise<void> | void;
}) {
  const [marking, setMarking] = useState(false);
  const [via, setVia] = useState('whatsapp');
  const [note, setNote] = useState('');
  const [date, setDate] = useState('');
  const [allOpen, setAllOpen] = useState(false);
  const act = useAction();
  const t = trail;

  const mark = async () => {
    const r = await act.run(() => api.post(`/api/scripts/${versionId}/sent`, { via, note, at: date ? new Date(`${date}T12:00:00`).toISOString() : undefined }));
    if (r) {
      setMarking(false);
      setNote('');
      setDate('');
      await onChanged();
    }
  };
  const unmark = async (sid: string) => {
    const r = await act.run(() => api.del(`/api/scripts/${versionId}/sent/${sid}`));
    if (r) await onChanged();
  };

  return (
    <div className="card stack client-trail">
      <div className="row between wrap gap-s">
        <h3 className="row gap-s">
          <Icon n="send" /> מול הלקוח — v{label}
        </h3>
        {!marking && (
          <button className="btn btn-sm btn-ghost" onClick={() => setMarking(true)} title='שלחת את הגרסה בוואטסאפ, ב-Word או במייל? סמן אותה כאן כדי שיהיה כתוב. "שלח ללקוח" (קישור) נרשם לבד'>
            <Icon n="plus" /> סמן כנשלח ללקוח
          </button>
        )}
      </div>

      {t?.fixOf && (
        <div className="small">
          <Icon n="history" />{' '}
          {t.fixOf.kind === 'feedback' ? (
            <>
              הגרסה הזו היא <strong>תיקון לפי הערות הלקוח</strong> על v{t.fixOf.label}
            </>
          ) : (
            <>
              הגרסה הזו היא <strong>הנוסח שהלקוח ערך</strong> (על בסיס v{t.fixOf.label})
            </>
          )}
        </div>
      )}
      {t?.after?.viaFeedback && !t.fixOf && (
        <div className="small">
          <Icon n="history" /> נבנתה מהתיקון לפי <strong>הערות הלקוח על v{t.after.label}</strong>
          {t.after.clientNo ? ` (גרסה ${t.after.clientNo} אצל הלקוח)` : ''}
        </div>
      )}
      {!t?.sends.length ? (
        <div className="small muted">
          טרם נשלחה ללקוח.
          {t?.after ? ` הגרסה האחרונה שנשלחה בשושלת הזו: v${t.after.label}${t.after.clientNo ? ` (גרסה ${t.after.clientNo} אצל הלקוח)` : ''}.` : ''}
        </div>
      ) : (
        <ul className="trail-list">
          {t.sends.map((s) => (
            <li key={s.id} className="row between gap-s">
              <span className="small">
                נשלחה {fmtDateTime(s.at)} · {s.url ? <a href={s.url} target="_blank" rel="noopener noreferrer">{VIA[s.via] ?? s.via}</a> : (VIA[s.via] ?? s.via)}
                {t.clientNo ? ` · גרסה ${t.clientNo} אצל הלקוח` : ''}
                {s.lang ? ` · ${s.lang === 'en' ? 'אנגלית' : 'עברית'}` : ''}
                {s.via === 'link' ? (s.views ? <> · נפתח {s.views}× (אחרון {fmtDateTime(s.lastViewedAt)})</> : ' · עוד לא נפתח') : ''}
                {s.revoked ? ' · הקישור בוטל' : ''}
                {s.note ? ` · ${s.note}` : ''}
              </span>
              {s.via !== 'link' && (
                <ConfirmButton onConfirm={() => unmark(s.id)} className="btn btn-sm btn-ghost" confirmLabel="לבטל את הסימון?" disabled={act.busy}>
                  בטל סימון
                </ConfirmButton>
              )}
            </li>
          ))}
        </ul>
      )}
      {t?.feedback.map((f) => (
        <div key={f.id} className="small">
          <Icon n="chat" /> {fmtDateTime(f.at)} · התקבלו הערות לקוח{f.count ? ` (${f.count})` : ''}
          {f.sourceName ? ` · ${f.sourceName}` : ''} ·{' '}
          {f.resultLabel ? <strong>תוקן ב-v{f.resultLabel}</strong> : f.status === 'draft' ? 'ממתין לתיקון' : f.status}
        </div>
      ))}
      {t?.clientDecision && (
        <div className="small">
          {fmtDateTime(t.clientDecision.at)} · {t.clientDecision.decision === 'approved' ? 'הלקוח אישר את הגרסה' : 'הלקוח ביקש שינויים'}
          {t.clientDecision.note ? `: ${t.clientDecision.note}` : ''}
        </div>
      )}

      {marking && (
        <div className="card inner">
          <div className="row gap-s wrap">
            <label className="small row gap-s">
              איך נשלח
              <select value={via} onChange={(e) => setVia(e.target.value)}>
                <option value="whatsapp">וואטסאפ</option>
                <option value="word">Word</option>
                <option value="gdoc">Google Docs</option>
                <option value="email">מייל</option>
                <option value="other">אחר</option>
              </select>
            </label>
            <label className="small row gap-s" title="ריק = עכשיו">
              מתי
              <input type="date" value={date} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDate(e.target.value)} />
            </label>
          </div>
          <input type="text" placeholder="הערה (לא חובה) — למשל: נשלח לדנה בקבוצת הוואטסאפ" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
          <div className="row gap-s">
            <button className="btn btn-sm btn-primary" disabled={act.busy} onClick={mark}>
              סמן כנשלח
            </button>
            <button className="btn btn-sm btn-ghost" onClick={() => setMarking(false)}>
              ביטול
            </button>
          </div>
        </div>
      )}
      <InlineError error={act.error} onClose={act.clearError} />

      {events.length > 0 && (
        <details className="trail-log" open={allOpen} onToggle={(e) => setAllOpen((e.target as HTMLDetailsElement).open)}>
          <summary className="small">יומן מלא מול הלקוח בפרויקט ({events.length})</summary>
          <ul className="trail-list">
            {events.map((e, i) => (
              <li key={`${e.at}-${i}`} className={`small${e.versionId === versionId ? ' trail-here' : ''}`}>
                <span className="muted">{fmtDateTime(e.at)}</span> · {e.text}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
