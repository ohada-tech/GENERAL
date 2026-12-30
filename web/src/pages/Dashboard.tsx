import { formatDuration, nudgeText, NUDGE_AFTER_DAYS, waLink, STAGE_BY_KEY, STAGES, resumeStage, type DashboardData, type Project, type ProjectSummary } from '@apos/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Empty, ErrorBox, Field, InlineError, Loading, Modal, MoreMenu, rowLink, StatusBadge, Tag } from '../components/ui';
import { api, prefetch, thumbUrl, useAction, useApi } from '../lib/api';
import { decisionsOf, isDone, isStale, nextOf, type Decision } from '../lib/decisions';
import { coverSrc, hueOf } from '../components/ProjectHero';
import { daysUntil, fmtDate, fmtRelative } from '../lib/format';
import { Icon, iconText } from '../components/Icon';
import { LogoImg } from '../components/LogoImg';
import { PlanLine, UsageLine } from '../components/UsageLine';
import { AutonomyCard } from '../components/AutonomyCard';

/* מסך "היום": מה מחכה לך למעלה, ואז הפרויקטים ככרטיסים עם תמונה ופס שלבים */

type FilterKey = 'active' | 'mine' | 'client' | 'blocked' | 'done' | 'all';
const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'active', label: 'בהפקה' },
  { key: 'mine', label: 'מחכים לי' },
  { key: 'client', label: 'אצל הלקוח' },
  { key: 'blocked', label: 'חסומים' },
  { key: 'done', label: 'נמסרו' },
  { key: 'all', label: 'הכול' },
];

/** הפרדה בין הפרויקטים של Genesis (GNSS) לפרויקטים של הסטודיו (OA). לפי "הלקוח שייך ל" בהגדרות הפרויקט */
type SpaceKey = 'genesis' | 'studio' | 'all';
const SPACES: Array<{ key: SpaceKey; label: string; title: string }> = [
  { key: 'genesis', label: 'GNSS', title: 'פרויקטים של Genesis' },
  { key: 'studio', label: 'OA', title: 'הפרויקטים של הסטודיו שלי (Ohad Alfi)' },
  { key: 'all', label: 'הכול', title: 'כל הפרויקטים' },
];
const SPACE_KEY = 'apos.dashboard.space';
const brandOf = (p: ProjectSummary) => (p.brand === 'studio' ? 'studio' : 'genesis');
const inSpace = (p: ProjectSummary, s: SpaceKey) => s === 'all' || brandOf(p) === s;
function savedSpace(): SpaceKey {
  try {
    const v = localStorage.getItem(SPACE_KEY);
    return v === 'genesis' || v === 'studio' || v === 'all' ? v : 'all';
  } catch {
    return 'all';
  }
}

const waitsForMe = (p: ProjectSummary) => p.state.myActions.some((a) => a.kind !== 'task' && !isStale(p, a));

function matches(p: ProjectSummary, f: FilterKey) {
  if (f === 'all') return true;
  if (f === 'done') return isDone(p);
  if (isDone(p)) return false;
  if (f === 'active') return true;
  if (f === 'mine') return waitsForMe(p);
  if (f === 'client') return p.state.overallStatus === 'waiting_client';
  return p.state.overallStatus === 'blocked' || p.state.blockers.length > 0;
}

function greeting(d = new Date()) {
  const h = d.getHours();
  return h < 5 ? 'לילה טוב' : h < 12 ? 'בוקר טוב' : h < 17 ? 'צהריים טובים' : h < 21 ? 'ערב טוב' : 'לילה טוב';
}

function Frame({ p, tag }: { p: ProjectSummary; tag?: React.ReactNode }) {
  const src = coverSrc(p.cover);
  const h = hueOf(p.id);
  // שם הלקוח (המילה הראשונה, בלי סוגריים) — מזהה מהר יותר מראשי תיבות
  const word = (p.clientName || p.name).replace(/\(.*?\)/g, '').trim().split(/\s+/)[0]?.slice(0, 12) ?? '';
  return (
    <div className={`t-frame ${p.cover?.logo ? 't-frame-logo' : ''}`} style={{ '--h1': h, '--h2': (h + 48) % 360 } as React.CSSProperties}>
      {src && p.cover?.logo ? <LogoImg src={src} /> : src ? <img src={thumbUrl(src)} alt="" loading="lazy" /> : <span className="t-initials" dir="auto">{word}</span>}
      {tag && <span className="t-frame-tag">{tag}</span>}
    </div>
  );
}

/** "נשלח ללקוח לפני X ימים · נפתח ✓" — ואחרי 3 ימים בלי אישור: תזכורת */
const daysSince = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
/** הלקוח לא הגיב 3 ימים על מה שנשלח, ולא הזכרנו לו ב-3 הימים האחרונים */
function needsNudge(p: ProjectSummary) {
  if (!p.lastShare || p.state.overallStatus !== 'waiting_client') return false;
  if (daysSince(p.lastShare.sentAt) < NUDGE_AFTER_DAYS) return false;
  const at = p.contact?.nudgedAt;
  return !at || daysSince(at) >= NUDGE_AFTER_DAYS;
}

function ShareLine({ share, waiting, nudge: canNudge, onNudge }: { share: NonNullable<ProjectSummary['lastShare']>; waiting: boolean; nudge?: boolean; onNudge?: () => void }) {
  const days = daysSince(share.sentAt);
  const nudge = waiting && days >= 3 && canNudge !== false;
  return (
    <div className={`t-share ${nudge ? 't-share-nudge' : ''}`}>
      <span>
        <Icon n="send" /> v{share.label} נשלח {days === 0 ? 'היום' : days === 1 ? 'אתמול' : `לפני ${days} ימים`}
      </span>
      <span>{share.views > 0 ? <>· נפתח <Icon n="check" /></> : '· עוד לא נפתח'}</span>
      {nudge && (
        <button
          className="btn-link t-share-hint"
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
            onNudge?.();
          }}
        >
          <Icon n="alarm" /> זמן להזכיר ללקוח · נוסח מוכן
        </button>
      )}
    </div>
  );
}

function Track({ p }: { p: ProjectSummary }) {
  const here = resumeStage(p.state.stages);
  return (
    <div className="t-track" aria-label={`שלב ${STAGE_BY_KEY[here].number} מתוך ${STAGES.length}`}>
      {p.state.stages.map((s) => (
        <i key={s.key} title={STAGE_BY_KEY[s.key].label} className={s.status === 'completed' ? 'on' : s.key === here ? 'now' : ''} />
      ))}
    </div>
  );
}

export function Dashboard() {
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi<DashboardData>('/api/dashboard', { pollMs: 5000 });
  const [creating, setCreating] = useState(false);
  const [nudgeFor, setNudgeFor] = useState<ProjectSummary | null>(null);
  const [filter, setFilter] = useState<FilterKey>('active');
  const [space, setSpaceState] = useState<SpaceKey>(savedSpace);
  const setSpace = (s: SpaceKey) => {
    setSpaceState(s);
    try {
      localStorage.setItem(SPACE_KEY, s);
    } catch {
      /* מצב פרטי — הבחירה פשוט לא נשמרת */
    }
  };

  const allProjects = data?.projects ?? [];
  const projects = useMemo(() => allProjects.filter((p) => inSpace(p, space)), [allProjects, space]);

  // לקוח בלי לוגו אבל עם אתר — השרת מנסה להביא את הלוגו מהאתר (פעם אחת לפרויקט, ברקע)
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const todo = allProjects.filter((p) => p.logoAuto && !asked.current.has(p.id));
    if (!todo.length) return;
    todo.forEach((p) => asked.current.add(p.id));
    void (async () => {
      let found = false;
      for (const p of todo) {
        const r = await api.post<{ assetId: string | null }>(`/api/projects/${p.id}/logo/auto`).catch(() => null);
        if (r?.assetId) found = true;
      }
      if (found) await reload();
    })();
  }, [allProjects, reload]);

  const decisions = useMemo(() => decisionsOf(projects), [projects]);
  const stats = useMemo(
    () => ({
      active: projects.filter((p) => !isDone(p)).length,
      mine: projects.filter((p) => !isDone(p) && waitsForMe(p)).length,
      client: projects.filter((p) => !isDone(p) && p.state.overallStatus === 'waiting_client').length,
      done: projects.filter(isDone).length,
    }),
    [projects],
  );

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;

  const filtered = projects.filter((p) => matches(p, filter));
  const today = new Date().toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long' });

  return (
    <div className="page today">
      <header className="t-hello">
        <div>
          <h1>{greeting()}, אוהד</h1>
          <p className="t-sub">
            {today}
            {(data?.weekTrackedSec ?? 0) > 0 && ` · ${formatDuration(data!.weekTrackedSec)} עבודה השבוע`}
          </p>
        </div>
        <div className="t-hello-side">
          <PlanLine plan={data?.planUsage} />
          <ImportButton onDone={reload} />
          <button className="btn" onClick={() => setCreating(true)}>
            <Icon n="plus" /> פרויקט חדש
          </button>
        </div>
      </header>

      <DecisionDesk now={decisions.now} old={decisions.old} client={stats.client} />
      <StageHints projects={projects.filter((p) => p.stageHint)} onDone={reload} />

      <RunningNow />

      {projects.some((p) => !isDone(p) && needsNudge(p)) && (
        <section className="t-section">
          <div className="t-section-head">
            <h2>להזכיר ללקוח</h2>
            <span className="muted small">לא הגיבו {NUDGE_AFTER_DAYS}+ ימים · נוסח מוכן לוואטסאפ</span>
          </div>
          <div className="row gap-s wrap">
            {projects.filter((p) => !isDone(p) && needsNudge(p)).map((p) => (
              <button key={p.id} className="btn" onClick={() => setNudgeFor(p)}>
                <Icon n="send" /> {p.name} · {daysSince(p.lastShare!.sentAt)} ימים{p.lastShare!.views ? '' : ' · לא נפתח'}
              </button>
            ))}
          </div>
        </section>
      )}
      {nudgeFor && <NudgeModal p={nudgeFor} onClose={() => setNudgeFor(null)} onDone={reload} />}

      {/* חסמים לא מוצגים כפס הודעות בדף — התקלות מגיעות להתראות (הפעמון למעלה) */}

      <section className="t-section">
        <div className="t-section-head">
          <h2>הפרויקטים</h2>
          <div className="t-spaces" role="tablist" aria-label="הפרדת פרויקטים: GNSS או OA">
            {SPACES.map((s) => (
              <button key={s.key} role="tab" aria-selected={space === s.key} title={s.title} onClick={() => setSpace(s.key)}>
                <span dir="ltr">{s.label}</span> <span className="t-count">{allProjects.filter((p) => inSpace(p, s.key) && !isDone(p)).length}</span>
              </button>
            ))}
          </div>
          <div className="t-filters" role="group" aria-label="סינון פרויקטים">
            {FILTERS.map((f) => (
              <button key={f.key} aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}>
                {f.label} <span className="t-count">{projects.filter((p) => matches(p, f.key)).length}</span>
              </button>
            ))}
          </div>
        </div>

        {projects.length === 0 && allProjects.length > 0 ? (
          <Empty title={space === 'studio' ? 'אין עדיין פרויקטים של OA' : 'אין פרויקטים של GNSS'}>
            <span className="muted small">מעבירים פרויקט במתג GNSS | OA בכרטיס שלו (או בהגדרות הפרויקט: "הלקוח שייך ל")</span>
          </Empty>
        ) : projects.length === 0 ? (
          <Empty title="אין עדיין פרויקטים">
            <button className="btn btn-primary" onClick={() => setCreating(true)}>
              פתח פרויקט ראשון
            </button>
          </Empty>
        ) : filtered.length === 0 ? (
          <Empty title="אין פרויקטים בסינון הזה" />
        ) : (
          <div className="t-grid">
            {filtered.map((p) => {
              const cur = STAGE_BY_KEY[resumeStage(p.state.stages)];
              const due = daysUntil(p.dueDate);
              const done = isDone(p);
              const link = rowLink(navigate, `/projects/${p.id}`);
              return (
                <article key={p.id} {...link} className={`t-card ${link.className ?? ''} ${done ? 't-card-done' : ''}`} onPointerEnter={() => prefetchSoon(p.id)} onPointerLeave={cancelPrefetch}>
                  <Frame p={p} tag={done ? <><Icon n="check" /> נמסר</> : `${cur.number} · ${cur.label}`} />
                  <div className="t-card-menu" onClick={(e) => e.stopPropagation()}>
                    <MoreMenu label={`פעולות על ${p.name}`}>
                      <SpaceChip p={p} onDone={reload} />
                      <DoneToggle p={p} done={done} onDone={reload} />
                      <UsageLine usage={p.usage} compact />
                    </MoreMenu>
                  </div>
                  <div className="t-card-body">
                    <div>
                      <div className="t-card-title" title={p.name}>{p.name}</div>
                      <div className="t-card-client">
                        <span>{p.clientName || 'ללא לקוח'}</span>
                        {p.dueDate && !done && (
                          <span className={due !== null && due < 0 ? 'danger-text' : due !== null && due <= 3 ? 'warn-text' : ''}>
                            {due !== null && due < 0 ? `באיחור ${-due} ימים` : `יעד ${fmtDate(p.dueDate)}`}
                          </span>
                        )}
                      </div>
                    </div>
                    <Track p={p} />
                    <div className="t-card-state">
                      <StatusBadge status={p.state.overallStatus} />
                      {p.state.pipelineState !== 'active' && <Tag tone="warn">{p.state.pipelineState === 'paused' ? 'מושהה' : 'עצור'}</Tag>}
                      {p.state.blockers.length > 0 && <Tag tone="danger">{p.state.blockers.length === 1 ? 'חסם אחד' : `${p.state.blockers.length} חסמים`}</Tag>}
                      {p.revisions?.open && (
                        <Tag tone={p.revisions.open.number > p.revisions.included ? 'warn' : 'info'}>
                          סבב תיקונים {p.revisions.open.number} · {p.revisions.open.done}/{p.revisions.open.total}
                        </Tag>
                      )}
                    </div>
                    {p.lastShare && !done && p.state.overallStatus === 'waiting_client' ? (
                      <ShareLine share={p.lastShare} waiting nudge={needsNudge(p)} onNudge={() => setNudgeFor(p)} />
                    ) : (
                      p.lastUpdate && (
                        <div className="t-update" title={`${p.lastUpdate.by} · ${p.lastUpdate.text}`}>
                          <span>{iconText(p.lastUpdate.text)}</span> <time>{fmtRelative(p.lastUpdate.at)}</time>
                        </div>
                      )
                    )}
                    {nextOf(p.state) && !done && <NextStep p={p} onDone={reload} />}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <details className="t-metrics">
        <summary>מדדי העצמאות של הסטודיו</summary>
        <AutonomyCard />
      </details>

      {creating && <NewProjectModal space={space} onClose={() => setCreating(false)} />}
    </div>
  );
}

/** ריחוף של רגע על כרטיס טוען את הפרויקט מראש, והכניסה אליו מיידית */
let hoverTimer = 0;
const cancelPrefetch = () => window.clearTimeout(hoverTimer);
const prefetchSoon = (id: string) => {
  cancelPrefetch();
  hoverTimer = window.setTimeout(() => prefetch(`/api/projects/${id}`), 120);
};

/** שולחן ההחלטות: מה מחכה לך, לפי פרויקט, וכפתור אחד שעובר על הכול ברצף */
function DecisionDesk({ now, old, client }: { now: Decision[]; old: Decision[]; client: number }) {
  const mine = now.filter((d) => d.kind !== 'task');
  const tasks = now.filter((d) => d.kind === 'task');
  const groups = new Map<string, Decision[]>();
  for (const d of [...mine, ...tasks]) groups.set(d.project.id, [...(groups.get(d.project.id) ?? []), d]);
  const rows = [...groups.values()];
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, 6);
  const n = new Set(mine.map((d) => d.project.id)).size;
  return (
    <section className="desk" aria-label="מה מחכה לך">
      <div className="desk-lead">
        <div className="desk-n">{n}</div>
        <div className="desk-t">
          <h2>{n === 0 ? 'אין החלטות פתוחות' : n === 1 ? 'פרויקט אחד מחכה להחלטה שלך' : 'פרויקטים מחכים להחלטה שלך'}</h2>
          <p>{client > 0 ? (client === 1 ? 'ועוד אחד אצל הלקוח' : `ועוד ${client} אצל הלקוח`) : n ? 'עוברים עליהם ברצף, במסך מלא' : 'אפשר להתחיל משהו חדש'}</p>
        </div>
        {n > 0 && (
          <Link className="btn btn-primary desk-go" to="/review">
            עבור עליהם ברצף <Icon n="arrowLeft" />
          </Link>
        )}
      </div>
      {rows.length > 0 && (
        <div className="desk-rows">
          {shown.map((ds) => {
            const d = ds[0];
            return (
              <Link key={d.project.id} to={`/projects/${d.project.id}/${d.tab}`} className="desk-row" onPointerEnter={() => prefetchSoon(d.project.id)} onPointerLeave={cancelPrefetch}>
                <Frame p={d.project} />
                <span className="desk-what">
                  <b>{d.label}</b>
                  <span>
                    {d.project.name}
                    {ds.length > 1 && ` · ועוד ${ds.length - 1}`}
                  </span>
                </span>
                <i className={`desk-dot is-${d.kind}`} title={d.kind === 'approval' ? 'אישור' : d.kind === 'fix' ? 'תיקון' : 'משימה'} />
              </Link>
            );
          })}
        </div>
      )}
      {(rows.length > 6 || old.length > 0) && (
        <div className="desk-foot">
          {rows.length > 6 && (
            <button className="btn-link small" onClick={() => setAll((x) => !x)}>
              {all ? 'הצג פחות' : `עוד ${rows.length - 6}`}
            </button>
          )}
          {old.length > 0 && (
            <details className="desk-old">
              <summary>{old.length === 1 ? 'דבר אחד נשאר פתוח משלב שכבר עבר' : `${old.length} דברים נשארו פתוחים משלבים שכבר עברו`}</summary>
              <ul>
                {old.map((d, i) => (
                  <li key={i}>
                    <Link to={`/projects/${d.project.id}/${d.tab}`}>{d.label}</Link> <span className="muted small">{d.project.name}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}

/** פרויקטים שהתקדמו בסשנים והמערכת נשארה מאחור: הצעה עם הראיה, ולחיצה אחת מעדכנת */
function StageHints({ projects, onDone }: { projects: ProjectSummary[]; onDone: () => Promise<void> | void }) {
  const act = useAction();
  const [gone, setGone] = useState<string[]>([]);
  const rows = projects.filter((p) => !gone.includes(p.id));
  if (!rows.length) return null;
  const set = (ps: ProjectSummary[]) => () =>
    void act.run(async () => {
      for (const p of ps) {
        await api.patch(`/api/projects/${p.id}`, { settings: { externalStage: p.stageHint!.stage } });
        setGone((g) => [...g, p.id]);
      }
      await onDone();
    });
  const no = (p: ProjectSummary) => () =>
    void act.run(async () => {
      await api.post(`/api/projects/${p.id}/stage-hint/dismiss`, { stage: p.stageHint!.stage });
      setGone((g) => [...g, p.id]);
    });
  return (
    <section className="hints" aria-label="פרויקטים שהתקדמו">
      <div className="hints-head">
        <h2>{rows.length === 1 ? 'פרויקט אחד כבר התקדם' : `${rows.length} פרויקטים כבר התקדמו`}</h2>
        <span className="small muted">לפי העדכונים מהסשנים. עדכון סוגר אישורים שנשארו פתוחים בשלבים הקודמים</span>
        {rows.length > 1 && (
          <button className="btn btn-sm" disabled={act.busy} onClick={set(rows)}>
            עדכן את כולם
          </button>
        )}
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      {rows.map((p) => (
        <div key={p.id} className="hint-row">
          <Link to={`/projects/${p.id}`} className="hint-what">
            <b>{p.name}</b>
            <span>
              {STAGE_BY_KEY[p.stageHint!.from].label} <Icon n="arrowLeft" /> <em>{STAGE_BY_KEY[p.stageHint!.stage].label}</em>
            </span>
          </Link>
          <p title={p.stageHint!.text}>{iconText(p.stageHint!.text)}</p>
          <span className="hint-act">
            <button className="btn btn-sm" disabled={act.busy} onClick={set([p])}>עדכן</button>
            <button className="btn btn-ghost btn-sm" disabled={act.busy} onClick={no(p)}>לא נכון</button>
          </span>
        </div>
      ))}
    </section>
  );
}

/** מתג GNSS | OA בכרטיס — הצד המסומן הוא הטאב של הפרויקט; לחיצה על הצד השני מעבירה אותו (settings.brand, גם מיתוג הקבצים ללקוח) */
function SpaceChip({ p, onDone }: { p: ProjectSummary; onDone: () => Promise<void> | void }) {
  const act = useAction();
  const b = brandOf(p);
  const move = (to: 'genesis' | 'studio') => async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (to === b) return;
    await act.run(() => api.patch(`/api/projects/${p.id}`, { settings: { brand: to } }));
    await onDone();
  };
  const opts: Array<{ key: 'genesis' | 'studio'; label: string }> = [
    { key: 'genesis', label: 'GNSS' },
    { key: 'studio', label: 'OA' },
  ];
  return (
    <span className="t-space-switch" dir="ltr" role="group" aria-label="לאיזה טאב הפרויקט שייך">
      {opts.map((o) => (
        <button
          key={o.key}
          type="button"
          className={`t-space-${o.key}`}
          aria-pressed={b === o.key}
          disabled={act.busy}
          onClick={move(o.key)}
          title={b === o.key ? `הפרויקט נמצא ב-${o.label}` : `העבר את הפרויקט ל-${o.label} (גם המיתוג של הקבצים ללקוח)`}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}

/** סגירה מהירה מהכרטיס: הסרטון נמסר והלקוח אישר — הפרויקט עובר ל"נמסרו". ביטול מחזיר להפקה */
function DoneToggle({ p, done, onDone }: { p: ProjectSummary; done: boolean; onDone: () => Promise<void> | void }) {
  const act = useAction();
  const toggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (done) {
      if (!window.confirm(`להחזיר את "${p.name}" להפקה?`)) return;
      await act.run(() => api.del(`/api/projects/${p.id}/delivered`));
    } else {
      if (!window.confirm(`לסמן את "${p.name}" כנסגר ואושר על ידי הלקוח?`)) return;
      await act.run(() => api.post(`/api/projects/${p.id}/delivered`, { note: 'נסגר ואושר' }));
    }
    await onDone();
  };
  // פרויקט שהושלם בתוך המערכת (שלב מסירה) — אין מה לבטל מכאן
  if (done && !p.state.deliveredAt) return null;
  return (
    <div className="row end" onClick={(e) => e.stopPropagation()}>
      <button className="btn btn-sm btn-ghost" disabled={act.busy} onClick={toggle} title={done ? 'החזרה להפקה' : 'הסרטון נמסר והלקוח אישר — הפרויקט יעבור ל"נמסרו"'}>
        {done ? <><Icon n="undo" /> החזר להפקה</> : <><Icon n="checkCircle" /> נסגר ואושר</>}
      </button>
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}

/** "הבא": מריץ את הצעד בעצמו כשאפשר (תסריט, סטורי בורד, פיילוט אנלימיטד), אחרת פותח את המקום הנכון */
/** תזכורת ללקוח: נוסח בסגנון של אוהד, עריכה, העתקה או פתיחה בוואטסאפ. Claude לא שולח — אתה לוחץ */
function NudgeModal({ p, onClose, onDone }: { p: ProjectSummary; onClose: () => void; onDone: () => Promise<void> | void }) {
  const share = p.lastShare!;
  const [name, setName] = useState(p.contact?.name ?? '');
  const [phone, setPhone] = useState(p.contact?.phone ?? '');
  const url = share.token ? `${window.location.origin}/s/${share.token}` : undefined;
  const make = (n: string) => nudgeText({ contactName: n, what: 'התסריט', sentAt: share.sentAt, viewed: share.views > 0, url });
  const [text, setText] = useState(make(name));
  const [touched, setTouched] = useState(false);
  const [copied, setCopied] = useState(false);
  const act = useAction();
  const wa = waLink(phone, text);
  const save = (nudged: boolean) =>
    act.run(() =>
      api.patch(`/api/projects/${p.id}`, { settings: { contactName: name.trim(), contactPhone: phone.trim(), ...(nudged ? { nudgedAt: new Date().toISOString() } : {}) } }),
    );
  return (
    <Modal title={`תזכורת ל${p.clientName || p.name}`} onClose={onClose}>
      <div className="stack gap-s" dir="rtl">
        <div className="small muted">
          נשלח לפני {daysSince(share.sentAt)} ימים · {share.views ? 'הלקוח פתח ועוד לא הגיב' : 'הקישור עוד לא נפתח'}
        </div>
        <div className="row gap-s wrap">
          <Field label="שם איש הקשר">
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (!touched) setText(make(e.target.value));
              }}
            />
          </Field>
          <Field label="טלפון (וואטסאפ)">
            <input dir="ltr" value={phone} placeholder="050-0000000" onChange={(e) => setPhone(e.target.value)} />
          </Field>
        </div>
        <textarea
          rows={7}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setTouched(true);
          }}
        />
        <div className="row gap-s wrap">
          {wa && (
            <a
              className="btn btn-primary"
              href={wa}
              target="_blank"
              rel="noreferrer"
              onClick={async () => {
                await save(true);
                await onDone();
              }}
            >
              <Icon n="send" /> פתח בוואטסאפ
            </a>
          )}
          <button
            className={wa ? 'btn' : 'btn btn-primary'}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(text);
                setCopied(true);
              } catch {
                /* בלי הרשאה ללוח — אפשר לסמן ולהעתיק ידנית */
              }
              await save(true);
              await onDone();
            }}
          >
            {copied ? <><Icon n="check" /> הועתק</> : 'העתק'}
          </button>
          <button
            className="btn btn-ghost"
            onClick={async () => {
              await save(true);
              await onDone();
              onClose();
            }}
          >
            הזכרתי, להסתיר ל-{NUDGE_AFTER_DAYS} ימים
          </button>
        </div>
        {!wa && <div className="small muted">הוסף טלפון כדי לפתוח ישר בוואטסאפ. השם והטלפון נשמרים לפרויקט.</div>}
        <InlineError error={act.error} onClose={act.clearError} />
      </div>
    </Modal>
  );
}

interface RunningItem { id: string; kind: 'job' | 'agent' | 'hf' | 'edit'; projectId: string; projectName: string; label: string; status: 'queued' | 'running'; since: string; cancel: string | null; tab: string }

/** "מה רץ עכשיו": כל מה שהמערכת והמחשב עובדים עליו, בכל הפרויקטים, עם עצירה */
function RunningNow() {
  const { data, reload } = useApi<RunningItem[]>('/api/running', { pollMs: 8000 });
  const act = useAction();
  if (!data?.length) return null;
  const running = data.filter((r) => r.status === 'running').length;
  return (
    <section className="t-section">
      <div className="t-section-head">
        <h2>רץ עכשיו</h2>
        <span className="muted small">{running} בעבודה · {data.length - running} בתור</span>
      </div>
      <div className="stack gap-s">
        {data.map((r) => (
          <div key={r.id} className="row between gap-s wrap running-row">
            <Link to={`/projects/${r.projectId}/${r.tab}`} className="small">
              <Tag tone={r.status === 'running' ? 'info' : 'neutral'}>{r.status === 'running' ? 'עובד' : 'בתור'}</Tag> <b>{r.projectName}</b> · {r.label}
            </Link>
            <span className="row gap-s small muted">
              {fmtRelative(r.since)}
              {r.cancel && (
                <button
                  className="btn btn-sm btn-ghost"
                  disabled={act.busy}
                  onClick={async () => {
                    await act.run(() => api.post(r.cancel!));
                    await reload();
                  }}
                >
                  עצור
                </button>
              )}
            </span>
          </div>
        ))}
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}

function NextStep({ p, onDone }: { p: ProjectSummary; onDone: () => Promise<void> | void }) {
  const act = useAction();
  const navigate = useNavigate();
  const [msg, setMsg] = useState('');
  const a = nextOf(p.state)!;
  const runs = a.kind === 'task';
  return (
    <div onClick={(e) => { e.stopPropagation(); e.preventDefault(); }}>
      <button
        className="t-next btn-link"
        disabled={act.busy}
        title={runs ? 'מריץ את הצעד הזה עכשיו' : 'פותח את המקום בפרויקט'}
        onClick={async () => {
          const r = await act.run(() => api.post<{ done?: string; navigate?: string }>(`/api/projects/${p.id}/next`));
          if (!r) return;
          if (r.navigate) navigate(`/projects/${p.id}/${r.navigate}`);
          else {
            setMsg(r.done ?? 'הופעל');
            await onDone();
          }
        }}
      >
        {runs ? <><Icon n="play" /> </> : ''}הבא: <b>{a.label}</b>
      </button>
      {msg && <div className="small ok-text"><Icon n="check" /> {msg}</div>}
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}

export function NewProjectModal({ space = savedSpace(), onClose }: { space?: SpaceKey; onClose: () => void }) {
  const [name, setName] = useState('');
  const [clientName, setClientName] = useState('');
  const { busy, error, run } = useAction();
  const navigate = useNavigate();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const p = await run(() => api.post<Project>('/api/projects', { name, clientName, ...(space !== 'all' ? { settings: { brand: space } } : {}) }));
    if (p) {
      onClose();
      navigate(`/projects/${p.id}/brief`);
    }
  };
  return (
    <Modal title="פרויקט חדש" onClose={onClose}>
      <form onSubmit={submit} className="stack">
        <Field label="שם הפרויקט" required>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} required />
        </Field>
        <Field label="לקוח">
          <input value={clientName} onChange={(e) => setClientName(e.target.value)} />
        </Field>
        <InlineError error={error} />
        <div className="row end">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            ביטול
          </button>
          <button className="btn btn-primary" disabled={busy || !name.trim()}>
            {busy ? 'יוצר…' : 'צור והמשך לאפיון'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** ייבוא פרויקטים קיימים מקובץ JSON — במצב האמיתי שלהם, בלי להפעיל AI או יצירה בתשלום */
function ImportButton({ onDone }: { onDone: () => Promise<void> | void }) {
  const act = useAction();
  const [msg, setMsg] = useState<string | null>(null);
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setMsg(null);
    const r = await act.run(async () => {
      let data: unknown;
      try {
        data = JSON.parse(await f.text());
      } catch {
        throw new Error('הקובץ אינו JSON תקין');
      }
      return api.post<{ imported: number; results: Array<{ name: string; skipped?: string }> }>('/api/import', data);
    });
    if (r) {
      const skipped = r.results.filter((x) => x.skipped).map((x) => x.name);
      setMsg(`יובאו ${r.imported} פרויקטים${skipped.length ? ` · דולגו (כבר קיימים): ${skipped.join(', ')}` : ''}`);
      await onDone();
    }
  };
  return (
    <span className="row gap-s">
      <label className="btn" title="ייבוא פרויקטים קיימים מקובץ — בלי להפעיל AI ובלי עלות">
        <Icon n="upload" /> ייבוא פרויקטים
        <input type="file" accept="application/json,.json" hidden onChange={onFile} disabled={act.busy} />
      </label>
      {msg && <Tag tone="ok">{msg}</Tag>}
      <InlineError error={act.error} onClose={act.clearError} />
    </span>
  );
}
