import { useState } from 'react';
import { api, useAction, useApi } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { ConfirmButton, Field, InlineError, Modal, Tag } from './ui';
import { Icon } from './Icon';

export type KeyService = 'openai' | 'anthropic' | 'kie' | 'elevenlabs' | 'elevenlabs2';

export interface KeyStatus {
  service: KeyService;
  configured: boolean;
  source: 'ui' | 'env' | null;
  last4: string | null;
  model: string;
  verified: boolean | null;
  verifiedAt: string | null;
  lastError: string | null;
  credits?: number | null;
  /** רץ דרך המנוי במחשב (Chrome / Claude Code) */
  via?: { label: string; online: boolean; always: boolean } | null;
  /** ה-API החזיר "אין קרדיט" */
  quotaError?: string | null;
  /** Claude Code במחשב התנתק מהחשבון */
  loginLost?: boolean;
}

export type Keys = Record<KeyService, KeyStatus>;

const META: Record<KeyService, { name: string; role: string; where: string; placeholder: string; modelHint?: string }> = {
  openai: {
    name: 'ChatGPT',
    role: 'כותב את טיוטות התסריט והסטורי בורד',
    where: 'platform.openai.com/api-keys',
    placeholder: 'sk-proj-…',
    modelHint: 'השם המדויק מ-platform.openai.com/docs/models',
  },
  anthropic: {
    name: 'Claude',
    role: 'מבקר ומשפר כל טיוטה (ומשכתב פרומפטים כשמבקשים "צור מחדש")',
    where: 'platform.claude.com/settings/keys',
    placeholder: 'sk-ant-…',
    modelHint: 'ברירת מחדל: claude-opus-5-5',
  },
  kie: {
    name: 'KIE',
    role: 'מייצר תמונות ווידאו אוטומטית (לא נחוץ במצב Higgsfield)',
    where: 'kie.ai/api-key',
    placeholder: 'המפתח מ-kie.ai',
  },
  elevenlabs: {
    name: 'ElevenLabs',
    role: 'קריינות בכל קול מהחשבון שלך (כולל קולות משובטים) ומוזיקה',
    where: 'elevenlabs.io/app/developers/api-keys',
    placeholder: 'sk_…',
  },
  elevenlabs2: {
    name: 'ElevenLabs · מפתח 2',
    role: 'גיבוי: כשהמכסה במפתח הראשון נגמרת, המערכת עוברת אליו לבד',
    where: 'elevenlabs.io/app/developers/api-keys',
    placeholder: 'sk_…',
  },
};

const isEleven = (s: KeyService) => s === 'elevenlabs' || s === 'elevenlabs2';
/** שירות רשות: לא מחובר זו לא תקלה */
const optional = (s: KeyService) => s === 'kie' || s === 'elevenlabs2';

const ORDER: KeyService[] = ['openai', 'anthropic', 'elevenlabs', 'elevenlabs2', 'kie'];

/** עובד באמת: דרך המנוי כשהגשר מחובר, או API עם מפתח תקין ובלי "אין קרדיט" */
const apiOk = (s?: KeyStatus) => !!s?.configured && s.verified !== false && !s.quotaError;
const ok = (s?: KeyStatus) => !!s && !s.loginLost && ((s.via?.online ?? false) || (!s.via?.always && apiOk(s)));
const where = (s?: KeyStatus) => (s?.loginLost ? ' (צריך להתחבר מחדש במחשב)' : s?.via && (s.via.always || !apiOk(s)) ? (s.via.online ? ' (מנוי)' : ' (המחשב כבוי)') : s?.quotaError ? ' (אין קרדיט)' : '');

/** תג בסרגל העליון: מצב שלושת החיבורים במבט אחד */
/** נקודת חיבור שקטה בסרגל: ירוקה כשהכול מחובר, ועם מילים רק כשמשהו לא עובד */
export function ConnectionDot({ keys, onClick }: { keys: Keys | undefined; onClick: () => void }) {
  if (!keys) return null;
  const shown = ORDER.filter((k) => keys[k] && (!optional(k) || keys[k].configured));
  const bad = shown.filter((k) => !ok(keys[k]));
  const text = shown.map((k) => `${META[k].name}${where(keys[k])} ${ok(keys[k]) ? 'תקין' : 'מנותק'}`).join(' · ');
  // המחשב מריץ את ChatGPT ו-Claude Code — כשהוא כבוי, תסריטים ותמונות ממתינים בתור
  const vias = [keys.openai?.via, keys.anthropic?.via].filter(Boolean);
  const pcOff = vias.length > 0 && vias.every((v) => !v!.online);
  return (
    <button className={`conn ${pcOff ? 'is-off' : bad.length ? 'is-warn' : ''}`} onClick={onClick} title={pcOff ? `המחשב כבוי: כתיבה, סטורי בורד ותמונות ממתינים עד שיידלק\n${text}` : `חיבורים: ${text}`} aria-label={`חיבורים: ${text}`}>
      <i />
      {pcOff ? <span>המחשב כבוי</span> : bad.length ? <span>{META[bad[0]].name} לא מחובר</span> : null}
    </button>
  );
}

export function KeysModal({ keys, onClose, onChanged }: { keys: Keys; onClose: () => void; onChanged: () => Promise<void> }) {
  return (
    <Modal title="חיבורים ומפתחות API" onClose={onClose} wide>
      <div className="stack">
        <p className="small muted">
          כל מפתח נבדק מול הספק לפני שהוא נשמר, ונשמר רק בשרת — לא בדפדפן ולא ב-GitHub. הבדיקה לא עולה כסף.
        </p>
        {ORDER.filter((s) => keys[s]).map((s) => (
          <KeyRow key={s} status={keys[s]} onChanged={onChanged} />
        ))}
        <OperatorRow />
      </div>
    </Modal>
  );
}

function KeyRow({ status, onChanged }: { status: KeyStatus; onChanged: () => Promise<void> }) {
  const m = META[status.service];
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(status.model);
  const [done, setDone] = useState<string | null>(null);
  const act = useAction();
  const base = `/api/settings/keys/${status.service}`;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setDone(null);
    const r = await act.run(() => api.post<KeyStatus>(base, { apiKey, model }));
    if (r) {
      setApiKey('');
      setDone(`נבדק ונשמר${r.credits != null ? (isEleven(r.service) ? ` · נשארו ${r.credits.toLocaleString('he-IL')} תווים` : ` · יתרה: ${r.credits} קרדיטים`) : ''}`);
      await onChanged();
    }
  };
  const test = async () => {
    setDone(null);
    const r = await act.run(() => api.post<KeyStatus>(`${base}/test`));
    if (r) {
      setDone(r.verified ? `החיבור תקין${r.credits != null ? ` · יתרה: ${r.credits} קרדיטים` : ''}` : null);
      await onChanged();
    }
  };
  const disconnect = async () => {
    await act.run(() => api.del(base));
    setDone(null);
    await onChanged();
  };

  return (
    <form className="card stack key-row" onSubmit={save}>
      <div className="row between wrap gap-s">
        <div>
          <strong>{m.name}</strong> <span className="small muted">— {m.role}</span>
        </div>
        {status.configured ? (
          <Tag tone={status.verified ? 'ok' : status.verified === false ? 'danger' : 'info'}>
            {status.verified ? <>מחובר <Icon n="check" /></> : status.verified === false ? 'בעיה בחיבור' : 'לא נבדק'}
          </Tag>
        ) : (
          <Tag tone={optional(status.service) ? 'neutral' : 'warn'}>לא מחובר</Tag>
        )}
      </div>
      {status.configured && (
        <div className="small muted">
          מפתח שמסתיים ב-<code>…{status.last4}</code>
          {status.model && ` · מודל ${status.model}`}
          {status.credits != null &&
            (isEleven(status.service)
              ? ` · נשארו ${status.credits.toLocaleString('he-IL')} תווים במכסה`
              : ` · יתרה: ${status.credits} קרדיטים (~$${(status.credits * 0.005).toFixed(2)})`)}
          {status.verifiedAt && ` · נבדק ${fmtDateTime(status.verifiedAt)}`}
          {status.source === 'env' && ' · מוגדר בשרת'}
        </div>
      )}
      {status.verified === false && status.lastError && <div className="error-box small">{status.lastError}</div>}
      <div className={m.modelHint ? 'grid-2' : ''}>
        <Field label={status.configured ? 'החלפת מפתח (אופציונלי)' : 'מפתח API'} hint={`מ-${m.where}`}>
          <input type="password" dir="ltr" autoComplete="off" spellCheck={false} placeholder={m.placeholder} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </Field>
        {m.modelHint && (
          <Field label="מודל" hint={m.modelHint}>
            <input dir="ltr" value={model} onChange={(e) => setModel(e.target.value)} />
          </Field>
        )}
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      {done && <div className="notice ok"><Icon n="check" /> {done}</div>}
      <div className="row between wrap gap-s">
        <div className="row gap-s">
          {status.configured && (
            <>
              <button type="button" className="btn btn-sm" onClick={test} disabled={act.busy}>
                בדוק חיבור
              </button>
              {status.source === 'ui' && (
                <ConfirmButton onConfirm={disconnect} disabled={act.busy}>
                  נתק
                </ConfirmButton>
              )}
            </>
          )}
        </div>
        <button className="btn btn-primary btn-sm" disabled={act.busy || (!apiKey.trim() && (!status.configured || model.trim() === status.model))}>
          {act.busy ? 'בודק…' : 'שמור ובדוק'}
        </button>
      </div>
    </form>
  );
}

/** מפתח גישה ל-Claude: מאפשר ל-Claude לעדכן שוטים ולהעלות תוצרים מ-Higgsfield, בלי הסיסמה שלך. ניתן לביטול בכל רגע. */
function OperatorRow() {
  const st = useApi<{ active: boolean; last4: string | null; createdAt: string | null }>('/api/settings/operator-token');
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const act = useAction();
  const create = async () => {
    const r = await act.run(() => api.post<{ token: string }>('/api/settings/operator-token'));
    if (r) {
      setToken(r.token);
      setCopied(false);
      await st.reload();
    }
  };
  const revoke = async () => {
    await act.run(() => api.del('/api/settings/operator-token'));
    setToken(null);
    await st.reload();
  };
  return (
    <div className="card stack key-row">
      <div className="row between wrap gap-s">
        <div>
          <strong>גישה ל-Claude</strong> <span className="small muted">— כדי ש-Claude יעדכן את המערכת ויעלה שוטים מ-Higgsfield, בלי הסיסמה שלך</span>
        </div>
        <Tag tone={st.data?.active ? 'ok' : 'neutral'}>{st.data?.active ? 'פעיל' : 'כבוי'}</Tag>
      </div>
      {st.data?.active && !token && (
        <div className="small muted">
          מפתח שמסתיים ב-<code>…{st.data.last4}</code>
          {st.data.createdAt && ` · נוצר ${fmtDateTime(st.data.createdAt)}`}
        </div>
      )}
      {token && (
        <div className="stack">
          <div className="notice ok">המפתח מוצג פעם אחת בלבד — העתק אותו עכשיו והדבק ל-Claude.</div>
          <div className="row gap-s">
            <input dir="ltr" readOnly value={token} onFocus={(e) => e.currentTarget.select()} />
            <button
              type="button"
              className="btn btn-sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(token);
                  setCopied(true);
                } catch {
                  /* העתקה ידנית מהשדה */
                }
              }}
            >
              {copied ? <>הועתק <Icon n="check" /></> : 'העתק'}
            </button>
          </div>
        </div>
      )}
      <InlineError error={act.error} onClose={act.clearError} />
      <div className="row between wrap gap-s">
        <div>
          {st.data?.active && (
            <ConfirmButton onConfirm={revoke} disabled={act.busy}>
              בטל גישה
            </ConfirmButton>
          )}
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={create} disabled={act.busy}>
          {st.data?.active ? 'צור מפתח חדש (מבטל את הקודם)' : 'צור מפתח גישה'}
        </button>
      </div>
    </div>
  );
}
