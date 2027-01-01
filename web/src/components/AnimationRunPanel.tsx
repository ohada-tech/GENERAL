/**
 * שלב ההנפשה — הנפשה מותאמת אישית: הכל יחד, או חלוקה לשוטי פנים ולשאר השוטים.
 * לכל קבוצה בוחרים מסלול (אנלימיטד = Claude בדפדפן, 0 קרדיטים / קרדיטים = ה-CLI במחשב), מודל הנפשה ואיכות (480p–4K).
 * עובד בכל פרויקט היגספילד, בלי קשר למסלול שנבחר לפרויקט. קרדיטים — אישור בלחיצה שנייה עם העלות.
 */
import {
  DEFAULT_VIDEO_RES,
  VIDEO_MODELS,
  VIDEO_RESOLUTIONS,
  hfCostLabel,
  hfVideoCredits,
  hfVideoRes,
  isFaceShot,
  isGenerativeShot,
  isVideoRes,
  videoModel,
  videoModelForShot,
  videoResLabel,
  type Media,
  type Shot,
  type VideoRes,
} from '@apos/shared';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, useAction, useApi } from '../lib/api';
import { Icon } from './Icon';
import { ConfirmButton, InlineError } from './ui';

type Route = 'unlimited' | 'credits';
type Group = 'all' | 'faces' | 'others';
interface GroupCfg {
  route: Route;
  /** '' = לפי ההמלצה בכל שוט */
  model: string;
  /** איכות ההנפשה */
  res: VideoRes;
}
interface Cfg {
  mode: 'all' | 'split';
  all: GroupCfg;
  faces: GroupCfg;
  others: GroupCfg;
}

const KEY = 'apos.animRunCfg';
const ROUTES = new Set<Route>(['unlimited', 'credits']);
const MODELS = new Set(VIDEO_MODELS.map((m) => m.id));

const name = (id: string) => videoModel(id).label.split(' · ')[0];
/** מודל שרץ רק באנלימיטד לא נשאר נבחר במסלול קרדיטים */
const fitRoute = (g: GroupCfg): GroupCfg => (g.route === 'credits' && g.model && videoModel(g.model).unlimitedOnly ? { ...g, model: '' } : g);

function fix(g: Partial<GroupCfg> | undefined, d: GroupCfg): GroupCfg {
  return fitRoute({
    route: g?.route && ROUTES.has(g.route) ? g.route : d.route,
    model: g?.model === '' || (g?.model && MODELS.has(g.model)) ? g.model : d.model,
    res: isVideoRes(g?.res) ? g.res : d.res,
  });
}

function load(defaultRoute: Route): Cfg {
  const d: Cfg = {
    mode: 'all',
    all: { route: defaultRoute, model: '', res: DEFAULT_VIDEO_RES },
    faces: { route: 'credits', model: 'seedance-2', res: DEFAULT_VIDEO_RES },
    others: { route: 'unlimited', model: 'kling-3.0', res: DEFAULT_VIDEO_RES },
  };
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Cfg> | null;
    if (!s) return d;
    return { mode: s.mode === 'split' ? 'split' : 'all', all: fix(s.all, d.all), faces: fix(s.faces, d.faces), others: fix(s.others, d.others) };
  } catch {
    return d;
  }
}

const GROUP_HE: Record<Group, string> = { all: 'כל השוטים', faces: 'שוטי פנים', others: 'שאר השוטים (בלי פנים)' };

/** כל האפשרויות גלויות כשורת כפתורים (לא בתפריט נפתח), וההסבר של מה שנבחר לידן */
function Chips(props: { label: string; title: string; value: string; disabled?: boolean; options: Array<{ id: string; label: string; hint?: string }>; onPick: (id: string) => void }) {
  const hint = props.options.find((o) => o.id === props.value)?.hint;
  return (
    <div className="row gap-s wrap" role="group" aria-label={props.label} style={{ alignItems: 'center' }}>
      <span className="small muted" style={{ minWidth: 62 }}>
        {props.title}
      </span>
      {props.options.map((o) => (
        <button
          key={o.id}
          type="button"
          className={`btn btn-sm ${o.id === props.value ? 'btn-primary' : ''}`}
          aria-pressed={o.id === props.value}
          disabled={props.disabled}
          title={o.hint}
          onClick={() => props.onPick(o.id)}
        >
          {o.label}
        </button>
      ))}
      {hint && !props.disabled && <span className="small muted">{hint}</span>}
    </div>
  );
}

export function AnimationRunPanel(props: {
  projectId: string;
  items: Array<{ shotId: string | null; media: Media | null }>;
  shots: Shot[];
  defaultRoute: Route;
  /** יש הרצה פעילה בקרדיטים / משימת אנלימיטד פעילה בשלב */
  hfActive: boolean;
  agentActive: boolean;
  busy: boolean;
  onChanged: () => Promise<void> | void;
  /** רץ לפני ההרצה, באותה לחיצה (אישור הסטורי בורד הקיים). נכשל — ההנפשה לא יוצאת */
  before?: () => Promise<unknown>;
}) {
  const [cfg, setCfg] = useState<Cfg>(() => load(props.defaultRoute));
  const act = useAction();
  const plans = useApi<{ shots: Array<{ id: string; number: number; imageChanged: boolean }> }>(`/api/projects/${props.projectId}/motion`, { pollMs: 15000 });
  const save = (next: Cfg) => {
    setCfg(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* פרטי */
    }
  };
  const setGroup = (g: Group, patch: Partial<GroupCfg>) => save({ ...cfg, [g]: fitRoute({ ...cfg[g], ...patch }) });

  const byId = new Map(props.shots.map((s) => [s.id, s]));
  const waiting = props.items
    .filter((i) => i.shotId && (!i.media || i.media.status === 'failed' || i.media.status === 'rejected'))
    .map((i) => byId.get(i.shotId!))
    // שוט ידני / מושן בקוד לא נשלח למודל, ולכן גם לא נספר כאן
    .filter((s): s is Shot => !!s && isGenerativeShot(s, 'clip'));
  if (!waiting.length) return null;
  /** פרומפט שנכתב לתמונה שכבר הוחלפה: ההרצה תצא לא נכונה ותעלה כסף */
  const oldPrompt = waiting.filter((s) => plans.data?.shots.some((p) => p.id === s.id && p.imageChanged)).map((s) => s.number);
  const shotsOf = (g: Group) => (g === 'all' ? waiting : waiting.filter((s) => isFaceShot(s) === (g === 'faces')));
  const groups: Group[] = cfg.mode === 'all' ? ['all'] : (['faces', 'others'] as Group[]).filter((g) => shotsOf(g).length > 0);
  const modelFor = (g: Group, s: Shot) => cfg[g].model || videoModelForShot(s.animationModel ?? '', 'kling-3.0').id;
  const creditsOf = (g: Group, scope: 'pilot' | 'all') => {
    const list = shotsOf(g);
    return (scope === 'pilot' ? list.slice(0, 1) : list).reduce((a, s) => a + hfVideoCredits(modelFor(g, s), s.durationSec || 5, cfg[g].res), 0);
  };
  /** כשהאיכות שנבחרה לא קיימת במודל — באיזו איכות זה ירוץ בפועל */
  const resNote = (g: Group) => {
    const want = cfg[g].res;
    const off = [...new Set(shotsOf(g).map((s) => modelFor(g, s)))]
      .map((m) => ({ m, r: hfVideoRes(m, want) }))
      .filter((x) => x.r !== want);
    return off.length ? off.map((x) => `${name(x.m)} ירוץ ב-${videoResLabel(x.r)}`).join(' · ') : '';
  };
  /** Seedance 2.5 ו-Happy Wan: לא אומת שיש להם אנלימיטד בחשבון. בלי אנלימיטד השוט לא נוצר, ולא יורדים קרדיטים */
  const unlimitedNote = (g: Group) => {
    if (cfg[g].route !== 'unlimited') return '';
    const off = [...new Set(shotsOf(g).map((s) => modelFor(g, s)))].filter((m) => /^(seedance-2\.5|happy-wan)/.test(m));
    return off.length ? `${off.map(name).join(' · ')}: לא אומת שיש אנלימיטד. אם אין, השוט לא ייווצר ולא יירדו קרדיטים` : '';
  };
  const byRoute = (r: Route) => groups.filter((g) => cfg[g].route === r);
  const credit = byRoute('credits');
  const unlimited = byRoute('unlimited');
  const blocked = (credit.length > 0 && props.hfActive) || (unlimited.length > 0 && props.agentActive);
  const cost = (scope: 'pilot' | 'all') => credit.reduce((a, g) => a + creditsOf(g, scope), 0);

  /** גוף הבקשה לקבוצות שרצות באותו מסלול: קבוצה אחת — group + model; שתיהן — מודל לפנים ומודל לשאר */
  const body = (list: Group[]) =>
    list.length === 1
      ? { group: list[0], model: cfg[list[0]].model || undefined, resolution: cfg[list[0]].res }
      : {
          group: 'all',
          faceModel: cfg.faces.model || undefined,
          otherModel: cfg.others.model || undefined,
          faceResolution: cfg.faces.res,
          otherResolution: cfg.others.res,
        };

  const launch = (scope: 'pilot' | 'all') =>
    act.run(async () => {
      await props.before?.();
      if (credit.length) await api.post(`/api/projects/${props.projectId}/production/animation/hf-run`, { scope, custom: true, ...body(credit) });
      if (unlimited.length) await api.post(`/api/projects/${props.projectId}/agent`, { kind: 'hf_unlimited', stage: 'animation', scope, ...body(unlimited) });
      await props.onChanged();
    });

  const disabled = props.busy || act.busy || blocked || groups.length === 0;
  const label = (scope: 'pilot' | 'all') => {
    const c = cost(scope);
    const parts = [credit.length ? `~${hfCostLabel(c)}` : '', unlimited.length ? (credit.length ? 'השאר באנלימיטד' : '0 קרדיטים (אנלימיטד)') : ''].filter(Boolean);
    return parts.join(' · ');
  };
  const RunBtn = ({ scope, primary, children }: { scope: 'pilot' | 'all'; primary?: boolean; children: React.ReactNode }) =>
    credit.length ? (
      <ConfirmButton className={`btn ${primary ? 'btn-primary' : ''}`} disabled={disabled} onConfirm={() => launch(scope)} confirmLabel={`לחץ שוב להרצה · ${label(scope)}`}>
        {children}
      </ConfirmButton>
    ) : (
      <button className={`btn ${primary ? 'btn-primary' : ''}`} disabled={disabled} onClick={() => void launch(scope)}>
        {children}
      </button>
    );

  return (
    <div className="stack anim-run-panel" style={{ border: '1px solid var(--line, #ddd)', borderRadius: 10, padding: 10, gap: 8 }}>
      <div className="row gap-s wrap" style={{ alignItems: 'center' }}>
        <strong className="small">
          <Icon n="play" /> הנפשה בהתאמה אישית
        </strong>
        <span className="row gap-s">
          <button className={`btn btn-sm ${cfg.mode === 'all' ? 'btn-primary' : ''}`} onClick={() => save({ ...cfg, mode: 'all' })}>
            הכל במודל אחד
          </button>
          <button className={`btn btn-sm ${cfg.mode === 'split' ? 'btn-primary' : ''}`} onClick={() => save({ ...cfg, mode: 'split' })}>
            חלוקה: פנים / שאר
          </button>
        </span>
      </div>
      {(cfg.mode === 'all' ? (['all'] as Group[]) : (['faces', 'others'] as Group[])).map((g) => {
        const list = shotsOf(g);
        return (
          <div key={g} className="stack anim-run-group" title={list.length ? `שוטים: ${list.map((s) => s.number).join(', ')}` : undefined}>
            <strong className="small">
              {GROUP_HE[g]} ({list.length})
            </strong>
            <Chips
              label={`מסלול · ${GROUP_HE[g]}`}
              title="איך להריץ"
              value={cfg[g].route}
              disabled={!list.length}
              options={[
                { id: 'unlimited', label: 'אנלימיטד · 0 קרדיטים', hint: 'Claude מריץ בדפדפן, בלי עלות, לאט יותר' },
                { id: 'credits', label: 'קרדיטים · CLI', hint: 'רץ מהמחשב דרך ה-CLI, מהיר, לפי המחיר שמוצג' },
              ]}
              onPick={(v) => setGroup(g, { route: v as Route })}
            />
            <Chips
              label={`מודל · ${GROUP_HE[g]}`}
              title="מודל"
              value={cfg[g].model}
              disabled={!list.length}
              options={[
                { id: '', label: 'לפי ההמלצה בכל שוט', hint: 'שוט בלי המלצה ירוץ ב-Kling 3.0' },
                ...VIDEO_MODELS.filter((m) => cfg[g].route === 'unlimited' || !m.unlimitedOnly).map((m) => ({ id: m.id, label: m.label.split(' · ')[0], hint: m.label.split(' · ').slice(1).join(' · ') })),
              ]}
              onPick={(v) => setGroup(g, { model: v })}
            />
            <Chips
              label={`איכות · ${GROUP_HE[g]}`}
              title="איכות"
              value={cfg[g].res}
              disabled={!list.length}
              options={VIDEO_RESOLUTIONS.map((r) => ({ id: r.id, label: r.label }))}
              onPick={(v) => setGroup(g, { res: v as VideoRes })}
            />
            {list.length > 0 && resNote(g) && <span className="small muted">{resNote(g)}</span>}
            {list.length > 0 && unlimitedNote(g) && <span className="small muted">{unlimitedNote(g)}</span>}
            {list.length > 0 && cfg[g].route === 'credits' && <span className="small muted">~{hfCostLabel(creditsOf(g, 'all'))}</span>}
            {!list.length && <span className="small muted">אין שוטים שמחכים</span>}
          </div>
        );
      })}
      {oldPrompt.length > 0 && (
        <div className="small warn-text">
          {oldPrompt.length === 1 ? 'בשוט' : 'בשוטים'} {oldPrompt.join(', ')} התמונה הוחלפה אחרי שפרומפט ההנפשה נכתב. כדאי לבדוק ב<Link to={`/projects/${props.projectId}/motion`}>פרומפטי הנפשה</Link> לפני ההרצה.
        </div>
      )}
      <div className="row gap-s wrap">
        <RunBtn scope="pilot">
          <Icon n="play" /> פיילוט: שוט אחד{cfg.mode === 'split' && groups.length > 1 && credit.length && unlimited.length ? ' מכל קבוצה' : ''}
        </RunBtn>
        <RunBtn scope="all" primary>
          <Icon n="play" /> הנפש ({groups.reduce((a, g) => a + shotsOf(g).length, 0)}) · {label('all')}
        </RunBtn>
      </div>
      {blocked && <div className="small muted">יש כבר הרצה פעילה במסלול שבחרת — אפשר להריץ שוב כשהיא תסתיים.</div>}
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}
