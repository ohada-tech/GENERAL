import { hfCostLabel, mediaEngine, STAGE_BY_KEY, type CostEstimate, type Media, type MediaKind, type Shot } from '@apos/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { ConfirmButton, Empty, ErrorBox, InlineError, Loading, Modal, MoreMenu, Tag } from '../components/ui';
import { api, isCloud, thumbUrl, useAction, useApi } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import type { TabProps } from './ProjectPage';
import { AutoVoiceStage } from '../components/AutoVoice';
import { Icon } from '../components/Icon';
import { HfRouteToggle, hfRouteCost } from '../components/HfRoute';
import { AgentStageControls, QaBadge, useAgentTasks, type AgentTask } from '../components/AgentTasks';
import { AnimationRunPanel } from '../components/AnimationRunPanel';
import { ApproveBoardButton, type BoardImages } from '../components/ApproveBoard';
import { LikeButton } from '../components/LikeButton';
import '../shot-history.css';
import '../cut-room.css';

type Stage = 'images' | 'animation' | 'audio' | 'editing' | 'delivery';

interface StageView {
  stage: Stage;
  gate: { startedAt: string | null; approvedAt: string | null; approvedBy: string | null } | null;
  items: Array<{ kind: MediaKind; shotId: string | null; credits: number; label: string; media: Media | null }>;
  canStart: boolean;
  blockedReason: string | null;
  pendingEstimate: CostEstimate;
  fullEstimate: CostEstimate;
  /** בהיגספילד: כמה השלב עולה בקרדיטים (באנלימיטד 0 בפועל) */
  hfCredits?: number;
  /** ההרצה האחרונה בהיגספילד בלחיצה (העובד במחשב) */
  hfRun?: { id: string; scope: 'pilot' | 'all'; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; total: number; done: number; credits: number; error: string } | null;
}

interface Overview {
  stages: StageView[];
  shots: Shot[];
  spentUsd: number;
  budgetUsd: number;
  kieConfigured: boolean;
  generator: 'kie' | 'higgsfield';
  hfRoute: 'unlimited' | 'credits';
  aspect: { image: string; video: string; out: { w: number; h: number } };
  autoAdvance: boolean;
}

const num = (st: Stage) => STAGE_BY_KEY[st].number;
const TITLE: Record<Stage, { n: string; title: string; what: string }> = {
  images: { n: '', title: 'תמונות השוטים', what: 'תמונה לכל שוט מהפרומפט שלו. אישור התמונות פותח את ההנפשה' },
  animation: { n: num('animation'), title: 'הנפשה', what: 'כל תמונה מאושרת הופכת לקליפ לפי פרומפט התנועה של השוט' },
  audio: { n: num('audio'), title: 'קריינות', what: 'קריינות מהתסריט המאושר ומוזיקת רקע. קול וטייקים של הקריינות — בלשונית "קריינות"' },
  editing: { n: '', title: 'הסרטון הסופי', what: 'חיבור הקליפים לפי הסדר, חיתוך לאורך השוטים, קריינות ומוזיקה מונמכת — בשרת, ללא עלות' },
  delivery: { n: num('delivery'), title: 'מסירה', what: 'הורדת הסרטון, שליחה ללקוח וסימון האישור שלו' },
};
const NEXT: Partial<Record<Stage, Stage>> = { images: 'animation', animation: 'audio', audio: 'editing', editing: 'delivery' };
const STATUS: Record<Media['status'], [string, string]> = {
  generating: ['info', 'נוצר…'],
  ready: ['warn', 'ממתין לאישור'],
  approved: ['ok', 'מאושר'],
  rejected: ['neutral', 'הוחלף'],
  failed: ['danger', 'נכשל'],
};
const usd = (n: number) => `$${n.toFixed(2)}`;
const fileUrl = (m: Media) => `/api/media/${m.id}/file`;

/** נתוני ההפקה והפעולות עליהם — משותף ללשונית ההפקה ולסטורי בורד (שבו נמצא שלב יצירת התמונות) */
export function useProduction(detail: TabProps['detail'], reload: TabProps['reload']) {
  const { project } = detail;
  const prod = useApi<Overview>(`/api/projects/${project.id}/production`, { pollMs: 4000 });
  const agent = useAgentTasks(project.id);
  const act = useAction();
  const refresh = async () => {
    await Promise.all([prod.reload(), reload()]);
  };
  const run = async (fn: () => Promise<unknown>) => {
    await act.run(fn);
    await refresh();
  };
  const o = prod.data;
  const upload = (kind: MediaKind, shotId: string | null, file: File) =>
    run(() => api.upload(`/api/projects/${project.id}/media/upload?kind=${kind}${shotId ? `&shotId=${shotId}` : ''}&source=${o?.generator === 'higgsfield' ? 'higgsfield-unlimited' : 'manual'}`, file));
  const onItem = (path: string, body?: unknown) => run(() => api.post(path, body));
  return { prod, agent, act, refresh, run, upload, onItem };
}

type Production = ReturnType<typeof useProduction>;

/** כרטיס שלב (בלי רשת התוצרים) עם כל כפתורי השלב — לשימוש בסטורי בורד לשלב התמונות */
function stageCardProps(st: Stage, o: Overview, p: Production, detail: TabProps['detail']) {
  const { project } = detail;
  const byStage = Object.fromEntries(o.stages.map((s) => [s.stage, s])) as Record<Stage, StageView>;
  return {
    view: byStage[st],
    next: NEXT[st] ? byStage[NEXT[st]!] : undefined,
    autoAdvance: o.autoAdvance,
    aspect: o.aspect.image,
    busy: p.act.busy,
    shotNo: (id: string | null) => o.shots.find((s) => s.id === id)?.number,
    shots: o.shots,
    finalMedia: byStage.editing?.items[0]?.media ?? null,
    onStart: () => p.run(() => api.post(`/api/projects/${project.id}/production/${st}/start`)),
    onApprove: () => p.run(() => api.post(`/api/projects/${project.id}/production/${st}/approve`, {})),
    onReopen: () => p.run(() => api.post(`/api/projects/${project.id}/production/${st}/reopen`)),
    onDoneExternally: () => p.run(() => api.post(`/api/projects/${project.id}/production/${st}/done-externally`, {})),
    onItem: p.onItem,
    onUpload: p.upload,
    external: o.generator === 'higgsfield',
    hfRoute: o.hfRoute,
    projectId: project.id,
    agentTasks: p.agent.data ?? [],
    onAgentChanged: async () => {
      await p.agent.reload();
      await p.refresh();
    },
    onHfRun: (scope: 'pilot' | 'all', extra?: { faces: true; model: string }) => p.run(() => api.post(`/api/projects/${project.id}/production/${st}/hf-run`, { scope, ...extra })),
  };
}

/** תמונות השוטים, בתוך הסטורי בורד: כותרת וכפתורים. התמונות עצמן בכרטיסי השוטים */
/** slot: הסרגל הדביק של הסטורי בורד — הכפתורים מוצגים בו ונשארים בגלילה */
export function ImagesStageBar({ p, detail, board, slot }: { p: Production; detail: TabProps['detail']; board?: BoardImages; slot?: HTMLElement | null }) {
  const o = p.prod.data;
  const v = o?.stages.find((s) => s.stage === 'images');
  // הסטורי בורד עוד פתוח ואין תמונות (גם לא תמונות שעל השוטים עצמם): אין מה לעשות בשלב הזה, והשוטים עולים למעלה
  if (!o || (v && !board?.withImage && !v.canStart && !v.gate?.approvedAt && !v.items.some((i) => i.media))) return null;
  return (
    <>
      <StageCard {...stageCardProps('images', o, p, detail)} hideGrid board={board} slot={slot} />
      <InlineError error={p.act.error} onClose={p.act.clearError} />
    </>
  );
}

/** מתחת לתמונה של כל שוט בסטורי בורד: סטטוס התמונה וכל הפעולות עליה (אשר, תקן, וריאציות, השוואה, העלאה) */
/** shotApproved: השוט כבר מסומן "מאושר" בכותרת הכרטיס — אז תמונה מאושרת לא מציגה "מאושר" שני, רק סטטוס שונה (ממתין, נכשל...) */
export function ShotFrameControls({ p, shotId, shotApproved }: { p: Production; shotId: string; shotApproved?: boolean }) {
  const o = p.prod.data;
  const view = o?.stages.find((s) => s.stage === 'images');
  const it = view?.items.find((i) => i.shotId === shotId);
  if (!o || !view || !it) return null;
  const approved = !!view.gate?.approvedAt;
  const canUpload = view.canStart && !approved;
  const external = o.generator === 'higgsfield';
  if (!it.media)
    return view.canStart ? (
      <>
        <div className="shot-frame row between gap-s wrap">
          <span className="small muted">תמונה: {external ? 'ממתין ל-Higgsfield' : 'טרם נוצרה'}</span>
          {canUpload && <UploadButton kind="frame" onFile={(f) => void p.upload('frame', shotId, f)} />}
        </div>
        <ShotFixHistory shotId={shotId} />
      </>
    ) : null;
  const m = it.media;
  const [tone, text] = STATUS[m.status];
  return (
    <div className={`shot-frame st-${m.status}`}>
      <strong className="small">
        תמונה <span className="muted">v{m.version}</span>
      </strong>
      {m.status === 'failed' && <div className="small error-text">{m.error}</div>}
      <QaBadge qa={(m.params as { qa?: { verdict: 'pass' | 'fail'; note: string } } | undefined)?.qa} />
      <MediaControls
        m={m}
        aspect={o.aspect.image}
        locked={approved}
        busy={p.act.busy}
        onItem={(path, body) => void p.onItem(path, body)}
        onUpload={canUpload ? (f) => void p.upload('frame', shotId, f) : undefined}
        external={external}
        lead={shotApproved && m.status === 'approved' ? undefined : <Tag tone={tone}>{text === 'מאושר' ? <>תמונה מאושרת <Icon n="check" /></> : text}</Tag>}
      />
      <ShotFixHistory shotId={shotId} signal={`${m.id}:${m.status}:${m.version}`} />
    </div>
  );
}

interface ShotHistoryData {
  running: Array<{ text: string; state: 'queued' | 'running'; since: string }>;
  items: Array<{ at: string; kind: 'note' | 'revised' | 'redo' | 'run' | 'take'; text: string; state?: string; version?: number }>;
  /** התיקון האחרון לא רץ — הסיבה, ו-taskId כשאפשר "↻ הרץ שוב" */
  stuck?: { at: string; reason: string; taskId: string | null; jobId?: string | null } | null;
}
const HIST_ICON: Record<ShotHistoryData['items'][number]['kind'], string> = { note: 'pen', redo: 'pen', revised: 'wand', run: 'play', take: 'image' };
const HIST_STATE: Record<string, [string, string]> = {
  queued: ['muted', 'בתור'],
  running: ['muted', 'רץ עכשיו'],
  done: ['hs-ok', 'הסתיים'],
  partial: ['hs-warn', 'הסתיים חלקית'],
  failed: ['hs-bad', 'נכשל'],
  blocked: ['hs-bad', 'נעצר'],
  cancelled: ['muted', 'בוטל'],
};

/**
 * בכרטיס השוט: מה רץ עליו עכשיו ברקע (שורה בולטת עם ספינר), והיסטוריית התיקונים — הערות, מה Claude שינה,
 * הרצות בהיגספילד ומה יצא מהן, והטייקים שנוצרו. signal משתנה כשהטייק משתנה (נשלח תיקון) → טעינה מיידית.
 */
function ShotFixHistory({ shotId, signal }: { shotId: string; signal?: string }) {
  const [open, setOpen] = useState(false);
  const [busyNow, setBusyNow] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryErr, setRetryErr] = useState('');
  const { data, reload } = useApi<ShotHistoryData>(`/api/shots/${shotId}/history`, { pollMs: busyNow ? 5000 : 30000 });
  useEffect(() => setBusyNow((data?.running.length ?? 0) > 0), [data]);
  useEffect(() => {
    if (signal) void reload();
  }, [signal, reload]);
  if (!data) return null;
  const fixes = data.items.filter((i) => i.kind !== 'take').length;
  const retry = async (url: string) => {
    setRetrying(true);
    setRetryErr('');
    try {
      await api.post(url);
      await reload();
    } catch (e) {
      setRetryErr(e instanceof Error ? e.message : String(e));
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div className="shot-hist">
      {data.running.map((r, i) => (
        <div key={i} className="shot-hist-running small" title={r.since ? `מאז ${fmtDateTime(r.since)}` : undefined}>
          <span className="spinner" /> {r.state === 'running' ? 'רץ ברקע:' : 'בתור:'} {r.text}
        </div>
      ))}
      {data.stuck && (
        <div className="shot-hist-stuck small" role="alert">
          <div>
            <strong><Icon n="block" /> התיקון לא רץ</strong> <span className="muted">({fmtDateTime(data.stuck.at)})</span>: {data.stuck.reason}
          </div>
          {(data.stuck.jobId || data.stuck.taskId) && (
            <button type="button" className="btn small" disabled={retrying} onClick={() => void retry(data.stuck!.jobId ? `/api/jobs/${data.stuck!.jobId}/retry` : `/api/agent/${data.stuck!.taskId}/retry`)}>
              {retrying ? 'שולח…' : <><Icon n="refresh" /> הרץ שוב</>}
            </button>
          )}
          {retryErr && <div className="error-text">{retryErr}</div>}
        </div>
      )}
      {data.items.length > 0 && (
        <button type="button" className="shot-hist-toggle small" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon n="history" /> היסטוריית תיקונים{fixes ? ` (${fixes})` : ''} {open ? <><Icon n="chevronUp" /></> : <><Icon n="chevronDown" /></>}
        </button>
      )}
      {open && (
        <ol className="shot-hist-list small">
          {data.items.map((it, i) => (
            <li key={i}>
              <span className="shot-hist-ico" aria-hidden>
                <Icon n={HIST_ICON[it.kind]} />
              </span>
              <span className="shot-hist-body">
                <span className="muted">{fmtDateTime(it.at)}</span> · {it.kind === 'note' || it.kind === 'redo' ? <strong>הערה: </strong> : null}
                <span className="shot-hist-text">{it.text}</span>
                {it.state && HIST_STATE[it.state] && <span className={HIST_STATE[it.state][0]}> · {HIST_STATE[it.state][1]}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function ProductionTab({ detail, reload, only }: TabProps & { only?: 'animation' | 'audio' | 'delivery' }) {
  const { project } = detail;
  const p = useProduction(detail, reload);
  const { data, error, loading, reload: reloadProd } = p.prod;
  const act = p.act;
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} onRetry={reloadProd} />;
  const o = data!;
  const byStage = Object.fromEntries(o.stages.map((s) => [s.stage, s])) as Record<Stage, StageView>;
  const imagesView = byStage.images;
  const pct = o.budgetUsd > 0 ? Math.min(100, Math.round((o.spentUsd / o.budgetUsd) * 100)) : 0;

  return (
    <div className="stack">
      <section className="card prod-head">
        <div className="row between wrap gap-s">
          <div>
            {!only && <h2>הפקה אוטומטית</h2>}
            <p className="small muted">
              כל שלב רץ לבד ומחכה לאישור שלך. {o.autoAdvance ? 'אישור שלב מפעיל מיד את השלב הבא — העלות מוצגת על כפתור האישור.' : 'המשך אוטומטי כבוי — כל שלב מופעל בלחיצה.'}{' '}
              פורמט: {o.aspect.image} · סרטון סופי {o.aspect.out.w}×{o.aspect.out.h}
            </p>
          </div>
          {o.generator === 'higgsfield' ? (
            // בהיגספילד אין תקרת KIE — מה שנוצל בפועל בקרדיטים (מסונכרן מהמחשב)
            <div className="budget small" title="קרדיטים בהיגספילד שנוצלו בפרויקט (מתעדכן כל 15 דקות)">
              היגספילד: {detail.usage ? `נוצלו ${hfCostLabel(detail.usage.hfCredits)}` : 'עוד לא נמדד'}
            </div>
          ) : (
            <div className="budget">
              <div className="small">
                נוצל {usd(o.spentUsd)} מתוך תקרה של {usd(o.budgetUsd)}
              </div>
              <div className="progress small-progress">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}
        </div>
        {o.generator === 'higgsfield' ? (
          <div className="notice">
            תמונות וקליפים בפרויקט הזה נוצרים ב-Higgsfield: בקש מ-Claude "תריץ תמונות לפרויקט", או העלה בעצמך עם "העלה" בכל שוט. Claude מריץ לפי המסלול שבחרת:
            <HfRouteToggle project={project} onChanged={reload} />
          </div>
        ) : (
          !o.kieConfigured && <div className="notice warn">KIE לא מחובר — לחץ על "מפתחות" בסרגל העליון כדי שהמערכת תוכל ליצור תמונות, וידאו וסאונד.</div>
        )}
        <InlineError error={act.error} onClose={act.clearError} />
      </section>

      {/* התמונות הן חלק מהסטורי בורד: כל תמונה ופעולותיה מתחת לשוט שלה */}
      {!only && <section className={`card prod-stage ${imagesView?.gate?.approvedAt ? 'prod-done' : ''}`}>
        <div className="row between wrap gap-s">
          <div>
            <h2>
              תמונות השוטים {imagesView?.gate?.approvedAt && <Tag tone="ok">אושר <Icon n="check" /></Tag>}
            </h2>
            <p className="small muted">יצירת התמונות, האישור והתיקונים של כל שוט נמצאים עכשיו בסטורי בורד — מתחת לתמונה של כל שוט.</p>
          </div>
          <Link className="btn" to={`/projects/${project.id}/storyboard`}>
            <Icon n="image" /> לתמונות בסטורי בורד
          </Link>
        </div>
      </section>}

      {only === 'audio' && (
        <AutoVoiceStage
          projectId={project.id}
          onChanged={async () => {
            await Promise.all([reloadProd(), reload()]);
          }}
        />
      )}

      {/* הסרטון הסופי הוא חלק מהמסירה, לא שלב נפרד */}
      {(only === 'delivery' ? (['editing', 'delivery'] as Stage[]) : only ? [only] : (['animation', 'audio', 'editing', 'delivery'] as Stage[])).map((st) => (
        <StageCard key={st} {...stageCardProps(st, o, p, detail)} />
      ))}
    </div>
  );
}

/** הרצה בהיגספילד בלחיצה: פיילוט (שוט אחד) ואז הכל. במסלול אנלימיטד — הסבר איך להריץ */
function HfRunControls(props: {
  view: StageView;
  route: 'unlimited' | 'credits';
  busy: boolean;
  missing: number;
  approved: boolean;
  onRun: (scope: 'pilot' | 'all') => void;
  /** בהנפשה: רק הסטטוס — הכפתורים בפאנל ההנפשה המותאמת */
  statusOnly?: boolean;
}) {
  const { view: v, route } = props;
  const r = v.hfRun;
  if (r && (r.status === 'queued' || r.status === 'running'))
    return (
      <Tag tone="info">
        <Icon n="hourglass" /> {r.status === 'queued' ? 'ממתין למחשב…' : `רץ בהיגספילד… ${r.done}/${r.total}`}
      </Tag>
    );
  if (props.approved || !v.canStart || props.missing <= 0) return r?.status === 'failed' ? <Tag tone="danger">ההרצה נכשלה: {r.error.slice(0, 80)}</Tag> : null;
  if (props.statusOnly) return r?.status === 'failed' ? <Tag tone="danger">ההרצה הקודמת נכשלה: {r.error.slice(0, 80)}</Tag> : null;
  if (route !== 'credits') return null; // אנלימיטד — Claude מריץ בדפדפן (AgentStageControls)
  const per = v.items.length ? (v.hfCredits ?? 0) / v.items.length : 0;
  const all = per * props.missing;
  const label = (c: number) => `~${Math.round(c * 10) / 10} קרדיטים (${(c * 0.04).toFixed(2)})`;
  const pilotDone = !!r && r.scope === 'pilot' && r.status === 'done';
  return (
    <>
      {r?.status === 'failed' && <Tag tone="danger">ההרצה הקודמת נכשלה: {r.error.slice(0, 80)}</Tag>}
      {/* קרדיטים: אישור בלחיצה שנייה על אותו כפתור — בלי חלון קופץ */}
      <ConfirmButton className={`btn ${pilotDone ? '' : 'btn-primary'}`} disabled={props.busy} onConfirm={() => props.onRun('pilot')} confirmLabel={`לחץ שוב להרצה · ${label(per)}`}>
        <Icon n="play" /> פיילוט: שוט אחד · {label(per)}
      </ConfirmButton>
      <ConfirmButton className={`btn ${pilotDone ? 'btn-primary' : ''}`} disabled={props.busy} onConfirm={() => props.onRun('all')} confirmLabel={`לחץ שוב להרצה · ${label(all)}`}>
        <Icon n="play" /> הרץ הכל ({props.missing}) · {label(all)}
      </ConfirmButton>
    </>
  );
}

function StageCard(props: {
  view: StageView;
  next?: StageView;
  autoAdvance: boolean;
  aspect: string;
  busy: boolean;
  shots: Shot[];
  shotNo: (id: string | null) => number | undefined;
  finalMedia: Media | null;
  onStart: () => void;
  onApprove: () => void;
  onReopen: () => void;
  onDoneExternally: () => void;
  onItem: (path: string, body?: unknown) => void;
  onUpload: (kind: MediaKind, shotId: string | null, file: File) => void;
  external: boolean;
  hfRoute: 'unlimited' | 'credits';
  onHfRun: (scope: 'pilot' | 'all', extra?: { faces: true; model: string }) => void;
  projectId: string;
  agentTasks: AgentTask[];
  onAgentChanged: () => Promise<void> | void;
  /** בסטורי בורד: בלי רשת התוצרים — התמונות מוצגות בכרטיסי השוטים */
  hideGrid?: boolean;
  /** התמונות שכבר על השוטים — לכפתור "אשר סטורי בורד קיים" */
  board?: BoardImages;
  /** לאן להעביר את כפתורי השלב (סרגל דביק). בלי slot — הם בכותרת הכרטיס */
  slot?: HTMLElement | null;
}) {
  const navigate = useNavigate();
  const { view: v, next } = props;
  const t = TITLE[v.stage];
  const approved = !!v.gate?.approvedAt;
  const medias = v.items.map((i) => i.media);
  const created = medias.filter(Boolean).length;
  const generating = medias.filter((m) => m?.status === 'generating').length;
  const failed = medias.filter((m) => m && (m.status === 'failed' || m.status === 'rejected')).length;
  const ready = medias.filter((m) => m && (m.status === 'ready' || m.status === 'approved')).length;
  const total = v.items.length;
  const allReady = total > 0 && ready === total;
  const missing = total - created + failed;
  // סינון "רק לייקים" בעמוד ההנפשה: כל ההנפשות שסומנו בלייק, מכל הגרסאות של כל שוט
  const likeStage = v.stage === 'animation' && !props.hideGrid;
  const [likedOnly, setLikedOnly] = useState(() => localStorage.getItem('anim-liked-only') === '1');
  const liked = useApi<Media[]>(likeStage ? `/api/projects/${props.projectId}/media/liked?stage=animation` : null, { pollMs: 5000 });
  const likedList = liked.data ?? [];
  const showLiked = likeStage && likedOnly;

  // יש כבר תמונות בסטורי בורד: האישור שלהן והמעבר להנפשה הם הפעולה הראשית כאן
  const board = props.external && v.stage === 'images' && props.board?.withImage ? props.board : null;
  const boardReady = !!board && !board.blocked;
  const activeIn = (stage: Stage) => props.agentTasks.some((t) => t.stage === stage && t.kind === 'hf_unlimited' && (t.status === 'queued' || t.status === 'running'));
  const hfActive = (s?: StageView) => s?.hfRun?.status === 'queued' || s?.hfRun?.status === 'running';

  const nextHint = !(props.autoAdvance && next && next.stage !== 'delivery' && next.fullEstimate.lines.length)
    ? ''
    : props.external && next.hfCredits
      ? <> <Icon n="arrowLeft" /> {TITLE[next.stage].title} בהיגספילד · {hfRouteCost(props.hfRoute, next.hfCredits)}</>
      : <> <Icon n="arrowLeft" /> יתחיל {TITLE[next.stage].title}{next.fullEstimate.usd > 0 ? ` (~${usd(next.fullEstimate.usd)})` : ''}</>;

  const inBar = (buttons: ReactNode) => (props.slot ? createPortal(buttons, props.slot) : <div className="row gap-s wrap">{buttons}</div>);

  return (
    <section id={`stage-${v.stage}`} className={`card prod-stage ${approved ? 'prod-done' : ''}`}>
      <div className="row between wrap gap-s">
        <div>
          <h2>
            {t.n && <span className="muted">{t.n} </span>}{t.title}{' '}
            {approved ? (
              <Tag tone="ok">אושר <Icon n="check" /></Tag>
            ) : generating ? (
              <Tag tone="info">נוצרים {generating}…</Tag>
            ) : allReady ? (
              <Tag tone="warn">ממתין לאישור שלך</Tag>
            ) : v.stage === 'delivery' && props.finalMedia?.status === 'approved' ? (
              <Tag tone="warn">ממתין לאישור הלקוח</Tag>
            ) : null}
          </h2>
          <p className="small muted">{t.what}</p>
          {v.blockedReason && !approved && <p className="small muted"><Icon n="hourglass" /> {v.blockedReason}</p>}
        </div>
        {inBar(<>
          {likeStage && (likedOnly || likedList.length > 0) && (
            <button
              className={`btn liked-filter${likedOnly ? ' on' : ''}`}
              aria-pressed={likedOnly}
              onClick={() => {
                localStorage.setItem('anim-liked-only', likedOnly ? '0' : '1');
                setLikedOnly(!likedOnly);
              }}
              title={likedOnly ? 'מציג רק הנפשות עם לייק, מכל הגרסאות. לחץ כדי לחזור לתצוגה הרגילה' : 'להציג רק את ההנפשות שסימנת בלייק'}
            >
              {likedOnly ? <><Icon n="heartFill" /></> : <><Icon n="heart" /></>} רק לייקים ({likedList.length})
            </button>
          )}
          {board && (
            <ApproveBoardButton
              projectId={props.projectId}
              board={board}
              approved={approved}
              imagesActive={activeIn('images') || hfActive(v)}
              clips={next?.items ?? []}
              defaultRoute={props.hfRoute}
              hfActive={hfActive(next)}
              agentActive={activeIn('animation')}
              onChanged={props.onAgentChanged}
              onDone={() => navigate(`/projects/${props.projectId}/animation`)}
            />
          )}
          {props.external && (v.stage === 'images' || v.stage === 'animation') && (
            <HfRunControls view={v} route={props.hfRoute} busy={props.busy} missing={missing} approved={approved} onRun={props.onHfRun} statusOnly={v.stage === 'animation'} />
          )}
          {v.stage !== 'delivery' && v.canStart && !approved && missing > 0 && !generating && !(props.external && (v.stage === 'images' || v.stage === 'animation')) && (
            <button className="btn btn-primary" disabled={props.busy} onClick={props.onStart}>
              <Icon n="play" /> {created ? `צור את החסרים (${missing})` : `הפעל — ${total} פריטים`}
              {v.pendingEstimate.usd > 0 ? ` · ~${usd(v.pendingEstimate.usd)}` : ''}
            </button>
          )}
          {v.stage !== 'delivery' && allReady && !approved && !board && (
            <button className="btn btn-primary" disabled={props.busy} onClick={props.onApprove}>
              <Icon n="check" /> אשר {t.title}
              {nextHint}
            </button>
          )}
          {v.stage === 'delivery' && !approved && props.finalMedia?.status === 'approved' && (
            <>
              <a className="btn" href={`${fileUrl(props.finalMedia)}?download=1`}>
                <Icon n="download" /> הורד את הסרטון
              </a>
              <button className="btn btn-primary" disabled={props.busy} onClick={props.onApprove}>
                <Icon n="check" /> הלקוח אישר — סגור פרויקט
              </button>
            </>
          )}
          {!approved && v.stage !== 'delivery' && !generating && (
            <ConfirmButton
              className="btn btn-sm btn-ghost"
              onConfirm={props.onDoneExternally}
              disabled={props.busy}
              confirmLabel="לסמן כבוצע? לחץ שוב"
            >
              <Icon n="check" /> בוצע מחוץ למערכת
            </ConfirmButton>
          )}
          {approved && v.stage !== 'delivery' && (
            <ConfirmButton className="btn btn-sm" onConfirm={props.onReopen} disabled={props.busy} confirmLabel="לפתוח? אישור השלבים הבאים יתבטל">
              פתח מחדש
            </ConfirmButton>
          )}
        </>)}
      </div>

      {props.external && v.stage === 'animation' && v.canStart && !approved && missing > 0 && (
        <AnimationRunPanel
          projectId={props.projectId}
          items={v.items}
          shots={props.shots}
          defaultRoute={props.hfRoute}
          hfActive={!!v.hfRun && (v.hfRun.status === 'queued' || v.hfRun.status === 'running')}
          agentActive={props.agentTasks.some((t) => t.stage === 'animation' && t.kind === 'hf_unlimited' && (t.status === 'queued' || t.status === 'running'))}
          busy={props.busy}
          onChanged={props.onAgentChanged}
        />
      )}

      {props.external && (v.stage === 'images' || v.stage === 'animation') && (
        <AgentStageControls
          hideRun={v.stage === 'animation'}
          quietRun={boardReady}
          slot={props.slot}
          projectId={props.projectId}
          stage={v.stage}
          tasks={props.agentTasks}
          route={props.hfRoute}
          canRun={v.canStart && !approved && missing > 0}
          hasReady={medias.some((m) => m?.status === 'ready')}
          qaFailed={medias.filter((m) => m?.status === 'ready' && (m.params as { qa?: { verdict?: string } }).qa?.verdict === 'fail').length}
          qaPassed={medias.filter((m) => m?.status === 'ready' && (m.params as { qa?: { verdict?: string } }).qa?.verdict === 'pass').length}
          onChanged={props.onAgentChanged}
        />
      )}

      {!props.external && v.pendingEstimate.lines.length > 0 && !created && v.canStart && (
        <div className="small muted">
          עלות משוערת: {v.pendingEstimate.lines.map((l) => `${l.count}× ${l.label} (${l.credits} קרדיטים)`).join(' · ')} = ~{usd(v.pendingEstimate.usd)}
        </div>
      )}

      {props.hideGrid ? null : showLiked ? (
        likedList.length === 0 ? (
          <Empty title="אין עדיין הנפשות עם לייק" />
        ) : (
          <div className="media-grid kind-clip">
            {likedList.map((m) => (
              <MediaCard
                key={m.id}
                m={m}
                label={m.shotId ? `שוט ${props.shotNo(m.shotId)}${m.kind === 'lipsync' ? ' · ליפסינק' : ''}` : 'הנפשה'}
                aspect={props.aspect}
                locked={approved}
                busy={props.busy}
                onItem={props.onItem}
                external={props.external}
              />
            ))}
          </div>
        )
      ) : v.stage === 'delivery' ? (
        props.finalMedia?.status === 'approved' || approved ? (
          <div className="small muted">{approved ? `נמסר ואושר ${fmtDateTime(v.gate!.approvedAt!)}` : 'הסרטון הערוך אושר — שלח ללקוח.'}</div>
        ) : null
      ) : created === 0 && !(v.canStart && (props.external || v.stage === 'audio')) ? (
        !v.canStart ? null : <Empty title="עדיין לא נוצר דבר בשלב הזה" />
      ) : (
        <div className={`media-grid kind-${v.items[0]?.kind}`}>
          {v.items.map((it, i) =>
            it.media ? (
              <MediaCard
                key={it.media.id}
                m={it.media}
                label={it.shotId ? `שוט ${props.shotNo(it.shotId)}` : it.label}
                aspect={props.aspect}
                locked={approved}
                busy={props.busy}
                onItem={props.onItem}
                onUpload={v.canStart && !approved ? (f) => props.onUpload(it.kind, it.shotId, f) : undefined}
                external={props.external}
              />
            ) : (
              <div key={i} className="media-card media-empty">
                <div className="small muted">{it.shotId ? `שוט ${props.shotNo(it.shotId)}` : it.label}</div>
                <div className="small">{props.external && (it.kind === 'frame' || it.kind === 'clip') ? 'ממתין ל-Higgsfield' : 'טרם נוצר'}</div>
                {v.canStart && !approved && <UploadButton kind={it.kind} onFile={(f) => props.onUpload(it.kind, it.shotId, f)} />}
              </div>
            ),
          )}
        </div>
      )}
      {failed > 0 && !generating && <div className="small muted">פריט שנכשל לא נוצר שוב אוטומטית (זה היה עולה כסף שוב) — לחץ "צור מחדש" או "צור את החסרים".</div>}
    </section>
  );
}

const ACCEPT: Record<MediaKind, string> = { frame: 'image/*', clip: 'video/*', final: 'video/*', voiceover: 'audio/*', music: 'audio/*', vo_segment: 'audio/*', lipsync: 'video/*' };

function UploadButton({ kind, onFile }: { kind: MediaKind; onFile: (f: File) => void }) {
  return (
    <label className="btn btn-sm btn-ghost" title="העלאת קובץ שנוצר מחוץ למערכת (למשל ב-Higgsfield)">
      <Icon n="upload" /> העלה
      <input
        type="file"
        hidden
        accept={ACCEPT[kind]}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) onFile(f);
        }}
      />
    </label>
  );
}

function MediaCard({
  m,
  label,
  aspect,
  locked,
  busy,
  onItem,
  onUpload,
  external,
}: {
  m: Media;
  label: string;
  aspect: string;
  locked: boolean;
  busy: boolean;
  onItem: (p: string, b?: unknown) => void;
  onUpload?: (f: File) => void;
  external?: boolean;
}) {
  const [tone, text] = STATUS[m.status];
  const ratio = aspect.replace(':', ' / ');
  const hasFile = !!m.assetId && m.status !== 'generating';
  return (
    <div className={`media-card st-${m.status}`}>
      <div className="row between gap-s">
        <strong className="small">
          {label} <span className="muted">v{m.version}</span>
        </strong>
        <Tag tone={tone}>{text}</Tag>
      </div>
      <QaBadge qa={(m.params as { qa?: { verdict: 'pass' | 'fail'; note: string } } | undefined)?.qa} />
      <div className="media-view" style={m.kind === 'frame' || m.kind === 'clip' || m.kind === 'final' ? { aspectRatio: ratio } : undefined}>
        {m.status === 'generating' ? (
          <div className="media-wait">
            <span className="spinner" /> נוצר…
          </div>
        ) : m.status === 'failed' ? (
          <div className="media-wait error-text small">{m.error}</div>
        ) : !hasFile ? (
          <div className="media-wait small muted">אין קובץ</div>
        ) : m.kind === 'frame' ? (
          <a href={fileUrl(m)} target="_blank" rel="noreferrer">
            <img src={thumbUrl(`${fileUrl(m)}?v=${m.assetId ?? ''}`, 1280)} alt={label} loading="lazy" />
          </a>
        ) : m.kind === 'clip' || m.kind === 'final' ? (
          <video src={fileUrl(m)} controls preload="metadata" playsInline loop={m.kind === 'clip'} />
        ) : (
          <audio src={fileUrl(m)} controls preload="metadata" />
        )}
      </div>
      <MediaControls m={m} aspect={aspect} locked={locked} busy={busy} onItem={onItem} onUpload={onUpload} external={external} />
    </div>
  );
}

/** פרטי התוצר וכל הפעולות עליו — בכרטיס ההפקה ומתחת לתמונה של כל שוט בסטורי בורד */
function MediaControls({
  m,
  aspect,
  locked,
  busy,
  onItem,
  onUpload,
  lead,
  external,
}: {
  m: Media;
  aspect: string;
  locked: boolean;
  busy: boolean;
  onItem: (p: string, b?: unknown) => void;
  onUpload?: (f: File) => void;
  /** בראש שורת הפעולות: הסטטוס, כדי שהמצב והפעולות עליו יהיו במקום אחד */
  lead?: ReactNode;
  /** הפרויקט על היגספילד: גם טייק שהועלה ידנית (ChatGPT / קובץ) מתוקן בהרצה אמיתית ברקע, לא רק נשמרת הערה */
  external?: boolean;
}) {
  const [redo, setRedo] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [comparing, setComparing] = useState(false);
  // תמונות שאוהד מצרף לתיקון תמונה (📎 או הדבקה) — עולות כרפרנס מאושר של השוט ונשלחות למודל עם התיקון
  const [fixFiles, setFixFiles] = useState<Array<{ file: File; url: string }>>([]);
  const [fixErr, setFixErr] = useState('');
  const fixInput = useRef<HTMLInputElement>(null);
  const canAttach = m.kind === 'frame' && !!m.shotId;
  const addFixFiles = (list: FileList | File[] | null) => {
    const imgs = Array.from(list ?? []).filter((f) => /^image\/(png|jpe?g|webp)$/i.test(f.type));
    if (imgs.length) setFixFiles((cur) => [...cur, ...imgs.map((file) => ({ file, url: URL.createObjectURL(file) }))].slice(0, 4));
  };
  // תוצר מהיגספילד: תיקון שנשלח לריצה בעצמו, וריאציות והשוואת טייקים
  const hfItem = (m.kind === 'frame' || m.kind === 'clip') && (m.provider === 'higgsfield' || (!!external && !!m.shotId));
  const qaNote = (m.params as { qa?: { verdict?: string; note?: string } }).qa?.verdict === 'fail' ? ((m.params as { qa?: { note?: string } }).qa?.note ?? '') : '';
  const [showPrompt, setShowPrompt] = useState(false);
  const [more, setMore] = useState(false);
  const hasFile = !!m.assetId && m.status !== 'generating';
  // באיזה מנוע/כלי נוצר הטייק — NB / GPT / Seedream / ... (גם כשהתווית שנרשמה לא חד-משמעית)
  const engine = mediaEngine(m);
  return (
    <>
      {/* פרטי הטייק (מנוע, עלות, הערה) — משני: שורה אחת קטנה, חץ פותח את הכל */}
      {(() => {
        const long = (m.note?.length ?? 0) > 40;
        return (
          <div
            className={`media-info${more ? ' open' : ''}${long ? ' can-open' : ''}`}
            title={m.model ? `נרשם: ${m.model}` : undefined}
            role={long ? 'button' : undefined}
            aria-expanded={long ? more : undefined}
            tabIndex={long ? 0 : undefined}
            onClick={long ? () => setMore(!more) : undefined}
            onKeyDown={long ? (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setMore(!more)) : undefined}
          >
            <span className="media-info-text">
              {engine.label}
              {m.durationSec ? ` · ${m.durationSec.toFixed(1)} ש׳` : ''}
              {m.costCredits != null ? ` · ${m.costCredits} קרדיטים (~$${(m.costCredits * 0.005).toFixed(2)})` : ''}
              {m.provider === 'higgsfield' ? (m.params.hfCredits ? ` · ${String(m.params.hfCredits)} קרדיטים ב-Higgsfield` : ' · ללא עלות') : ''}
              {m.note && <span className="media-note"> · {m.note}</span>}
            </span>
            {long && <span className="media-info-chev" aria-hidden="true"><Icon n="chevronDown" /></span>}
          </div>
        );
      })()}
      {showPrompt && <pre className="prompt-box" dir="ltr">{m.prompt}</pre>}
      {/* שורת פעולות אחת: סטטוס ← הפעולה הראשית ← "⋯" עם כל השאר. צמוד, באותו גובה, בלי פיזור */}
      <div className="act-bar">
        {!(!locked && m.status === 'ready') && lead}
        {!locked && m.status === 'ready' && (
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => onItem(`/api/media/${m.id}/approve`)}>
            <Icon n="check" /> אשר
          </button>
        )}
        {!locked && m.status !== 'generating' && m.status !== 'rejected' && (
          <button
            className="btn btn-sm"
            disabled={busy}
            onClick={() => {
              if (!redo && hfItem && qaNote && !feedback) setFeedback(qaNote);
              setRedo(!redo);
            }}
          >
            <Icon n="refresh" /> תקן
          </button>
        )}
        {!locked && m.status === 'rejected' && onUpload && <UploadButton kind={m.kind} onFile={onUpload} />}
        {(m.kind === 'frame' || m.kind === 'clip' || m.kind === 'lipsync') && hasFile && <LikeButton id={m.id} liked={m.liked} />}
        {m.kind === 'final' && hasFile && !isCloud() && (
          <Link className="btn btn-sm" to={`/projects/${m.projectId}/cut`} title="כמה זמן כל שוט מופיע בסרט">
            <Icon n="scissors" /> חדר עריכה
          </Link>
        )}
        {m.kind === 'final' && hasFile && (
          <a className="btn btn-sm" href={`${fileUrl(m)}?download=1`}>
            <Icon n="download" /> הורד
          </a>
        )}
        {(() => {
          const live = !locked && m.status !== 'generating' && m.status !== 'rejected';
          const items = [
            live && hfItem && (
              <ConfirmButton key="var" className="btn" disabled={busy} onConfirm={() => onItem(`/api/media/${m.id}/variants`, { count: 3 })} confirmLabel="לחץ שוב · 3 טייקים">
                <Icon n="wand" /> 3 וריאציות
              </ConfirmButton>
            ),
            live && hfItem && m.version > 1 && (
              <button key="cmp" className="btn" onClick={() => setComparing(true)}>
                <Icon n="swap" /> השווה טייקים
              </button>
            ),
            live && onUpload && <UploadButton key="up" kind={m.kind} onFile={onUpload} />,
            m.prompt && (
              <button key="pr" className="btn" onClick={() => setShowPrompt(!showPrompt)}>
                {showPrompt ? 'הסתר ' : 'הצג '}
                {m.kind === 'voiceover' ? 'טקסט' : 'פרומפט'}
              </button>
            ),
            !locked && m.status === 'approved' && (
              <button key="un" className="btn danger" disabled={busy} onClick={() => onItem(`/api/media/${m.id}/unapprove`)} title="מחזיר את התוצר לממתין לאישור">
                בטל אישור
              </button>
            ),
          ].filter(Boolean);
          return items.length ? <MoreMenu>{items}</MoreMenu> : null;
        })()}
      </div>
      {redo && (
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            const text = feedback.trim() || (fixFiles.length ? 'לפי התמונה שצירפתי' : '');
            if (fixFiles.length && m.shotId) {
              setFixErr('');
              try {
                for (const f of fixFiles) await api.upload(`/api/shots/${m.shotId}/fix-image?note=${encodeURIComponent(text.slice(0, 300))}`, f.file);
              } catch (err) {
                setFixErr(err instanceof Error ? err.message : String(err));
                return;
              }
              fixFiles.forEach((f) => URL.revokeObjectURL(f.url));
              setFixFiles([]);
            }
            onItem(hfItem ? `/api/media/${m.id}/fix` : `/api/media/${m.id}/regenerate`, { feedback: text });
            setRedo(false);
            setFeedback('');
          }}
        >
          <div className="row gap-s">
            <input
              style={{ flex: 1 }}
              placeholder={m.kind === 'frame' ? 'מה לשנות? (למשל: הדמות מחייכת, תאורה חמה יותר)' : m.kind === 'clip' ? 'מה לשנות בתנועה?' : 'מה לשנות? (אופציונלי)'}
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              onPaste={(e) => {
                const imgs = Array.from(e.clipboardData.files);
                if (canAttach && imgs.length) {
                  e.preventDefault();
                  addFixFiles(imgs);
                }
              }}
            />
            {canAttach && (
              <>
                <button type="button" className="btn btn-sm" disabled={busy || fixFiles.length >= 4} onClick={() => fixInput.current?.click()} title="לצרף תמונה לתיקון (רפרנס). אפשר גם להדביק תמונה בתיבה עם Ctrl+V">
                  <Icon n="clip" /> צרף תמונה
                </button>
                <input
                  ref={fixInput}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  hidden
                  onChange={(e) => {
                    addFixFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </>
            )}
          </div>
          {fixFiles.length > 0 && (
            <div className="shot-fix-files">
              {fixFiles.map((f, i) => (
                <div key={f.url} className="shot-fix-file">
                  <img src={f.url} alt={f.file.name} />
                  <button
                    type="button"
                    aria-label="הסר תמונה"
                    title="הסר"
                    onClick={() =>
                      setFixFiles((cur) => {
                        URL.revokeObjectURL(cur[i].url);
                        return cur.filter((_, j) => j !== i);
                      })
                    }
                  >
                    <Icon n="x" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <InlineError error={fixErr || null} onClose={() => setFixErr('')} />
          <div className="small muted">
            {hfItem
              ? 'רק מה שכתבת משתנה. השוט נשלח לריצה בהיגספילד לפי המסלול שבחרת — בלי צ׳אט.'
              : m.provider === 'manual'
              ? 'ההערה נשמרת לשוט, והגרסה הבאה תיווצר ב-Higgsfield.'
              : `${m.kind === 'frame' || m.kind === 'clip' ? 'Claude ישכתב את הפרומפט לפי ההערה. ' : ''}יצירה מחדש עולה כמו היצירה המקורית.`}
          </div>
          <button className="btn btn-sm btn-primary" disabled={busy || (hfItem && !feedback.trim() && !fixFiles.length)}>
            {hfItem ? 'תקן ושלח להרצה' : 'צור גרסה חדשה'}
          </button>
        </form>
      )}
      {comparing && <CompareTakes media={m} aspect={aspect} onPick={(id) => { onItem(`/api/media/${id}/pick`); setComparing(false); }} onClose={() => setComparing(false)} />}
    </>
  );
}

/** כל הטייקים של שוט זה לצד זה — בוחרים אחד, הוא מאושר והשאר נדחים */
function CompareTakes({ media, aspect, onPick, onClose }: { media: Media; aspect: string; onPick: (id: string) => void; onClose: () => void }) {
  const { data } = useApi<Media[]>(`/api/media/${media.id}/versions`);
  return (
    <Modal title="השוואת טייקים" onClose={onClose} wide>
      <div className="compare-grid">
        {(data ?? []).map((v) => (
          <div key={v.id} className={`media-card st-${v.status}`}>
            <div className="row between gap-s">
              <strong className="small">v{v.version}</strong>
              <Tag tone={STATUS[v.status][0]}>{STATUS[v.status][1]}</Tag>
            </div>
            <QaBadge qa={(v.params as { qa?: { verdict: 'pass' | 'fail'; note: string } }).qa} />
            <div className="media-view" style={{ aspectRatio: aspect.replace(':', ' / ') }}>
              {v.kind === 'frame' ? <img src={thumbUrl(`${fileUrl(v)}?v=${v.assetId ?? ''}`, 1280)} alt={`v${v.version}`} /> : <video src={fileUrl(v)} controls preload="metadata" playsInline loop />}
            </div>
            <button className="btn btn-sm btn-primary" onClick={() => onPick(v.id)}>
              <Icon n="check" /> בחר את זה
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}
