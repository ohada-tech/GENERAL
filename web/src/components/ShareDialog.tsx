/**
 * "שלח ללקוח": קישור פרטי לתסריט + הודעת וואטסאפ מוכנה בסגנון של אוהד + מעקב אם הלקוח פתח.
 */
import type { ScriptVersion } from '@apos/shared';
import { useEffect, useState } from 'react';
import { api, useAction, useApi } from '../lib/api';
import { fmtDateTime, fmtRelative } from '../lib/format';
import { InlineError, Modal, Tag } from './ui';
import { Icon } from './Icon';

interface Link {
  token: string;
  url: string;
  label: string;
  lang: 'he' | 'en' | null;
  createdAt: string;
  revokedAt: string | null;
  viewCount: number;
  lastViewedAt: string | null;
  /** מספר הגרסה אצל הלקוח (1 לראשונה שנשלחה אליו) */
  clientNo?: number | null;
}

/**
 * שם הסרטון להודעה: "<סוג הסרטון> <הלקוח>", למשל "סרטון תדמית ספוט קאש גיים".
 * הסוג נלקח משם הפרויקט ("<לקוח> — <סוג>"), ואם אין — מ"סוג הסרטון" באפיון.
 */
export function videoNameFor(p: { name: string; clientName: string; brief?: { videoType?: string } }): string {
  const client = p.clientName.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
  const parts = p.name.split(/\s+[—–·|]\s+/).map((s) => s.trim()).filter(Boolean);
  const key = client.split(' ')[0]?.toLowerCase() ?? '';
  let type = '';
  if (parts.length >= 2) type = parts.find((s) => !(key && s.toLowerCase().includes(key))) ?? parts.slice(1).join(' ');
  if (!type) type = p.brief?.videoType ?? '';
  type = type.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
  if (type && !/^(סרטון|סרטוני|פרסומת|מודע)/.test(type)) type = `סרטון ${type}`;
  return [type || 'סרטון', client].filter(Boolean).join(' ');
}

/** "היי שימי, מה שלומך?" — השם הפרטי של איש הקשר בפרויקט (נשמר פעם אחת ומשמש גם לתזכורות) */
function greeting(contactName: string, after = false) {
  const first = contactName.trim().split(/\s+/)[0] ?? '';
  return `היי${first ? ` ${first}` : ''}, ${after ? 'מה העניינים?' : 'מה שלומך?'}`;
}

/**
 * הגרסה בהודעה היא המספר שהלקוח רואה (1, 2…), לא המספור הפנימי (v5).
 * מגרסה 2 ואילך זו הודעה אחרי הערות של הלקוח — הנוסח של אוהד (14.12, Roll Taxi).
 */
export function message(contactName: string, videoName: string, clientNo: number, url: string) {
  const video = videoName || 'סרטון';
  if (clientNo >= 2)
    return [
      greeting(contactName, true),
      'תיקנתי את התסריט לפי ההערות ששלחת 🙌🏼',
      `מצרף את התסריט ל${video}, גרסה ${clientNo}:`,
      url,
      'אשמח לשמוע מה דעתך. אם יש עוד הערות, מוזמן לשלוח לי',
      'ואם התסריט מאושר, תעדכן אותי 🙂',
    ].join('\n');
  return [greeting(contactName), `מצרף את התסריט ל${video}, גרסה ${clientNo}:`, url, `אשמח לשמוע מה דעתך, בזמנך :)`].join('\n');
}

/** הודעה לקישור של עמוד הלקוח: מה בדיוק יש בו, ואיך כותבים הערות */
export function pageMessage(contactName: string, videoName: string, has: { video: boolean; storyboard: boolean; script: boolean }, url: string) {
  const parts = [has.video && 'הסרטון', has.storyboard && 'הסטורי בורד', has.script && 'התסריט'].filter(Boolean) as string[];
  const what = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} ו${parts.at(-1)}` : parts[0];
  const head = has.video && parts.length === 1 ? `מצרף את ${videoName} לצפייה:` : has.video ? `מצרף את ${what}:` : `מצרף את ${what} ל${videoName}:`;
  const notes = has.storyboard ? 'אפשר ללחוץ על כל שוט ולכתוב עליו הערה ישר בקישור' : has.video ? 'אפשר לעצור בכל רגע ולכתוב הערה ישר בקישור' : '';
  return [greeting(contactName), head, url, notes, 'אשמח לשמוע מה דעתך, בזמנך :)'].filter(Boolean).join('\n');
}

/** שם שנשמר בחלון בסשן הזה, עד שהפרויקט נטען מחדש מהשרת */
const savedContacts = new Map<string, string>();

export async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function ShareDialog({
  version,
  lang,
  videoName,
  contact,
  onClose,
}: {
  version: ScriptVersion;
  lang: 'he' | 'en' | null;
  videoName: string;
  /** איש הקשר בפרויקט (settings.contactName) — השם נכנס לפתיחת ההודעה */
  contact: { projectId: string; name: string };
  onClose: () => void;
}) {
  const act = useAction();
  const links = useApi<{ links: Link[] }>(`/api/scripts/${version.id}/shares`, { pollMs: 10000 });
  const [link, setLink] = useState<Link | null>(null);
  const [text, setText] = useState('');
  const [name, setName] = useState(() => savedContacts.get(contact.projectId) ?? contact.name);
  const [copied, setCopied] = useState<'link' | 'msg' | null>(null);

  // פתיחת החלון יוצרת (או מחזירה) את הקישור הפעיל לגרסה הזו
  useEffect(() => {
    void act.run(() => api.post<Link>(`/api/scripts/${version.id}/share`, { lang })).then((l) => {
      if (!l) return;
      setLink(l);
      setText(message(name, videoName, l.clientNo ?? 1, l.url));
      void links.reload();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version.id, lang]);

  // שינוי השם מעדכן את שורת הפתיחה בהודעה (שאר הטקסט שנערך נשאר כמו שהוא)
  const changeName = (n: string) => {
    setName(n);
    setText((t) => {
      const [first, ...rest] = t.split('\n');
      return /^היי(\s|,|$)/.test(first ?? '') ? [greeting(n, (link?.clientNo ?? 1) >= 2), ...rest].join('\n') : t;
    });
  };
  const saveName = async () => {
    const n = name.trim();
    if (n === (savedContacts.get(contact.projectId) ?? contact.name).trim()) return;
    const r = await act.run(() => api.patch(`/api/projects/${contact.projectId}`, { settings: { contactName: n } }));
    if (r !== undefined) savedContacts.set(contact.projectId, n);
  };
  const clientNo = link?.clientNo ?? null;

  const live = (links.data?.links ?? []).find((l) => l.token === link?.token) ?? link;
  const flash = (k: 'link' | 'msg') => {
    setCopied(k);
    window.setTimeout(() => setCopied(null), 1800);
  };
  const revoke = async () => {
    if (!link) return;
    const r = await act.run(() => api.del(`/api/share/${link.token}`));
    if (r) onClose();
  };

  return (
    <Modal title={`שלח ללקוח · ${clientNo ? `גרסה ${clientNo}` : `v${version.label}`}`} onClose={onClose}>
      {!live ? (
        <div className="muted">{act.busy ? 'יוצר קישור…' : ''}</div>
      ) : (
        <div className="stack share-dialog">
          <div className="small muted">
            קישור פרטי: הלקוח פותח בכל מחשב או טלפון, בלי התחברות ובלי Word, ויכול לשמור כ-PDF או לערוך את הנוסח ולשלוח לך (מגיע ל"הערות לקוח", התסריט לא משתנה לבד). רק הדף ללקוח, בלי הערות פנימיות.
            {lang ? ` · נשלח התרגום (${lang === 'he' ? 'עברית' : 'English'})` : ''}
            {clientNo ? ` · אצל הלקוח זו גרסה ${clientNo} (במערכת v${version.label})` : ''}
          </div>
          <div className="row gap-s">
            <label className="small muted" htmlFor="share-contact">שם הלקוח</label>
            <input
              id="share-contact"
              className="grow"
              value={name}
              placeholder="למשל שימי — נכנס ל'היי ___' ונשמר לפרויקט"
              onChange={(e) => changeName(e.target.value)}
              onBlur={() => void saveName()}
            />
          </div>
          <div className="row gap-s">
            <input className="grow" dir="ltr" readOnly value={live.url} onFocus={(e) => e.currentTarget.select()} />
            <button className="btn btn-sm" onClick={async () => (await copy(live.url)) && flash('link')}>
              {copied === 'link' ? <>הועתק <Icon n="check" /></> : 'העתק קישור'}
            </button>
          </div>
          <label className="small muted">ההודעה לוואטסאפ (אפשר לערוך)</label>
          <textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="row gap-s wrap">
            <a className="btn btn-primary" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">
              פתח בוואטסאפ
            </a>
            <button className="btn" onClick={async () => (await copy(text)) && flash('msg')}>
              {copied === 'msg' ? <>הועתק <Icon n="check" /></> : 'העתק הודעה'}
            </button>
            <a className="btn btn-ghost" href={live.url} target="_blank" rel="noopener noreferrer">
              תצוגה כמו אצל הלקוח
            </a>
          </div>
          <div className="share-status">
            {live.viewCount > 0 ? (
              <Tag tone="ok">
                <Icon n="eye" /> הלקוח פתח {live.viewCount === 1 ? 'פעם אחת' : `${live.viewCount} פעמים`} · לאחרונה {fmtRelative(live.lastViewedAt)}
              </Tag>
            ) : (
              <Tag tone="warn">עוד לא נפתח</Tag>
            )}
            <span className="small muted">נוצר {fmtDateTime(live.createdAt)}</span>
            <button className="btn-link small danger-text" onClick={revoke} disabled={act.busy} title="הקישור יפסיק לעבוד מיד">
              בטל קישור
            </button>
          </div>
        </div>
      )}
      <InlineError error={act.error} onClose={act.clearError} />
    </Modal>
  );
}
