import {
  AUTOPILOT_STATUS_LABELS,
  AUTOPILOT_STEP_LABELS,
  AUTOPILOT_STOPS,
  CAPPED_FAMILIES,
  MODEL_FAMILY_LABELS,
  PREFLIGHT_STAGES,
  SHADOW_AGREE,
  SHADOW_WINDOW,
  PREFLIGHT_STAGE_LABELS,
  TRUST_LABELS,
  TRUST_LEVELS,
  TRUST_STOPS,
  type AutopilotDecision,
  type AutopilotLogEntry,
  type AutopilotPlan,
  type AutopilotPolicy,
  type AutopilotQuestion,
  type ShotPick,
  type AutopilotStatus,
  type AutopilotStep,
  type AutopilotStepView,
  type AutopilotWait,
  type AutopilotStop,
  type PreflightQuestion,
  type StopAgreement,
  type PreflightView,
  type TrustLevel,
  type WorkerBeat,
} from '@apos/shared';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AutonomyCard } from '../components/AutonomyCard';
import { Icon, iconText } from '../components/Icon';
import { ConfirmButton, ErrorBox, InlineError, Loading, Modal, Progress, Tag } from '../components/ui';
import { api, ApiError, useAction } from '../lib/api';
import { countdownText, fmtCredits, isLockedQuestion, orderedOptions, useServerApi } from '../lib/autopilot';
import { fmtDateTime, fmtRelative } from '../lib/format';
import type { TabProps } from './ProjectPage';

/* לשונית "טייס": לפני הרצה — השאלות המקדימות, התוכנית והמדיניות; בזמן הרצה — מצב, שאלה פתוחה, תקציב, שלבים ויומן.
   כל ההחלטות על כסף נעשות בשרת: אין כאן כפתור שמריץ ג'נרציה בתשלום. */

interface RunInfo {
  id: string;
  status: AutopilotStatus;
  step: AutopilotStep;
  waitingFor: AutopilotWait;
  reason: string;
  policy: AutopilotPolicy;
  spentCredits: number;
  startedAt: string;
  finishedAt: string | null;
}
interface RunViewData {
  enabled: boolean;
  run: RunInfo | null;
  steps: AutopilotStepView[];
  question: AutopilotQuestion | null;
  log: AutopilotLogEntry[];
  decisions: AutopilotDecision[];
  budget: { cap: number; spent: number; left: number; daily: number; today: number } | null;
  plan: AutopilotPlan | null;
  workers: WorkerBeat[];
  /** מצב הצל של תחנות הסטודיו (לכל הפרויקטים) */
  stops?: StopAgreement[];
}

const POLL_MS = 10_000;
const LIVE: AutopilotStatus[] = ['running', 'waiting', 'paused'];

const WAIT_LABELS: Record<Exclude<AutopilotWait, ''>, string> = {
  owner: 'מחכה לתשובה שלך',
  client: 'מחכה לאישור הלקוח',
  job: 'מחכה למשימה שרצה',
  worker: 'מחכה לעובד במחשב',
};
const WORKER_LABELS: Record<string, string> = {
  agent: 'סוכן במחשב',
  hf: 'עובד היגספילד',
  edit: 'עובד עריכה',
  gpt: 'עובד ChatGPT',
  claude: 'עובד Claude',
};
const STEP_TONE: Record<AutopilotStepView['status'], string> = { done: 'ok', active: 'info', waiting: 'warn', todo: 'neutral', skipped: 'planned' };
const STEP_STATUS_HE: Record<AutopilotStepView['status'], string> = { done: 'בוצע', active: 'עכשיו', waiting: 'מחכה', todo: 'בהמשך', skipped: 'דולג' };
const LOG_TONE: Record<AutopilotLogEntry['kind'], string> = { action: 'info', qa: 'auto', fix: 'warn', wait: 'neutral', owner: 'manual', done: 'ok', error: 'danger', info: 'neutral' };
const LOG_HE: Record<AutopilotLogEntry['kind'], string> = { action: 'פעולה', qa: 'בדיקה', fix: 'תיקון', wait: 'המתנה', owner: 'אתה', done: 'הושלם', error: 'תקלה', info: 'מידע' };

export function AutopilotTab({ detail }: TabProps) {
  const id = detail.project.id;
  const view = useServerApi<RunViewData>(`/api/projects/${id}/autopilot`, POLL_MS);

  if (view.serverOnly)
    return (
      <section className="card">
        <h2>טייס אוטומטי</h2>
        <p className="muted">זמין רק בשרת</p>
      </section>
    );
  if (view.loading && !view.data) return <Loading />;
  if (view.error && !view.data) return <ErrorBox error={view.error} onRetry={view.reload} />;
  const d = view.data!;
  const live = !!d.run && LIVE.includes(d.run.status);

  return (
    <div className="stack ap-tab">
      {!d.enabled && <EnabledSwitch onDone={view.reload} />}
      {live ? (
        <LiveRun projectId={id} data={d} reload={view.reload} />
      ) : (
        <>
          {d.run && <LastRun run={d.run} log={d.log} />}
          {detail.project.deliveredAt ? (
            <section className="card">
              <p className="muted">הפרויקט נמסר ללקוח, ולכן אין הרצה חדשה של הטייס.</p>
            </section>
          ) : (
            <Preflight projectId={id} onStarted={view.reload} stopsOff={(d.stops ?? []).filter((s) => s.off).map((s) => s.stop)} />
          )}
        </>
      )}
      {d.stops && d.stops.length > 0 && <StopsCard stops={d.stops} onDone={view.reload} />}
      <AutonomyCard projectId={id} />
    </div>
  );
}

/* ---------- מתג כללי ---------- */

function EnabledSwitch({ onDone }: { onDone: () => Promise<void> }) {
  const act = useAction();
  return (
    <section className="card row between wrap">
      <span>
        <Tag tone="warn">הטייס כבוי במערכת</Tag> <span className="muted small">כל ההרצות בכל הפרויקטים עומדות עד שמדליקים אותו.</span>
      </span>
      <ConfirmButton
        disabled={act.busy}
        confirmLabel="כל ההרצות שעמדו ימשיכו. לחץ שוב"
        onConfirm={async () => {
          if (await act.run(() => api.post('/api/autopilot/enabled', { enabled: true }))) await onDone();
        }}
      >
        הפעל את הטייס בכל הפרויקטים
      </ConfirmButton>
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}

/* ---------- לפני הרצה ---------- */

type PolicyDraft = Pick<AutopilotPolicy, 'trust' | 'route' | 'capCredits' | 'dailyCredits' | 'maxJobCredits' | 'clientApproval' | 'ownerOnlyModels' | 'modelCaps' | 'realismPass' | 'lipsyncCredits'>;
const pickPolicy = (p: AutopilotPolicy): PolicyDraft => ({
  trust: p.trust,
  route: p.route,
  capCredits: p.capCredits,
  dailyCredits: p.dailyCredits,
  maxJobCredits: p.maxJobCredits,
  clientApproval: p.clientApproval,
  ownerOnlyModels: p.ownerOnlyModels,
  modelCaps: { ...p.modelCaps },
  realismPass: p.realismPass,
  lipsyncCredits: p.lipsyncCredits,
});

/** התחנות שעוצרות ברמת האמון, בלי מה שהבעלים הוריד מברירת המחדל של הסטודיו. הסרטון הסופי נשאר תמיד */
const activeStops = (trust: TrustLevel, off: AutopilotStop[]) => TRUST_STOPS[trust].filter((s) => s === 'final' || !off.includes(s));

function Preflight({ projectId, onStarted, stopsOff }: { projectId: string; onStarted: () => Promise<void>; stopsOff: AutopilotStop[] }) {
  const [gapsBusy, setGapsBusy] = useState(false);
  const pf = useServerApi<PreflightView>(`/api/projects/${projectId}/preflight`, gapsBusy ? POLL_MS : 0);
  const act = useAction();
  // רק מה שנערך ועוד לא נשמר; השאר תמיד מהשרת (גם כשהרשימה מתרעננת בזמן חיפוש שאלות באפיון)
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [policyEdits, setPolicyEdits] = useState<Partial<PolicyDraft>>({});
  const [blockers, setBlockers] = useState<string[]>([]);
  const [ack, setAck] = useState<string[] | null>(null);
  const [acked, setAcked] = useState(false);

  const base = useMemo(() => Object.fromEntries((pf.data?.questions ?? []).map((q) => [q.id, q.answer])), [pf.data]);
  useEffect(() => {
    if (pf.data) setGapsBusy(pf.data.gapsRunning);
  }, [pf.data]);

  if (pf.serverOnly) return <p className="muted">זמין רק בשרת</p>;
  if (pf.loading && !pf.data) return <Loading />;
  if (pf.error && !pf.data) return <ErrorBox error={pf.error} onRetry={pf.reload} />;
  const v = pf.data!;
  const p: PolicyDraft = { ...pickPolicy(v.policy), ...policyEdits };

  const changedAnswers = Object.fromEntries(Object.entries(edits).filter(([k, a]) => (base[k] ?? '') !== a));
  const policyDirty = JSON.stringify(p) !== JSON.stringify(pickPolicy(v.policy));
  const dirty = policyDirty || Object.keys(changedAnswers).length > 0;

  const save = async () => {
    const out = await act.run(() =>
      api.put<PreflightView>(`/api/projects/${projectId}/preflight`, {
        answers: changedAnswers,
        base: Object.fromEntries(Object.keys(changedAnswers).map((k) => [k, base[k] ?? ''])),
        ...(policyDirty ? { policy: p } : {}),
      }),
    );
    if (out) {
      pf.setData(out);
      setEdits({});
      setPolicyEdits({});
      setBlockers([]);
    }
    return !!out;
  };

  const gaps = async () => {
    const out = await act.run(() => api.post<{ jobId: string | null }>(`/api/projects/${projectId}/preflight/gaps`));
    if (out?.jobId) setGapsBusy(true);
    await pf.reload();
  };

  const start = async () => {
    setBlockers([]);
    if (dirty && !(await save())) return;
    const ok = await act.run(async () => {
      try {
        // בלי policy: save() כבר שמר הכול, והשרת לוקח את המדיניות השמורה (גם מה שנענה בשורות השאלות)
        await api.post(`/api/projects/${projectId}/autopilot/start`, ack && acked ? { ack } : {});
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 422 && e.data) {
          // הרשימה מוצגת מעל הכפתור; אין צורך לחזור עליה גם כהודעת שגיאה
          if (e.data.code === 'blockers' && Array.isArray(e.data.blockers)) {
            setBlockers(e.data.blockers.map(String));
            return false;
          }
          if (e.data.code === 'ack' && Array.isArray(e.data.ack)) {
            setAck(e.data.ack.map(String));
            setAcked(false);
            return false;
          }
        }
        throw e;
      }
    });
    if (ok) await onStarted();
  };

  const grouped = PREFLIGHT_STAGES.map((s) => ({ stage: s, list: v.questions.filter((q) => q.stage === s) })).filter((g) => g.list.length);
  const allBlockers = [...new Set([...v.plan.blockers, ...blockers])];
  const needAck = p.trust === 3 && !!ack?.length;
  const canStart = !act.busy && (!needAck || acked);

  return (
    <>
      <section className="card stack">
        <div className="row between wrap">
          <div>
            <h2>שאלות לפני ההפקה</h2>
            <p className="muted small">
              נענו {v.answered} · {v.requiredLeft ? `${v.requiredLeft} שאלות חובה עוד פתוחות` : 'כל שאלות החובה נענו'}
              {v.gapsAt && ` · שאלות מהאפיון נבדקו ${fmtRelative(v.gapsAt)}`}
            </p>
          </div>
          <div className="row gap-s">
            <button className="btn btn-sm" disabled={act.busy || v.gapsRunning || gapsBusy} onClick={gaps} title="קורא את האפיון ומחפש מה עוד לא ברור">
              {v.gapsRunning || gapsBusy ? 'בודק את האפיון…' : 'חפש שאלות באפיון'}
            </button>
            <button className="btn btn-sm btn-primary" disabled={act.busy || !dirty} onClick={save}>
              שמור תשובות
            </button>
          </div>
        </div>
        {grouped.map((g) => (
          <div key={g.stage} className="ap-pf-group">
            <h3>{PREFLIGHT_STAGE_LABELS[g.stage]}</h3>
            <div className="ap-pf-grid">
              {g.list.map((q) => (
                <PreflightRow key={q.id} q={q} value={edits[q.id] ?? q.answer} onChange={(val) => setEdits((a) => ({ ...a, [q.id]: val }))} />
              ))}
            </div>
          </div>
        ))}
      </section>

      <PolicyCard policy={p} onChange={(patch) => setPolicyEdits((x) => ({ ...x, ...patch }))} dirty={policyDirty} stopsOff={stopsOff} />

      <PlanCard plan={v.plan} trust={p.trust} stale={dirty} />

      <section className="card stack ap-start">
        {allBlockers.length > 0 && (
          <div className="stack gap-s">
            <b>אי אפשר להתחיל עד שמסדרים:</b>
            <ul className="action-list">
              {allBlockers.map((b) => (
                <li key={b} className="row gap-s">
                  <Icon n="block" /> <span>{b}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {v.requiredLeft > 0 && !allBlockers.some((b) => b.includes('שאלות חובה')) && <p className="muted small">עוד {v.requiredLeft} שאלות חובה פתוחות למעלה.</p>}
        {p.trust === 3 && !needAck && <p className="muted small">ברמה "עד הסוף" תתבקש לאשר במפורש את מה שהטייס עושה בלי לשאול אותך.</p>}
        {needAck && (
          <div className="stack gap-s ap-ack">
            <b>ברמה "עד הסוף" הטייס יעשה את אלה בלי לשאול אותך:</b>
            <ul>
              {ack!.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
            <label className="row gap-s">
              <input type="checkbox" checked={acked} onChange={(e) => setAcked(e.target.checked)} />
              <span>קראתי ואני מאשר את כל אלה להפקה הזאת</span>
            </label>
          </div>
        )}
        <p className="small">
          {p.route === 'credits' && p.capCredits > 0 ? (
            <>
              מסלול קרדיטים: הטייס יכול להוציא עד <b>{fmtCredits(p.capCredits)}</b>
              {p.dailyCredits > 0 && `, ועד ${fmtCredits(p.dailyCredits)} ביום`}.
            </>
          ) : (
            'מסלול אנלימיטד: לא יוצא אף קרדיט.'
          )}
        </p>
        <button className="btn btn-primary ap-start-btn" disabled={!canStart} onClick={start}>
          <Icon n="play" />{' '}
          {act.busy ? 'מתחיל…' : needAck ? 'אשר והפעל את הטייס' : p.route === 'credits' && p.capCredits > 0 ? `הפעל את הטייס עד ${fmtCredits(p.capCredits)}` : 'הפעל את הטייס'}
        </button>
        <InlineError error={act.error} onClose={act.clearError} />
      </section>
    </>
  );
}

/** ברירת המחדל במילים: מזהה של אפשרות מוצג כתווית שלה, כן/לא במקום true/false */
function defaultLabel(q: PreflightQuestion): string {
  const raw = q.default.trim();
  if (q.format === 'bool' && (raw === 'true' || raw === 'false')) return raw === 'true' ? 'כן' : 'לא';
  if (!q.options.length) return raw;
  const parts = q.format === 'multi' ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [raw];
  const byId = new Map(q.options.map((o) => [o.id, o.label]));
  if (!parts.every((p) => byId.has(p))) return parts.join(', ');
  return parts.map((p) => byId.get(p)!).join(', ');
}

function PreflightRow({ q, value, onChange }: { q: PreflightQuestion; value: string; onChange: (v: string) => void }) {
  const multi = value ? value.split(',').filter(Boolean) : [];
  // שאלה = שורת כותרת אחת + השדה. ההסבר עובר לטולטיפ, ברירת המחדל ל-placeholder (או לקצה השורה בבחירה)
  const def = q.default ? defaultLabel(q) : '';
  const defFrom = q.default && q.defaultFrom ? `ברירת המחדל: ${q.defaultFrom}` : undefined;
  const ph = def ? `בלי תשובה: ${def}` : q.why || undefined;
  const chipsInput = q.options.length > 0 && (q.format === 'choice' || q.format === 'voice' || q.format === 'multi') || q.format === 'bool';
  let input: ReactNode;
  if ((q.format === 'choice' || q.format === 'voice') && q.options.length) {
    input = (
      <div className="chips">
        {q.options.map((o) => (
          <button key={o.id} type="button" className={`chip ${value === o.id ? 'chip-on' : ''}`} onClick={() => onChange(value === o.id ? '' : o.id)}>
            {o.label}
          </button>
        ))}
      </div>
    );
  } else if (q.format === 'multi' && q.options.length) {
    input = (
      <div className="chips">
        {q.options.map((o) => {
          const on = multi.includes(o.id);
          return (
            <button key={o.id} type="button" className={`chip ${on ? 'chip-on' : ''}`} onClick={() => onChange((on ? multi.filter((x) => x !== o.id) : [...multi, o.id]).join(','))}>
              {o.label}
            </button>
          );
        })}
      </div>
    );
  } else if (q.format === 'bool') {
    input = (
      <div className="chips">
        {[
          ['כן', 'כן'],
          ['לא', 'לא'],
        ].map(([id, label]) => {
          const on = id === 'כן' ? /^(true|1|yes|on|כן|יש)$/i.test(value) : /^(false|0|no|off|לא|אין|בלי)$/i.test(value);
          return (
            <button key={id} type="button" className={`chip ${on ? 'chip-on' : ''}`} onClick={() => onChange(on ? '' : id)}>
              {label}
            </button>
          );
        })}
      </div>
    );
  } else if (q.format === 'number') {
    input = <input type="number" min={0} value={value} placeholder={ph} onChange={(e) => onChange(e.target.value)} />;
  } else {
    input = q.format === 'text' && value.length > 60 ? <textarea rows={3} value={value} placeholder={ph} onChange={(e) => onChange(e.target.value)} /> : <input value={value} placeholder={ph} dir={q.format === 'link' && value ? 'ltr' : undefined} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <div className={`field ap-pf-field ${q.required && !value ? 'field-missing' : ''}`}>
      <span className="field-label" title={q.why || undefined}>
        <span className="ap-pf-q">
          {q.q}
          {q.required && <span className="req">*</span>}
          {q.why && <span className="ap-pf-why" aria-label={q.why}><Icon n="info" /></span>}
        </span>
        {chipsInput && def && !value && <span className="ap-pf-def" title={defFrom}>בלי תשובה: {def}</span>}
      </span>
      {input}
    </div>
  );
}

function PolicyCard({ policy: p, onChange, dirty, stopsOff }: { policy: PolicyDraft; onChange: (patch: Partial<PolicyDraft>) => void; dirty: boolean; stopsOff: AutopilotStop[] }) {
  const num = (v: string) => Math.max(0, Math.round(Number(v) || 0));
  return (
    <section className="card stack">
      <div className="row between wrap">
        <h2>מדיניות ההפקה</h2>
        {dirty && <Tag tone="warn">שינויים שעוד לא נשמרו</Tag>}
      </div>
      <div className="stack gap-s">
        <b>רמת אמון</b>
        <div className="ap-trust">
          {TRUST_LEVELS.map((t) => (
            <label key={t} className={`ap-trust-opt ${p.trust === t ? 'on' : ''}`}>
              <input type="radio" name="trust" checked={p.trust === t} onChange={() => onChange({ trust: t as TrustLevel })} />
              <span>
                <b>
                  רמה {t} · {TRUST_LABELS[t].label}
                </b>
                <span className="muted small">{TRUST_LABELS[t].what}</span>
              </span>
            </label>
          ))}
        </div>
        <p className="muted small">
          תחנות שבהן הטייס עוצר לאישור שלך: {activeStops(p.trust, stopsOff).map((s) => AUTOPILOT_STOPS[s]).join(' · ')}
          {TRUST_STOPS[p.trust].some((s) => stopsOff.includes(s)) && ` (הורדת מברירת המחדל: ${TRUST_STOPS[p.trust].filter((s) => stopsOff.includes(s)).map((s) => AUTOPILOT_STOPS[s]).join(' · ')})`}
        </p>
      </div>
      <div className="ap-policy-grid">
        <label className="field">
          <span className="field-label">תקרת קרדיטים להפקה</span>
          <input type="number" min={0} value={p.capCredits} onChange={(e) => onChange({ capCredits: num(e.target.value) })} />
          <span className="field-hint">{p.capCredits ? `עד ${fmtCredits(p.capCredits)}` : 'אפס: לא יוצא אף קרדיט'}</span>
        </label>
        <label className="field">
          <span className="field-label">תקרה יומית</span>
          <input type="number" min={0} value={p.dailyCredits} onChange={(e) => onChange({ dailyCredits: num(e.target.value) })} />
          <span className="field-hint">{p.dailyCredits ? `עד ${fmtCredits(p.dailyCredits)} ביום` : 'אפס: רק התקרה הכוללת'}</span>
        </label>
        <label className="field">
          <span className="field-label">מקסימום לג'וב בודד</span>
          <input type="number" min={0} value={p.maxJobCredits} onChange={(e) => onChange({ maxJobCredits: num(e.target.value) })} />
          <span className="field-hint">ג'וב יקר מ-{fmtCredits(p.maxJobCredits)} תמיד עוצר ושואל</span>
        </label>
      </div>
      <div className="stack gap-s">
        <b>תקרה לכל משפחת מודלים בהפקה</b>
        <span className="muted small">מעבר לתקרה של משפחה הטייס עוצר ושואל אותך: להעלות, להשהות או להחליף מודל. רק אתה משנה את התקרות האלה.</span>
        <div className="ap-policy-grid">
          {CAPPED_FAMILIES.map((f) => (
            <label key={f} className="field">
              <span className="field-label">{MODEL_FAMILY_LABELS[f]}</span>
              <input type="number" min={0} value={p.modelCaps[f]} onChange={(e) => onChange({ modelCaps: { ...p.modelCaps, [f]: num(e.target.value) } })} />
              <span className="field-hint">{p.modelCaps[f] ? `עד ${fmtCredits(p.modelCaps[f])}` : 'אפס: לא יוצא קרדיט על המשפחה הזאת'}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="ap-policy-grid">
        <div className="field">
          <span className="field-label">מסלול ג'נרציה</span>
          <div className="chips">
            <button type="button" className={`chip ${p.route === 'unlimited' ? 'chip-on' : ''}`} onClick={() => onChange({ route: 'unlimited' })}>
              אנלימיטד (חינם, איטי)
            </button>
            <button type="button" className={`chip ${p.route === 'credits' ? 'chip-on' : ''}`} onClick={() => onChange({ route: 'credits' })}>
              קרדיטים (מהיר, עד התקרה)
            </button>
          </div>
        </div>
        <div className="field">
          <span className="field-label">אישור הלקוח לתסריט</span>
          <div className="chips">
            <button type="button" className={`chip ${p.clientApproval === 'wait' ? 'chip-on' : ''}`} onClick={() => onChange({ clientApproval: 'wait' })}>
              מחכים ללקוח
            </button>
            <button type="button" className={`chip ${p.clientApproval === 'skip' ? 'chip-on' : ''}`} onClick={() => onChange({ clientApproval: 'skip' })}>
              ממשיכים בלי לחכות ללקוח
            </button>
          </div>
        </div>
        <div className="field">
          <span className="field-label">מודלים שרק אתה מריץ</span>
          <div className="chips">
            {(
              [
                ['ask', 'עוצר ושואל'],
                ['replace', 'מחליף במודל ברירת המחדל'],
                ['allow', `הטייס מריץ גם אותם, עד ${fmtCredits(p.modelCaps.seedance)} על Seedance`],
              ] as const
            ).map(([k, label]) => (
              <button key={k} type="button" className={`chip ${p.ownerOnlyModels === k ? 'chip-on' : ''}`} onClick={() => onChange({ ownerOnlyModels: k })}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="ap-policy-grid">
        <div className="field">
          <span className="field-label">מעבר ריאליזם על הפריימים</span>
          <div className="chips">
            <button type="button" className={`chip ${!p.realismPass ? 'chip-on' : ''}`} onClick={() => onChange({ realismPass: false })}>
              כבוי
            </button>
            <button type="button" className={`chip ${p.realismPass ? 'chip-on' : ''}`} onClick={() => onChange({ realismPass: true })}>
              פעיל: סוכן בודק כל פריים ואתה בוחר לכל שוט
            </button>
          </div>
          <span className="field-hint">כשפעיל, תחנת התמונות מחכה לך בלי מועד. רק אתה מפעיל.</span>
        </div>
        <label className="field">
          <span className="field-label">מחיר מאושר לשוט ליפסינק</span>
          <input type="number" min={0} max={2000} value={p.lipsyncCredits} onChange={(e) => onChange({ lipsyncCredits: Math.min(2000, num(e.target.value)) })} />
          <span className="field-hint">
            {p.lipsyncCredits ? `עד ${fmtCredits(p.lipsyncCredits)} לשוט (Intone), בתוך התקרות` : 'אפס: הטייס שואל אותך על המחיר לפני הליפסינק הראשון'}
          </span>
        </label>
      </div>
    </section>
  );
}

function PlanCard({ plan, trust, stale }: { plan: AutopilotPlan; trust: TrustLevel; stale: boolean }) {
  return (
    <section className="card stack">
      <div className="row between wrap">
        <h2>התוכנית</h2>
        <span className="small">
          {plan.shots} שוטים · הערכה: <b>{fmtCredits(plan.credits)}</b>
          {plan.capCredits > 0 && ` מתוך תקרה של ${fmtCredits(plan.capCredits)}`}
          {plan.minutes > 0 && ` · כ-${plan.minutes >= 90 ? `${Math.round(plan.minutes / 6) / 10} שעות` : `${Math.round(plan.minutes)} דקות`}`}
        </span>
      </div>
      {stale && <p className="muted small">התוכנית מחושבת לפי ההגדרות השמורות. שמור כדי לעדכן אותה.</p>}
      {plan.capPreset && (
        <p className="small">
          תקרה לפי סוג: <b>{plan.capPreset.label}</b>, {fmtCredits(plan.capPreset.credits)}
          {plan.capPreset.why && <span className="muted"> · {plan.capPreset.why}</span>}
          {plan.capPreset.studioCap !== null && (
            <span>
              {' · '}תקרת הסטודיו: <b>{fmtCredits(plan.capPreset.studioCap)}</b>
              {plan.capPreset.studioCap < plan.capPreset.credits && <span className="muted"> (נמוכה יותר, ולכן היא בתוקף)</span>}
            </span>
          )}
          <span className="muted">
            {plan.capPreset.applied ? ' · זו התקרה של ההפקה, אפשר לשנות אותה בשאלת התקרה' : ' · לא בתוקף: נקבעה תקרה אחרת או שההפקה באנלימיטד'}
          </span>
        </p>
      )}
      {plan.overCap && <Tag tone="danger">ההערכה גבוהה מהתקרה</Tag>}
      <div className="ap-plan-wrap"><table className="simple-table ap-plan">
        <thead>
          <tr>
            <th>שלב</th>
            <th>מה יקרה</th>
            <th>עלות משוערת</th>
            <th>עצירה</th>
          </tr>
        </thead>
        <tbody>
          {plan.steps.map((s) => (
            <tr key={s.key}>
              <td>
                {s.label}
                {s.needsPc && (
                  <span className="muted small" title="השלב הזה צריך את המחשב דלוק">
                    {' '}
                    · צריך מחשב
                  </span>
                )}
              </td>
              <td className="muted small">{s.what}</td>
              <td className="small">{s.credits ? fmtCredits(s.credits) : 'ללא עלות'}</td>
              <td>{s.stop ? <Tag tone="warn">עוצר לאישור</Tag> : <span className="muted small">ממשיך</span>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <p className="muted small">רמת אמון {trust}: {TRUST_LABELS[trust].what}</p>
      {plan.warnings.length > 0 && (
        <ul className="action-list">
          {plan.warnings.map((w) => (
            <li key={w} className="row gap-s small">
              <Icon n="alert" /> <span>{w}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------- תחנות הסטודיו: מצב צל ---------- */

/** לכל תחנה: כמה מ-20 התשובות האחרונות שלך הסכימו עם ההמלצה. 18 ומעלה = הצעה להוריד אותה מברירת המחדל; רק אתה לוחץ */
function StopsCard({ stops, onDone }: { stops: StopAgreement[]; onDone: () => Promise<void> }) {
  const act = useAction();
  const set = async (stop: AutopilotStop, off: boolean) => {
    if (await act.run(() => api.post(`/api/autopilot/stops/${stop}`, { off }))) await onDone();
  };
  return (
    <section className="card stack" dir="rtl">
      <div>
        <h2>תחנות הסטודיו</h2>
        <p className="muted small">
          בכל תחנה: כמה מ-{SHADOW_WINDOW} התשובות האחרונות שלך הסכימו עם ההמלצה של הטייס, בכל הפרויקטים. מ-{SHADOW_AGREE} ומעלה אפשר להוריד את התחנה מברירת המחדל. הסרטון הסופי תמיד
          עוצר.
        </p>
      </div>
      <ul className="action-list">
        {stops.map((s) => (
          <li key={s.stop} className="row between wrap gap-s">
            <span>
              <b>{s.label}</b>{' '}
              <span className="muted small">
                {s.total ? `הסכמה ${s.agreed} מתוך ${s.total}` : 'עוד אין תשובות'}
                {s.total > 0 && s.total < SHADOW_WINDOW && ` (צריך ${SHADOW_WINDOW} תשובות)`}
              </span>{' '}
              {s.off && <Tag tone="neutral">הורדה מברירת המחדל</Tag>}
              {s.suggest && <Tag tone="ok">הצעה: אפשר להוריד את התחנה</Tag>}
            </span>
            {s.off ? (
              <button className="btn btn-sm" disabled={act.busy} onClick={() => set(s.stop, false)}>
                החזר את התחנה
              </button>
            ) : (
              s.suggest && (
                <ConfirmButton disabled={act.busy} confirmLabel="הטייס לא יעצור כאן ברמות האמון. לחץ שוב" onConfirm={() => set(s.stop, true)}>
                  הורד מברירת המחדל
                </ConfirmButton>
              )
            )}
          </li>
        ))}
      </ul>
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}

/* ---------- הרצה אחרונה שהסתיימה ---------- */

function LastRun({ run, log }: { run: RunInfo; log: AutopilotLogEntry[] }) {
  return (
    <section className="card stack">
      <div className="row between wrap">
        <h2>
          הרצה אחרונה: <Tag tone={run.status === 'done' ? 'ok' : 'neutral'}>{AUTOPILOT_STATUS_LABELS[run.status]}</Tag>
        </h2>
        <span className="muted small">
          התחילה {fmtDateTime(run.startedAt)}
          {run.finishedAt && ` · הסתיימה ${fmtDateTime(run.finishedAt)}`} · הוצאה: {fmtCredits(run.spentCredits)}
        </span>
      </div>
      {run.reason && <p className="small">{run.reason}</p>}
      <LogList log={log} />
    </section>
  );
}

/* ---------- בזמן הרצה ---------- */

function LiveRun({ projectId, data: d, reload }: { projectId: string; data: RunViewData; reload: () => Promise<void> }) {
  const run = d.run!;
  const act = useAction();
  const control = async (what: 'pause' | 'resume' | 'stop') => {
    if (await act.run(() => api.post(`/api/projects/${projectId}/autopilot/${what}`))) await reload();
  };
  const tone = run.status === 'waiting' ? 'warn' : run.status === 'paused' ? 'neutral' : 'info';
  return (
    <>
      <section className="card stack ap-status">
        <div className="row between wrap">
          <div className="stack-xs">
            <div className="row gap-s wrap">
              <Tag tone={tone}>{AUTOPILOT_STATUS_LABELS[run.status]}</Tag>
              <b>{AUTOPILOT_STEP_LABELS[run.step]}</b>
              {run.waitingFor && <span className="muted small">· {WAIT_LABELS[run.waitingFor]}</span>}
            </div>
            {run.reason && <span>{run.reason}</span>}
          </div>
          <div className="row gap-s">
            {run.status === 'paused' ? (
              <button className="btn btn-sm btn-primary" disabled={act.busy} onClick={() => control('resume')}>
                <Icon n="play" /> המשך
              </button>
            ) : (
              <button className="btn btn-sm" disabled={act.busy} onClick={() => control('pause')}>
                <Icon n="pause" /> השהה
              </button>
            )}
            <ConfirmButton disabled={act.busy} onConfirm={() => control('stop')} confirmLabel="לעצור את הטייס? לחץ שוב">
              <Icon n="stop" /> עצור
            </ConfirmButton>
          </div>
        </div>
        <Workers workers={d.workers} />
        <InlineError error={act.error} onClose={act.clearError} />
      </section>

      {d.question && <QuestionCard key={d.question.key} projectId={projectId} q={d.question} reload={reload} />}

      <Budget run={run} budget={d.budget} />
      <Trace steps={d.steps} />
      <section className="card stack">
        <h2>יומן</h2>
        <LogList log={d.log} />
      </section>
    </>
  );
}

function Workers({ workers }: { workers: WorkerBeat[] }) {
  if (!workers.length) return null;
  const online = workers.filter((w) => w.online).length;
  return (
    <div className="row gap-s wrap small ap-workers">
      <span className="muted">
        עובדים מחוברים: {online} מתוך {workers.length}
      </span>
      {workers.map((w) => (
        <span key={w.name} className="row gap-s" title={w.info || (w.at ? `נשמע לאחרונה ${fmtRelative(w.at)}` : 'לא נשמע')}>
          <span className={`ap-dot ${w.online ? 'on' : ''}`} aria-hidden />
          {WORKER_LABELS[w.name] ?? `עובד ${w.name}`}
        </span>
      ))}
    </div>
  );
}

function Budget({ run, budget }: { run: RunInfo; budget: RunViewData['budget'] }) {
  const cap = budget?.cap ?? run.policy.capCredits;
  const spent = budget?.spent ?? run.spentCredits;
  const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
  return (
    <section className="card stack">
      <div className="row between wrap">
        <h2>תקציב</h2>
        <span className="small">
          יצאו {fmtCredits(spent)} {cap > 0 ? `מתוך ${fmtCredits(cap)}` : '· תקרה 0: לא יוצא קרדיט'}
        </span>
      </div>
      {cap > 0 && <Progress value={pct} />}
      {budget && budget.daily > 0 && (
        <span className="muted small">
          היום: {fmtCredits(budget.today)} מתוך {fmtCredits(budget.daily)}
        </span>
      )}
      <span className="muted small">מסלול: {run.policy.route === 'credits' ? 'קרדיטים' : 'אנלימיטד'} · ג'וב מעל {fmtCredits(run.policy.maxJobCredits)} עוצר ושואל</span>
    </section>
  );
}

function Trace({ steps }: { steps: AutopilotStepView[] }) {
  if (!steps.length) return null;
  return (
    <section className="card stack">
      <h2>שלבים</h2>
      <ol className="ap-trace">
        {steps.map((s) => (
          <li key={s.key} className={`ap-trace-${s.status}`}>
            <Tag tone={STEP_TONE[s.status]}>{STEP_STATUS_HE[s.status]}</Tag>
            <b>{s.label}</b>
            {s.detail && <span className="muted small">{s.detail}</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function LogList({ log }: { log: AutopilotLogEntry[] }) {
  const [all, setAll] = useState(false);
  if (!log.length) return <p className="muted small">אין עדיין רישומים.</p>;
  // השרת מחזיר מהחדש לישן
  const shown = all ? log : log.slice(0, 8);
  return (
    <div className="stack gap-s">
      <ul className="action-list ap-log">
        {shown.map((e) => (
          <li key={e.id} className="row gap-s">
            <Tag tone={LOG_TONE[e.kind]}>{LOG_HE[e.kind]}</Tag>
            <span className="muted small">{AUTOPILOT_STEP_LABELS[e.step]}</span>
            <span className="grow">{iconText(e.message)}</span>
            <span className="muted small" title={fmtDateTime(e.at)}>
              {fmtRelative(e.at)}
            </span>
          </li>
        ))}
      </ul>
      {log.length > 8 && (
        <button className="btn-link small" onClick={() => setAll((x) => !x)}>
          {all ? 'הצג פחות' : `הצג הכול (${log.length})`}
        </button>
      )}
    </div>
  );
}

/* ---------- שאלה פתוחה ---------- */

function useNow(ms: number, on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, on]);
  return now;
}

function QuestionCard({ projectId, q, reload }: { projectId: string; q: AutopilotQuestion; reload: () => Promise<void> }) {
  const act = useAction();
  const [note, setNote] = useState('');
  const [chips, setChips] = useState<string[]>([]);
  const [shotNotes, setShotNotes] = useState<Record<string, string>>({});
  // בחירה לכל שוט (מעבר ריאליזם): מתחילה מההמלצה של הסוכן
  const [shotPicks, setShotPicks] = useState<Record<string, ShotPick>>(() =>
    Object.fromEntries((q.shots ?? []).filter((s) => s.pick).map((s) => [s.shotId, s.pick as ShotPick])),
  );
  const picking = !!q.shotPicks?.length;
  const [confirming, setConfirming] = useState<string | null>(null);
  const locked = isLockedQuestion(q);
  // שאלה נעולה (כסף, תחנה מוגנת) או תקלה לא ממשיכה לבד גם אם הגיע עם מועד
  const timed = !!q.deadline && !locked && q.type !== 'ops';
  const now = useNow(15_000, timed);
  const left = timed ? countdownText(q.deadline!, now) : null;

  const send = async (chosen: string, ownerConfirmed = false) => {
    const shots = picking
      ? (q.shots ?? []).map((s) => ({ shotId: s.shotId, note: (shotNotes[s.shotId] ?? '').trim(), ...(shotPicks[s.shotId] ? { pick: shotPicks[s.shotId] } : {}) }))
      : Object.entries(shotNotes)
          .filter(([, n]) => n.trim())
          .map(([shotId, n]) => ({ shotId, note: n.trim() }));
    const ok = await act.run(() =>
      api.post(`/api/projects/${projectId}/autopilot/answer`, { key: q.key, chosen, note: note.trim(), chips, shots, ...(ownerConfirmed ? { ownerConfirmed: true } : {}) }),
    );
    setConfirming(null);
    if (ok) await reload();
  };
  const choose = (id: string) => (locked ? setConfirming(id) : void send(id));
  const label = (id: string) => q.options.find((o) => o.id === id)?.label ?? id;
  // בשאלת תשלום: השהיה והחלפה למודל ברירת המחדל לא מוציאות כסף
  const noSpend = (id: string) => id === 'pause' || id === 'replace';

  return (
    <section className="card stack ap-question">
      <div className="row between wrap">
        <h2>{q.title}</h2>
        {locked ? <Tag tone="danger">דורש אישור מפורש שלך</Tag> : <Tag tone="warn">מחכה לך</Tag>}
      </div>
      {q.text && <p className="ap-q-text">{q.text}</p>}
      {q.why && (
        <p className="small">
          <span className="muted">למה ההמלצה: </span>
          {q.why}
        </p>
      )}
      {q.cost && (
        <p className="small">
          עלות ההמלצה: <b>{fmtCredits(q.cost.credits)}</b>
        </p>
      )}
      {q.items.length > 0 && (
        <div className="chips">
          {q.items.map((it) => (
            <a key={it.link + it.label} className="chip" href={it.link} target="_blank" rel="noreferrer">
              {it.label}
            </a>
          ))}
        </div>
      )}
      {q.shots && q.shots.length > 0 && (
        <div className="stack gap-s">
          <b className="small">{picking ? 'מה עושים בכל שוט (ההמלצה של הסוכן מסומנת), והערה לא חובה' : 'הערה לכל שוט (לא חובה)'}</b>
          {q.shots.map((s) => (
            <div key={s.shotId} className="stack gap-s" dir="rtl" style={{ textAlign: 'right' }}>
              {/* div ולא label: label היה מעביר לחיצה על "שוט N" לכפתור הבחירה הראשון ("לשדרג") */}
              <div className="row gap-s">
                <span className="small ap-shot-label">{`שוט ${s.number}`}</span>
                {picking && (
                  <span className="chips">
                    {q.shotPicks!.map((o) => (
                      <button
                        key={o.id}
                        type="button"
                        className={`chip ${shotPicks[s.shotId] === o.id ? 'chip-on' : ''}`}
                        onClick={() => setShotPicks((m) => ({ ...m, [s.shotId]: o.id }))}
                      >
                        {o.label}
                      </button>
                    ))}
                  </span>
                )}
                <input
                  className="grow"
                  aria-label={`הערה לשוט ${s.number}`}
                  value={shotNotes[s.shotId] ?? ''}
                  onChange={(e) => setShotNotes((m) => ({ ...m, [s.shotId]: e.target.value }))}
                />
              </div>
              {s.detail && <span className="muted small">{s.detail}</span>}
            </div>
          ))}
        </div>
      )}
      {q.allowNote && (
        <>
          {q.chips.length > 0 && (
            <div className="chips">
              {q.chips.map((c) => {
                const on = chips.includes(c);
                return (
                  <button key={c} type="button" className={`chip ${on ? 'chip-on' : ''}`} onClick={() => setChips((x) => (on ? x.filter((y) => y !== c) : [...x, c]))}>
                    {c}
                  </button>
                );
              })}
            </div>
          )}
          <textarea rows={2} placeholder="הערה חופשית (נשלחת לסבב התיקון)" value={note} onChange={(e) => setNote(e.target.value)} />
        </>
      )}
      <div className="row gap-s wrap">
        {orderedOptions(q.options, q.recommended).map((o) => {
          const rec = o.id === q.recommended;
          return (
            <button key={o.id} className={`btn ${rec ? 'btn-primary' : o.danger ? 'btn-danger-ghost' : ''}`} disabled={act.busy} onClick={() => choose(o.id)}>
              {o.label}
              {rec && <span className="ap-rec"> · מומלץ</span>}
            </button>
          );
        })}
      </div>
      {/* רק כשיש שעון — "לא ימשיך בלי תשובה" הוא ברירת המחדל של כל שאלה, ולא צריך להופיע בכל אחת */}
      {timed && <p className="muted small">{left ? `ימשיך עם ההמלצה בעוד ${left}` : 'הזמן עבר: ממשיך עם ההמלצה בסיבוב הבא'}</p>}
      <InlineError error={act.error} onClose={act.clearError} />
      {confirming && (
        <Modal title="אישור מפורש" onClose={() => setConfirming(null)}>
          <div className="stack">
            <p>
              {q.type !== 'payment'
                ? 'זו תחנה מוגנת: הטייס לא ממשיך ממנה בלי אישור שלך.'
                : noSpend(confirming)
                  ? 'האפשרות הזאת לא מוציאה כסף.'
                  : 'האפשרות הזאת מאשרת הוצאת כסף.'}{' '}
              בחרת: <b>{label(confirming)}</b>
            </p>
            {q.type === 'payment' && q.cost && !noSpend(confirming) && (
              <p className="small">עלות הג'וב שעצר: {fmtCredits(q.cost.credits)}. התקרה של ההפקה עדיין שומרת עליך.</p>
            )}
            <div className="row gap-s">
              <button className="btn btn-primary" disabled={act.busy} onClick={() => send(confirming, true)}>
                כן, אני מאשר
              </button>
              <button className="btn btn-ghost" onClick={() => setConfirming(null)}>
                ביטול
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
