/**
 * דוח ה-QA הקריאייטיבי של גרסת תסריט (ChatGPT): ציון מתוך 100 עם ראיות, מה זוהה, בדיקות קוד ולאן חזרנו.
 * תסריט שלא עבר מסומן בבירור — הוא לא מוצג כאילו אושר.
 */
import { QA_DETECTORS, QA_PASS_EACH, QA_PASS_TOTAL, QA_RUBRIC, QA_STAGES, type QaCriterion, type QaDetector, type QaReport, type ScriptVersion } from '@apos/shared';
import { Icon } from './Icon';
import { useEffect, useRef, useState } from 'react';
import { api, isCloud } from '../lib/api';

export function QaPanel({ qa, standalone }: { qa: QaReport; standalone?: boolean }) {
  const [open, setOpen] = useState(!qa.passed);
  const found = (Object.keys(QA_DETECTORS) as QaDetector[]).filter((k) => qa.detectors[k]?.found);
  return (
    <section className={`card stack qa-panel ${qa.passed ? 'qa-pass' : 'qa-fail'}`}>
      <button className="row between gap-s qa-head" onClick={() => setOpen((x) => !x)}>
        <strong>
          <Icon n={qa.passed ? 'checkCircle' : 'block'} /> QA קריאייטיבי: {qa.total}/100
        </strong>
        <span className="small muted">
          {qa.passed ? `עבר (רף ${QA_PASS_TOTAL})` : `לא עבר — ${QA_STAGES[qa.failStage as keyof typeof QA_STAGES] ?? qa.failStage}`} · {standalone && qa.rounds <= 1 ? 'בדיקה של הגרסה' : `${qa.rounds} סבבים`} · {qa.judge} {open ? <><Icon n="chevronUp" /></> : <><Icon n="chevronDown" /></>}
        </span>
      </button>
      {qa.needsOwner && <div className="notice warn small">עברו {qa.rounds} סבבים והתסריט עדיין לא עומד ברף. זו לא גרסה מאושרת — צריך החלטה שלך: כיוון אחר, כתיבה מחדש עם הנחיה, או לעבוד ממנה.</div>}
      {open && (
        <>
          <div className="qa-grid">
            {(Object.keys(QA_RUBRIC) as QaCriterion[]).map((k) => {
              const s = qa.scores[k]?.score ?? 0;
              const max = QA_RUBRIC[k].max;
              const ok = s >= max * QA_PASS_EACH;
              return (
                <div key={k} className="qa-row">
                  <div className="row between small">
                    <span>{QA_RUBRIC[k].label}</span>
                    <strong className={ok ? 'ok-text' : 'warn-text'}>
                      {s}/{max}
                    </strong>
                  </div>
                  <div className="qa-bar">
                    <span style={{ width: `${(s / max) * 100}%` }} className={ok ? 'ok' : 'low'} />
                  </div>
                  {qa.scores[k]?.evidence && <div className="small muted">{qa.scores[k].evidence}</div>}
                </div>
              );
            })}
          </div>
          {found.length > 0 && (
            <List title="מה זוהה" items={found.map((k) => `${QA_DETECTORS[k]} — ${qa.detectors[k]?.evidence ?? ''}`)} />
          )}
          <List title="כשלים קריטיים" items={qa.critical} />
          <List title="טענות לא מבוססות" items={qa.unsupportedClaims} />
          <List title="נמדד בקוד" items={qa.codeChecks} />
          {!qa.passed && <List title="מה לתקן (שורש הבעיה)" items={qa.fixes} />}
        </>
      )}
    </section>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (!items?.length) return null;
  return (
    <div className="small">
      <strong>{title}</strong>
      <ul className="qa-list">
        {items.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

interface QaStatus {
  state: 'done' | 'running' | 'failed' | 'none';
  jobId: string | null;
  error: string | null;
  waiting?: boolean;
}

/**
 * QA קריאייטיבי לכל גרסה: גרסה שלא נבדקה (שיפור, תיקון, הוספה ידנית) נשלחת אוטומטית לבדיקה של ChatGPT,
 * והדוח המלא מוצג כמו בטיוטה הראשונה. הבדיקה לא משנה את התסריט.
 */
export function VersionQa({ version, onDone }: { version: ScriptVersion; onDone: () => void | Promise<void> }) {
  const [st, setSt] = useState<QaStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const reloaded = useRef('');
  const qa = version.content.qa;

  useEffect(() => {
    if (isCloud()) return;
    let off = false;
    setSt(null);
    setErr(null);
    api
      .post<QaStatus>(`/api/scripts/${version.id}/qa-request`)
      .then((s) => !off && setSt(s))
      .catch((e) => !off && setErr(String((e as Error).message)));
    return () => {
      off = true;
    };
  }, [version.id]);

  // בזמן הבדיקה: מעקב עד שהדוח נשמר, ואז טעינה מחדש של הגרסאות.
  // גרסה שממתינה לבדיקה של גרסה אחרת נשלחת מחדש (אידמפוטנטי) עד שהיא נכנסת לתור
  useEffect(() => {
    if (st?.state !== 'running') return;
    const t = setInterval(() => {
      (st.waiting ? api.post<QaStatus>(`/api/scripts/${version.id}/qa-request`) : api.get<QaStatus>(`/api/scripts/${version.id}/qa-status`)).then(setSt).catch(() => {});
    }, 4000);
    return () => clearInterval(t);
  }, [st?.state, st?.waiting, version.id]);

  useEffect(() => {
    if (st?.state === 'done' && !qa && reloaded.current !== version.id) {
      reloaded.current = version.id;
      void onDone();
    }
  }, [st?.state, qa, version.id, onDone]);

  const retry = async () => {
    setErr(null);
    try {
      setSt(await api.post<QaStatus>(`/api/scripts/${version.id}/qa-request`, { force: true }));
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };

  if (isCloud()) return qa ? <QaPanel qa={qa} standalone /> : null;
  // דוח שנשמר לטקסט הנוכחי (או עד שהמצב נטען)
  if (qa && (!st || st.state === 'done')) return <QaPanel qa={qa} standalone />;
  if (!st && !err) return null;
  const busy = st?.state === 'running';
  return (
    <section className="card stack qa-panel">
      <div className="row between gap-s">
        <strong>
          <Icon n={busy ? 'hourglass' : 'block'} /> QA קריאייטיבי: v{version.label}
        </strong>
        {!busy && (
          <button className="btn btn-sm" onClick={retry}>
            {st?.state === 'failed' ? 'בדוק שוב' : 'הרץ QA'}
          </button>
        )}
      </div>
      <div className="small muted">
        {busy && st?.waiting
          ? 'ממתין בתור — ChatGPT בודק עכשיו גרסה אחרת של התסריט, והגרסה הזו תיבדק מיד אחריה.'
          : busy
          ? 'ChatGPT מנתח את הגרסה הזו (מקוריות, הוק, סיפור, מוצר, שכנוע, קריינות וישימות). הדוח יופיע כאן כשיסתיים — התסריט לא משתנה.'
          : st?.state === 'failed'
            ? `הבדיקה האחרונה לא הצליחה${st.error ? `: ${st.error}` : ''}.`
            : err
              ? `אי אפשר לבקש בדיקה: ${err}`
              : qa
                ? 'הטקסט השתנה מאז הבדיקה האחרונה, והדוח הקודם כבר לא שייך אליו.'
                : 'הגרסה הזו עוד לא נבדקה.'}
      </div>
    </section>
  );
}
