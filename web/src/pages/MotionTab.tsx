/**
 * פרומפטי הנפשה: הסרט המלא בהרצה אחת, ושוט-שוט. לכל אחד תקציר בעברית שאפשר לתקן, והפרומפט באנגלית מתעדכן לפיו.
 * כאן רק כותבים ובוחרים מה רץ קודם. שום לחיצה בדף לא מפעילה הנפשה ולא עולה כסף.
 */
import { hfCostLabel } from '@apos/shared';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { Empty, ErrorBox, InlineError, Loading } from '../components/ui';
import { api, thumbUrl, useAction, useApi } from '../lib/api';
import type { TabProps } from './ProjectPage';
import '../motion.css';

interface Plan {
  summary: string;
  prompt: string;
  engine: string;
  seconds: number;
  credits: number;
  status: 'ready' | 'updating' | 'failed';
  error: string;
  changed: string[];
}
interface ShotPlan extends Plan {
  id: string;
  number: number;
  narration: string;
  durationSec: number;
  image: string | null;
  /** התמונה הוחלפה אחרי שהפרומפט נכתב */
  imageChanged: boolean;
}
type First = '' | 'film' | 'shots' | 'both';
interface MotionPlans {
  first: First;
  film: (Plan & { stale: number[]; imageChanged: number[] }) | null;
  shots: ShotPlan[];
}

const costOf = (p: Plan) => [p.engine, p.seconds ? `${p.seconds} שנ׳` : '', p.credits ? hfCostLabel(p.credits) : p.engine ? 'בלי עלות' : ''].filter(Boolean).join('\u200F · \u200F');

export function MotionTab({ detail }: TabProps) {
  const id = detail.project.id;
  const { data, error, reload } = useApi<MotionPlans>(`/api/projects/${id}/motion`, { pollMs: 4000 });
  const act = useAction();
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  if (!data.shots.length) return <Empty title="אין עדיין סטורי בורד" />;
  const shotCredits = data.shots.reduce((a, s) => a + s.credits, 0);
  const choose = async (first: First) => {
    await act.run(() => api.post(`/api/projects/${id}/motion-first`, { first: data.first === first ? '' : first }));
    await reload();
  };
  const base = `/api/projects/${id}`;
  const imageOk = async (key: string) => {
    await act.run(() => api.post(`${base}/motion/${key}/image-ok`));
    await reload();
  };
  return (
    <div className="motion stack">
      <section className="card stack">
        <div className="row between wrap gap-s">
          <h2>
            <Icon n="wand" /> פרומפטי הנפשה
          </h2>
          <div className="row gap-s wrap">
            <span className="muted">מה רץ קודם?</span>
            <div className="seg motion-first" role="group" aria-label="מה רץ קודם">
              {([['film', 'הסרט המלא'], ['shots', 'שוט-שוט'], ['both', 'שניהם במקביל']] as const).map(([k, label]) => (
                <button key={k} type="button" className={data.first === k ? 'on' : ''} aria-pressed={data.first === k} disabled={act.busy} onClick={() => void choose(k)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <p className="small muted">כותבים את התיקון בתקציר בעברית, והפרומפט באנגלית משתנה בהתאם. הבחירה נשמרת בלבד: שום הנפשה לא מופעלת מכאן.</p>
        <InlineError error={act.error} onClose={act.clearError} />
      </section>

      {data.film && (
        <section className="card stack">
          <div className="row between wrap gap-s">
            <h3>1. הסרט המלא בהרצה אחת</h3>
            <span className="small muted">{costOf(data.film)}</span>
          </div>
          <PlanEditor plan={data.film} rows={11} label="תקציר הסרט המלא" onSave={(summary) => api.post(`${base}/motion/film/fix`, { summary })} onChanged={reload} />
          {data.film.stale.length > 0 && data.film.status !== 'updating' && (
            <div className="row gap-s wrap small">
              <span className="warn-text">
                {data.film.stale.length === 1 ? 'תיקנת את שוט' : 'תיקנת את שוטים'} {data.film.stale.join(', ')} אחרי הפרומפט הזה.
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={act.busy}
                onClick={async () => {
                  await act.run(() => api.post(`${base}/motion-film/sync`));
                  await reload();
                }}
              >
                עדכן גם בסרט המלא
              </button>
            </div>
          )}
          {data.film.imageChanged.length > 0 && data.film.status !== 'updating' && (
            <div className="row gap-s wrap small">
              <span className="warn-text">
                {data.film.imageChanged.length === 1 ? 'התמונה הוחלפה בשוט' : 'התמונה הוחלפה בשוטים'} {data.film.imageChanged.join(', ')} אחרי שהפרומפט נכתב. כדאי לבדוק לפני הרצה.
              </span>
              <button type="button" className="btn btn-sm" disabled={act.busy} onClick={() => void imageOk('film')}>
                בדקתי, מתאים
              </button>
            </div>
          )}
        </section>
      )}

      <section className="card stack">
        <div className="row between wrap gap-s">
          <h3>{data.film ? '2. ' : ''}שוט-שוט</h3>
          <span className="small muted">
            {data.shots.length} שוטים{shotCredits ? ` · כולם יחד ${hfCostLabel(shotCredits)}` : ''}
          </span>
        </div>
        <div className="motion-grid">
          {data.shots.map((s) => (
            <article key={s.id} className="motion-shot">
              <div className="motion-thumb">{s.image ? <img src={thumbUrl(s.image)} alt={`שוט ${s.number}`} loading="lazy" /> : <span className="muted">שוט {s.number}</span>}</div>
              <div className="motion-body">
                <div className="row between wrap gap-s">
                  <strong>#{s.number}</strong>
                  <span className="small muted">{costOf(s)}</span>
                </div>
                {s.narration.trim() && (
                  <div className="small muted">
                    <Icon n="mic" /> {s.narration.trim()}
                  </div>
                )}
                {s.imageChanged && s.status !== 'updating' && (
                  <div className="row gap-s wrap small">
                    <span className="warn-text">התמונה הוחלפה אחרי שהפרומפט נכתב. תקן את התקציר, או אשר שהוא מתאים.</span>
                    <button type="button" className="btn btn-sm" disabled={act.busy} onClick={() => void imageOk(s.id)}>
                      מתאים
                    </button>
                  </div>
                )}
                <PlanEditor plan={s} rows={4} label={`תקציר לשוט ${s.number}`} onSave={(summary) => api.post(`${base}/motion/${s.id}/fix`, { summary })} onChanged={reload} />
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

function PlanEditor({ plan, rows, label, onSave, onChanged }: { plan: Plan; rows: number; label: string; onSave: (summary: string) => Promise<unknown>; onChanged: () => Promise<void> }) {
  const [text, setText] = useState(plan.summary);
  const saved = useRef(plan.summary);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const act = useAction();
  // התקציר התחלף בשרת: מציגים אותו, אלא אם אוהד באמצע לכתוב
  useEffect(() => {
    const before = saved.current;
    saved.current = plan.summary;
    setText((t) => (t === before ? plan.summary : t));
  }, [plan.summary]);
  const dirty = text.trim() !== plan.summary.trim();
  const save = async () => {
    const sent = text.trim();
    if (await act.run(() => onSave(sent))) await onChanged();
  };
  const copy = async () => {
    await navigator.clipboard.writeText(plan.prompt).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };
  return (
    <div className="motion-edit">
      <textarea dir="rtl" rows={rows} maxLength={6000} value={text} disabled={act.busy} aria-label={label} onChange={(e) => setText(e.target.value)} />
      <div className="row gap-s wrap">
        {dirty && (
          <>
            <button type="button" className="btn btn-sm btn-primary" disabled={act.busy || !text.trim()} onClick={() => void save()}>
              שמור ועדכן את הפרומפט
            </button>
            <button type="button" className="btn btn-sm" disabled={act.busy} onClick={() => setText(plan.summary)}>
              ביטול
            </button>
          </>
        )}
        {!dirty && plan.status === 'updating' && (
          <span className="small">
            <span className="spinner" /> Claude מעדכן את הפרומפט
          </span>
        )}
        {!dirty && plan.status === 'failed' && (
          <>
            <span className="small warn-text">הפרומפט לא עודכן: {plan.error}</span>
            <button type="button" className="btn btn-sm" disabled={act.busy} onClick={() => void save()}>
              נסה שוב
            </button>
          </>
        )}
        {!dirty && plan.status === 'ready' && plan.changed.length > 0 && (
          <span className="small ok-text">
            <Icon n="check" /> הפרומפט עודכן: {plan.changed.join(' · ')}
          </span>
        )}
        <button type="button" className="btn btn-sm btn-ghost motion-open" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon n={open ? 'chevronUp' : 'chevronDown'} /> {open ? 'סגור פרומפט' : 'הצג פרומפט'}
        </button>
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      {open && (
        <div className="motion-prompt">
          <pre dir="ltr">{plan.prompt || 'עוד לא נכתב פרומפט'}</pre>
          {plan.prompt && (
            <button type="button" className="btn btn-sm" onClick={() => void copy()}>
              {copied ? 'הועתק' : 'העתק'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
