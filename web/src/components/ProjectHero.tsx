/**
 * ראש עמוד הפרויקט (AP 1.5): פס אחד דביק עם תמונת השער, השם, הסטטוס, טבעת התקדמות
 * וכפתור אחד לפעולה הבאה — ומסילת שלבים אחת בצד במקום פס שלבים + באנר + לשוניות.
 */
import { resumeStage, STAGE_BY_KEY, STATUS_LABELS, type ProjectState, type StageKey } from '@apos/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from './Icon';
import { assetUrl, thumbUrl } from '../lib/api';
import { MoreMenu, StatusBadge } from './ui';
import { LogoImg } from './LogoImg';
import { nextOf } from '../lib/decisions';

export type Cover = { mediaId?: string; assetId?: string; logo?: boolean } | null | undefined;

/** צבע קבוע לפרויקט (כמו בכרטיס בדשבורד) */
export function hueOf(id: string) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

export function coverSrc(cover: Cover) {
  if (cover?.mediaId) return `/api/media/${cover.mediaId}/file`;
  if (cover?.assetId) return assetUrl(cover.assetId);
  return null;
}

function Ring({ value }: { value: number }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  return (
    <svg className="ph-ring" viewBox="0 0 64 64" role="img" aria-label={`התקדמות ${value}%`}>
      <defs>
        <linearGradient id="ph-ring-g" x1="0" x2="1" y1="0" y2="1">
          <stop offset="0%" stopColor="#7ee6e6" />
          <stop offset="100%" stopColor="#c8a6ff" />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r={r} fill="none" stroke="currentColor" strokeOpacity="0.15" strokeWidth="6" />
      <circle
        cx="32"
        cy="32"
        r={r}
        fill="none"
        stroke="url(#ph-ring-g)"
        strokeWidth="6"
        strokeLinecap="round"
        strokeDasharray={`${(c * Math.min(100, Math.max(0, value))) / 100} ${c}`}
        transform="rotate(-90 32 32)"
      />
      <text x="32" y="36.5" textAnchor="middle" fontSize="14" fontWeight="700" fill="currentColor">
        {value}%
      </text>
    </svg>
  );
}

/** פס הפרויקט: שורה אחת שנשארת למעלה — איפה אני, מה המצב, ומה הפעולה הבאה. כל השאר ב-"⋯" */
export function ProjectHero({
  id,
  name,
  client,
  cover,
  state,
  meta,
  tab,
  tools,
  menu,
}: {
  id: string;
  name: string;
  client: string;
  cover: Cover;
  state: ProjectState;
  meta: ReactNode;
  tab: string;
  tools?: ReactNode;
  menu: ReactNode;
}) {
  const src = coverSrc(cover);
  const h = hueOf(id);
  const next = nextOf(state);
  return (
    <section className="phb" style={{ '--h1': h, '--h2': (h + 48) % 360 } as React.CSSProperties}>
      <span className={`phb-cover ${cover?.logo ? 'is-logo' : ''}`} style={{ viewTransitionName: 'project-cover' } as React.CSSProperties} aria-hidden>
        {src && cover?.logo ? <LogoImg src={src} /> : src ? <img src={thumbUrl(src)} alt="" /> : <b>{(client || name).trim().charAt(0)}</b>}
      </span>
      <div className="phb-main">
        <h1 title={name}>{name}</h1>
        <div className="phb-meta">
          <StatusBadge status={state.overallStatus} />
          {state.pipelineState === 'paused' && <span className="badge st-waiting_internal">מושהה</span>}
          {state.pipelineState === 'stopped' && <span className="badge st-blocked">עצור</span>}
          {meta}
        </div>
      </div>
      <div className="phb-side">
        {tools}
        <Ring value={state.progress} />
        {next && next.tab === tab ? (
          // כבר במסך של הפעולה: הכפתור הראשי נמצא במסך עצמו
          <span className="phb-next is-here" title={next.label}>
            <span>{next.label}</span>
          </span>
        ) : next ? (
          <Link className={`phb-next is-${next.kind}`} to={`/projects/${id}/${next.tab}`} title={next.label}>
            <span>{next.label}</span> <Icon n="arrowLeft" />
          </Link>
        ) : (
          <span className="phb-next is-done">הכול מעודכן <Icon n="check" /></span>
        )}
        <MoreMenu label="פעולות על הפרויקט">{menu}</MoreMenu>
      </div>
    </section>
  );
}

const ICON: Record<string, string> = { completed: 'check', blocked: 'block', needs_revision: 'undo', in_progress: 'more' };

/** מסילת השלבים: 9 שלבים עם הסטטוס שלהם + שאר מסכי הפרויקט. בטלפון — שורה נגללת */
export function StageRail({
  id,
  state,
  tab,
  stageTab,
  extra,
}: {
  id: string;
  state: ProjectState;
  tab: string;
  stageTab: Partial<Record<StageKey, string>>;
  extra: Array<{ key: string; label: string; icon: string }>;
}) {
  return (
    <nav className="rail" aria-label="שלבי ההפקה">
      <div className="rail-title">שלבי ההפקה</div>
      <ol className="rail-list">
        {state.stages.map((s) => {
          const def = STAGE_BY_KEY[s.key];
          const to = stageTab[s.key] ?? 'overview';
          const here = tab === to;
          const now = s.key === resumeStage(state.stages);
          return (
            <li key={s.key}>
              <Link
                to={`/projects/${id}/${to}`}
                className={`rail-step rs-${s.status} ${now ? 'rail-now' : ''} ${here ? 'rail-here' : ''}`}
                title={`${def.label} — ${STATUS_LABELS[s.status].he}\n${s.detail}`}
                aria-current={here ? 'page' : undefined}
              >
                <span className="rail-dot">{ICON[s.status] ? <Icon n={ICON[s.status]} size={15} /> : def.number}</span>
                <span className="rail-text">
                  <span className="rail-name">{def.label}</span>
                  <span className="rail-status">{s.availability === 'planned' ? 'בקרוב' : STATUS_LABELS[s.status].he}</span>
                </span>
              </Link>
            </li>
          );
        })}
      </ol>
      <div className="rail-sep" />
      <ul className="rail-extra">
        {extra.map((t) => (
          <li key={t.key}>
            <Link to={`/projects/${id}/${t.key}`} className={`rail-link ${tab === t.key ? 'rail-here' : ''}`} aria-current={tab === t.key ? 'page' : undefined}>
              <Icon n={t.icon} holo size={18} />
              <span>{t.label}</span>
            </Link>
          </li>
        ))}
        <li>
          <Link to={`/photoedit?project=${id}`} className="rail-link" title="עורך עיצובים סטטיים: מודעות, באנרים ופוסטים, עם תמונות הפרויקט">
            <Icon n="palette" holo size={18} />
            <span>PHOTOEDIT</span>
          </Link>
        </li>
      </ul>
    </nav>
  );
}

/** בראש עמוד של שלב: איפה אני, מה המצב, ומעבר לשלב הקודם / הבא — כל שלב עמוד נפרד */
export function StageNav({ id, state, stage }: { id: string; state: ProjectState; stage: StageKey }) {
  const i = state.stages.findIndex((s) => s.key === stage);
  if (i < 0) return null;
  const cur = state.stages[i];
  const def = STAGE_BY_KEY[stage];
  const prev = state.stages[i - 1];
  const next = state.stages[i + 1];
  const now = resumeStage(state.stages);
  const step = (s: (typeof state.stages)[number] | undefined, dir: 'prev' | 'next') =>
    s ? (
      <Link to={`/projects/${id}/${s.key}`} className={`stage-nav-step rs-${s.status}`} title={`${STAGE_BY_KEY[s.key].label} — ${STATUS_LABELS[s.status].he}`}>
        {dir === 'prev' ? <><Icon n="arrowRight" /> </> : ''}
        <span className="muted">{STAGE_BY_KEY[s.key].number}</span> {STAGE_BY_KEY[s.key].label}
        {dir === 'next' ? <> <Icon n="arrowLeft" /></> : ''}
      </Link>
    ) : (
      <span />
    );
  return (
    <div className="stage-nav" dir="rtl">
      {step(prev, 'prev')}
      <div className="stage-nav-here">
        <strong>
          <span className="muted">{def.number}</span> {def.label}
        </strong>
        <span className={`stage-nav-status rs-${cur.status}`}>{STATUS_LABELS[cur.status].he}</span>
        {cur.detail && <span className="small muted">{cur.detail}</span>}
        {now !== stage && (
          <Link className="small" to={`/projects/${id}/${now}`}>
            הפרויקט עומד ב{STAGE_BY_KEY[now].label}
          </Link>
        )}
      </div>
      {step(next, 'next')}
    </div>
  );
}
