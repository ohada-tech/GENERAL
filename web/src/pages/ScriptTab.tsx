import { VersionQa } from '../components/QaPanel';
import {
  nextScriptNumbers,
  scriptApprovalInfo,
  scriptChangeSize,
  versionLabel,
  computeTiming,
  diffScripts,
  SCRIPT_STATUS_LABELS,
  STORY_ROLE_LABELS,
  countWords,
  denseScenes,
  hookOptions,
  narrationText,
  splitDenseScenes,
  sectionNumber,
  wordsPerSecond,
  parseEditedScriptText,
  qaFixNote,
  STORY_ROLES,
  type Approval,
  type Comment,
  type Job,
  type ScriptApprovalInfo,
  type ScriptContent,
  type ScriptVersion,
} from '@apos/shared';
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { DocsSendDialog } from '../components/DocsSendDialog';
import { copy, ShareDialog, videoNameFor } from '../components/ShareDialog';
import { ClientFeedbackChanges, ClientFeedbackImport, type FeedbackImport } from '../components/ClientFeedback';
import { ClientTrailCard, TrailChips, type ClientTrailData } from '../components/ClientTrail';
import { allVersionChanges, ChangeLine, ChangeRecord, Marked, MarkedText, pickChanges, useChangeMode, type VersionChanges } from '../components/ScriptChanges';
import { ClientWordsBlock, SceneWords, wordsFor, type ShownWords } from '../components/ClientWords';
import { ConfirmButton, Empty, ErrorBox, Field, InlineError, Loading, ModeTag, StatusBadge, Tag } from '../components/ui';
import { api, isCloud, useAction, useApi } from '../lib/api';
import { fmtDate, fmtDateTime } from '../lib/format';
import type { TabProps } from './ProjectPage';
import { LikeButton } from '../components/LikeButton';
import { Icon, iconText } from '../components/Icon';
import { NarrationOrder } from '../components/NarrationOrder';

/**
 * "⚡ מהיר" לכתיבת תסריט (אוהד 8.12: "בצ'אט זה לוקח שנייה, למה פה כמה דקות?"):
 * שתי הודעות ל-ChatGPT במקום 8–20, בלי סבבי QA. הבחירה נשמרת במכשיר ומשותפת ל"טיוטה חדשה" ול"כתוב מחדש".
 */
const FAST_KEY = 'apos.script.fast';
const fastSubs = new Set<() => void>();
function readFast() {
  try {
    return localStorage.getItem(FAST_KEY) === '1';
  } catch {
    return false;
  }
}
function setFast(on: boolean) {
  try {
    localStorage.setItem(FAST_KEY, on ? '1' : '0');
  } catch {
    /* מצב פרטי — נשאר לחלון הזה בלבד */
  }
  fastSubs.forEach((f) => f());
}
function useFastScript(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(
    (cb) => {
      fastSubs.add(cb);
      return () => fastSubs.delete(cb);
    },
    readFast,
  );
  return [on, setFast];
}
function FastToggle() {
  const [fast, set] = useFastScript();
  if (isCloud()) return null;
  return (
    <label className="row gap-s small" title="מהיר: ChatGPT כותב בשתי הודעות (כ-1–2 דקות) בלי סבבי QA אוטומטיים. ה-QA רץ אחר כך כשפותחים את הגרסה, ולא משנה אותה. כבוי = התהליך המלא (8–20 הודעות, עד 20 דקות)">
      <input type="checkbox" checked={fast} onChange={(e) => set(e.target.checked)} /> <Icon n="bolt" /> מהיר
    </label>
  );
}

interface ScriptsData {
  versions: ScriptVersion[];
  approvals: Approval[];
  comments: Record<string, Comment[]>;
  deleted?: Array<{ id: string; label: string; createdAt: string; changeNote: string }>;
  /** מעקב מול הלקוח: מה נשלח, מה חזר ומה תוקן (רק בגרסת השרת) */
  clientTrail?: ClientTrailData;
}

const SOURCE_LABEL: Record<string, string> = { ai: 'AI', ai_revision: 'תיקון AI', manual: 'ידני', demo: 'DEMO' };

const statusTone = (s: string) =>
  s === 'client_approved' ? 'completed' : s === 'internal_approved' ? 'waiting_client' : s === 'changes_requested' ? 'needs_revision' : 'waiting_internal';

export function ScriptTab({ detail, reload: reloadProject }: TabProps) {
  const { project, state } = detail;
  const scriptStage = state.stages.find((s) => s.key === 'script')!;
  const running = scriptStage.status === 'in_progress';
  const { data, error, loading, reload } = useApi<ScriptsData>(`/api/projects/${project.id}/scripts`, {
    pollMs: running ? 2000 : 8000,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [compareId, setCompareId] = useState<string>('');
  const [editing, setEditing] = useState<ScriptContent | null>(null);
  const [editMode, setEditMode] = useState<EditorMode | undefined>(undefined);
  const gen = useAction();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // "+ הוספה ידנית": נוסח שהלקוח ערך ← עורך ← טיוטה חדשה
  const [manualOpen, setManualOpen] = useState(false);
  const [manualNote, setManualNote] = useState<string | null>(null);
  // הערות לקוח שיובאו (רק בגרסת השרת)
  const feedback = useApi<{ imports: FeedbackImport[] }>(isCloud() ? null : `/api/projects/${project.id}/feedback`, { pollMs: running ? 4000 : 0 });

  const versions = data?.versions ?? [];
  const changes = useMemo(() => allVersionChanges(data?.versions ?? [], data?.clientTrail), [data]);
  const latest = versions[0] ?? null;
  const selected = versions.find((v) => v.id === selectedId) ?? latest;

  // כשנוצרת גרסה חדשה — עבור אליה אוטומטית
  const latestId = latest?.id;
  useEffect(() => {
    setSelectedId(null);
    if (!isCloud()) void feedback.reload(); // גרסה מהערות לקוח ← טבלת "מה שונה"
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestId]);

  const refresh = async () => {
    await Promise.all([reload(), reloadProject(), isCloud() ? null : feedback.reload()]);
  };
  const imports = feedback.data?.imports ?? [];
  const pendingImport = imports.find((i) => i.status === 'draft') ?? null;
  const fromClient = selected ? imports.find((i) => i.resultVersionId === selected.id) : undefined;

  const generate = async () => {
    const r = await gen.run(() => api.post(`/api/projects/${project.id}/scripts/generate`, readFast() ? { fast: true } : {}));
    if (r) await refresh();
  };

  if (!project.briefCompletedAt && versions.length === 0) {
    return (
      <Empty title="התסריט ממתין להשלמת האפיון">
        <Link to={`/projects/${project.id}/brief`}>השלם את האפיון וסמן אותו כמוכן</Link> — כתיבת התסריט תופעל אוטומטית.
      </Empty>
    );
  }
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;

  const providerMode = project.settings.textProvider === 'demo' ? 'demo' : 'auto';

  return (
    <div className="script-layout">
      <aside className="card versions">
        <div className="row between wrap gap-s">
          <h2>גרסאות</h2>
          <div className="row gap-s wrap">
            <FastToggle />
            <button className="btn btn-sm" onClick={generate} disabled={gen.busy || running || !project.briefCompletedAt} title="יוצר גרסה חדשה מהאפיון בלי למחוק קודמות">
              {latest ? <><Icon n="plus" /> טיוטה חדשה (AI)</> : 'צור טיוטה (AI)'}
            </button>
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => {
                setEditing(null);
                setFeedbackOpen(false);
                setManualOpen(true);
              }}
              disabled={manualOpen || !project.briefCompletedAt}
              title="תסריט שהלקוח ערך (או כל נוסח אחר) — הדבק או העלה Word, והוא נשמר כטיוטה חדשה"
            >
              <Icon n="plus" /> הוספה ידנית
            </button>
          </div>
        </div>
        <div className="small muted row gap-s">
          ספק: <ModeTag mode={providerMode} /> {project.settings.textProvider === 'openai' ? project.settings.textModel || 'מודל ברירת מחדל' : ''}
        </div>
        {!isCloud() && versions.length > 0 && (
          <button className="btn btn-sm btn-ghost" onClick={() => setFeedbackOpen(true)} disabled={feedbackOpen} title="Google Doc, Word או טקסט עם הערות הלקוח ← תיקון התסריט">
            <Icon n="inbox" /> הערות לקוח{pendingImport ? ' (ממתין לתיקון)' : ''}
          </button>
        )}
        <InlineError error={gen.error} onClose={gen.clearError} />
        {running && <RunningNotice projectId={project.id} detail={scriptStage.detail} onDone={refresh} />}
        {scriptStage.status === 'blocked' && (
          <div className="error-box small">
            {scriptStage.detail} <Link to={`/projects/${project.id}/jobs`}>פרטים וניסיון חוזר</Link>
          </div>
        )}
        {versions.length === 0 && !running && <div className="muted small">אין עדיין גרסאות. צור טיוטה ב-AI או כתוב ידנית.</div>}
        <ul className="version-list">
          {versions.map((v) => (
            <li key={v.id}>
              <button className={`version-item ${selected?.id === v.id ? 'on' : ''}`} onClick={() => { setSelectedId(v.id); setEditing(null); setManualNote(null); }}>
                <span className="row between">
                  <strong>
                    {v.id === latest?.id && (v.status === 'internal_approved' || v.status === 'client_approved') ? <Icon n="star" holo /> : ''}v{v.label}
                  </strong>
                  <StatusBadge status={statusTone(v.status)} label={SCRIPT_STATUS_LABELS[v.status]} />
                </span>
                <span className="small muted">
                  {SOURCE_LABEL[v.source]} · {fmtDateTime(v.createdAt)}
                </span>
                <ApprovedOn info={scriptApprovalInfo(v, versions, data?.approvals ?? [])} short />
                {v.changeNote && (
                  <span className="small clamp-2" title={v.changeNote}>
                    {iconText(v.changeNote)}
                  </span>
                )}
                <TrailChips t={data?.clientTrail?.versions[v.id]} />
              </button>
              <LikeButton kind="script" variant="version" id={v.id} liked={!!v.favorite} onChanged={() => void refresh()} />
            </li>
          ))}
        </ul>
        {(data?.deleted?.length ?? 0) > 0 && <DeletedVersions items={data!.deleted!} onDone={refresh} />}
        {versions.length === 0 && (
          <button className="btn btn-sm" onClick={() => { setEditMode('all'); setEditing({ title: '', logline: '', scenes: [] }); }}>
            כתוב תסריט ידנית
          </button>
        )}
      </aside>

      <div className="script-main">
        {latest && !editing && !running && !isCloud() && latest.content.scenes.length > 0 && (
          <FastApproveBar projectId={project.id} version={latest} clientName={project.clientName} onDone={refresh} />
        )}
        {manualOpen && !editing && (
          <ManualScriptAdd
            projectId={project.id}
            versions={versions}
            defaultBaseId={selected?.id ?? null}
            onClose={() => setManualOpen(false)}
            onParsed={(baseId, content, note) => {
              setSelectedId(baseId);
              setManualNote(note);
              setManualOpen(false);
              setEditMode(undefined);
              setEditing(content);
            }}
          />
        )}
        {feedbackOpen && !editing && (
          <ClientFeedbackImport
            projectId={project.id}
            versions={versions}
            running={running}
            draft={pendingImport}
            onClose={() => setFeedbackOpen(false)}
            onDone={refresh}
          />
        )}
        {editing ? (
          <ScriptEditor
            projectId={project.id}
            base={selected}
            initial={editing}
            language={project.brief.language}
            target={project.brief.durationSec}
            versions={versions}
            initialNote={manualNote ?? ''}
            manual={manualNote !== null}
            initialMode={editMode}
            onCancel={() => {
              setEditing(null);
              setManualNote(null);
            }}
            onSaved={async () => {
              setEditing(null);
              setManualNote(null);
              await refresh();
            }}
          />
        ) : selected ? (
          <>
            <VersionView
              version={selected}
              approval={scriptApprovalInfo(selected, versions, data?.approvals ?? [])}
              changes={changes[selected.id]}
              words={wordsFor(selected.id, changes[selected.id], data?.clientTrail)}
              isLatest={selected.id === latest?.id}
              language={project.brief.language}
              target={project.brief.durationSec}
              videoName={videoNameFor(project)}
              contact={{ projectId: project.id, name: project.settings.contactName ?? '' }}
              docsSent={!!data?.clientTrail?.versions[selected.id]?.sends.some((s) => s.via === 'gdoc')}
              onEdit={(mode) => {
                setManualNote(null);
                setEditMode(mode);
                setEditing(structuredClone(selected.content));
              }}
              onChanged={refresh}
            />
            <ChangeRecord who={project.settings.contactName || 'הלקוח'} versions={versions} all={changes} trail={data?.clientTrail} selectedId={selected.id} onSelect={(id) => { setSelectedId(id); window.scrollTo({ top: 0 }); }} />
            {data?.clientTrail && (
              <ClientTrailCard
                versionId={selected.id}
                label={selected.label}
                trail={data.clientTrail.versions[selected.id]}
                events={data.clientTrail.events}
                onChanged={refresh}
              />
            )}
            {fromClient && <ClientFeedbackChanges imp={fromClient} base={versions.find((v) => v.id === fromClient.baseVersionId)} result={selected} />}
            <VersionQa version={selected} onDone={reload} />
            <ImproveBar projectId={project.id} version={selected} isLatest={selected.id === latest?.id} running={running} onDone={refresh} />
            {selected.id === latest?.id && (
              <ApprovalPanel version={selected} approvals={data!.approvals} running={running} onDone={refresh} clientName={project.clientName} />
            )}
            <Compare versions={versions} selected={selected} compareId={compareId} setCompareId={setCompareId} />
            <Comments projectId={project.id} version={selected} comments={data!.comments[selected.id] ?? []} onDone={reload} />
          </>
        ) : (
          !running && <Empty title="אין תסריט להצגה" />
        )}
      </div>
    </div>
  );
}

function TimingSummary({ content, language, target }: { content: ScriptContent; language: string; target: number | null }) {
  const t = computeTiming(content, language, target);
  const off = t.deviationPct !== null && Math.abs(t.deviationPct) > 15;
  return (
    <div className="row gap-s small">
      <Tag tone={off ? 'warn' : 'neutral'}>
        משך סצנות: {t.totalSec}ש׳{target ? ` / יעד ${target}ש׳` : ''}
        {t.deviationPct !== null && ` (${t.deviationPct > 0 ? '+' : ''}${t.deviationPct}%)`}
      </Tag>
      <Tag tone="neutral" title="לפי קצב דיבור משוער">
        זמן הקראה משוער: {t.narrationSec}ש׳
      </Tag>
      {t.scenes.some((s) => s.tooDense) && <Tag tone="warn">יש סצנות עם קריינות ארוכה מהמשך</Tag>}
    </div>
  );
}

/** "רץ כעת…" + ביטול המשימה (תוצאה של משימה שבוטלה באמצע לא נשמרת) */
function RunningNotice({ projectId, detail, onDone }: { projectId: string; detail: string; onDone: () => Promise<void> | void }) {
  const jobs = useApi<Job[]>(isCloud() ? null : `/api/projects/${projectId}/jobs`, { pollMs: 3000 });
  const act = useAction();
  const active = (jobs.data ?? []).find((j) => j.type.startsWith('script.') && (j.status === 'queued' || j.status === 'running'));
  const cancel = async () => {
    if (!active) return;
    const r = await act.run(() => api.post(`/api/jobs/${active.id}/cancel`));
    if (r) await Promise.all([jobs.reload(), onDone()]);
  };
  return (
    <div className="notice row between gap-s">
      <span>
        <span className="spinner" /> {detail}
      </span>
      {active && (
        <button className="btn btn-sm btn-danger-ghost" disabled={act.busy} onClick={cancel} title="עוצר את המשימה. מה שכבר נשלח ל-AI לא יישמר כגרסה.">
          <Icon n="x" /> בטל
        </button>
      )}
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}

/** גרסאות שנמחקו — מוסתרות, ואפשר לשחזר */
function DeletedVersions({ items, onDone }: { items: NonNullable<ScriptsData['deleted']>; onDone: () => Promise<void> | void }) {
  const act = useAction();
  return (
    <details className="deleted-versions">
      <summary className="small muted"><Icon n="trash" /> גרסאות שנמחקו ({items.length})</summary>
      <ul>
        {items.map((v) => (
          <li key={v.id} className="row between gap-s small">
            <span>
              v{v.label} <span className="muted">· {fmtDateTime(v.createdAt)}</span>
            </span>
            <button
              className="btn-link small"
              disabled={act.busy}
              onClick={async () => {
                const r = await act.run(() => api.post(`/api/scripts/${v.id}/restore`));
                if (r) await onDone();
              }}
            >
              שחזר
            </button>
          </li>
        ))}
      </ul>
      <InlineError error={act.error} onClose={act.clearError} />
    </details>
  );
}

type EditorMode = 'all' | 'narr' | 'order' | 'text';

/** שורות, מילים והשורה הארוכה ביותר בטקסט שעולה במושן */
function motionTextStats(t: string) {
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  return { lines: lines.length, words: countWords(t), longest: Math.max(0, ...lines.map((l) => l.length)) };
}

function mostlyHebrew(c: ScriptContent) {
  const text = c.scenes.map((s) => `${s.narration} ${s.onScreenText}`).join(' ');
  const he = (text.match(/[֐-׿]/g) ?? []).length;
  const en = (text.match(/[A-Za-z]/g) ?? []).length;
  return he >= en;
}

/** מתי אושר התסריט ומי אישר (אוהד 29.12) */
function ApprovedOn({ info, short }: { info: ScriptApprovalInfo | null; short?: boolean }) {
  if (!info) return null;
  const who = info.kind === 'client' ? 'אושר ע"י הלקוח' : 'אושר פנימית';
  const name = info.by && info.by !== 'הלקוח' ? info.by : '';
  const date = info.imported ? `לפני ${fmtDate(info.at)}` : fmtDate(info.at);
  const title = info.imported
    ? 'האישור ניתן לפני שהפרויקט יובא למערכת. זה תאריך הייבוא'
    : `${fmtDateTime(info.at)}${name ? ` · ${name}` : ''}${info.note ? ` · ${info.note}` : ''}`;
  return (
    <span className="small approved-on" title={title}>
      <Icon n="check" /> {short ? `${info.kind === 'client' ? 'לקוח' : 'פנימי'} · ${date}` : `${who}${name ? ` (${name})` : ''} · ${date}`}
      {info.viaLabel && ` · זהה ל-v${info.viaLabel}`}
    </span>
  );
}

/** העתקת הקריינות נטו: בלי ויזואל, טקסט על המסך, הערות ומספרי סצנות (אוהד 30.12) */
function CopyNarration({ content }: { content: ScriptContent }) {
  const [state, setState] = useState<'copied' | 'failed' | null>(null);
  const text = narrationText(content);
  useEffect(() => setState(null), [text]);
  useEffect(() => {
    if (!state) return;
    const t = setTimeout(() => setState(null), 2000);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      className="btn btn-sm"
      disabled={!text}
      onClick={async () => setState((await copy(text)) ? 'copied' : 'failed')}
      title={text ? 'מעתיק רק את מילות הקריינות, שורה לכל סצנה' : 'אין קריינות בגרסה הזו'}
    >
      {state === 'copied' ? <><Icon n="check" /> הועתק</> : state === 'failed' ? 'ההעתקה נכשלה, נסה שוב' : <><Icon n="copy" /> העתק קריינות</>}
    </button>
  );
}

function VersionView({
  version,
  approval,
  changes,
  words,
  isLatest,
  language,
  target,
  videoName,
  contact,
  docsSent,
  onEdit,
  onChanged,
}: {
  version: ScriptVersion;
  approval: ScriptApprovalInfo | null;
  changes: VersionChanges | undefined;
  words: ShownWords[];
  isLatest: boolean;
  language: string;
  target: number | null;
  videoName: string;
  contact: { projectId: string; name: string };
  /** הגרסה כבר סומנה כנשלחה ב-Google Docs */
  docsSent: boolean;
  onEdit: (mode?: EditorMode) => void;
  onChanged: () => Promise<void> | void;
}) {
  const fin = useAction();
  const [sharing, setSharing] = useState(false);
  const [docs, setDocs] = useState(false);
  const del = useAction();
  const isFinal = isLatest && (version.status === 'internal_approved' || version.status === 'client_approved');
  const chooseFinal = async () => {
    const r = await fin.run(() => api.post(`/api/scripts/${version.id}/choose-final`));
    if (r) await onChanged();
  };
  const timing = computeTiming(version.content, language, target);
  // תרגום לתצוגה בלבד: עברית ↔ אנגלית לפי השפה שבה התסריט באמת כתוב (לא לפי הבריף — שם כתוב לפעמים "עברית" לתסריט באנגלית)
  const srcLang: 'he' | 'en' = mostlyHebrew(version.content) ? 'he' : 'en';
  const toLang: 'he' | 'en' = srcLang === 'he' ? 'en' : 'he';
  const [translated, setTranslated] = useState<ScriptContent | null>(null);
  const tr = useAction();
  useEffect(() => setTranslated(null), [version.id]);
  // "to English" / "to Hebrew": השפה של המקור מחזירה למקור, השנייה מתרגמת (לתצוגה, ל-PDF ול-Word)
  const showLang = async (lang: 'he' | 'en') => {
    if (lang === srcLang) return setTranslated(null);
    if (translated) return;
    const r = await tr.run(() => api.post<{ content: ScriptContent }>(`/api/scripts/${version.id}/translate`, { to: lang }));
    if (r) setTranslated(r.content);
  };
  const shown: 'he' | 'en' = translated ? toLang : srcLang;
  const c = translated ?? version.content;
  // כיוון לפי השפה של מה שמוצג (גם אחרי תרגום)
  const ltr = !mostlyHebrew(c);
  // תצוגה: כל התסריט / רק הטקסט שעולה במושן (נזכר בין כניסות)
  const [view, setView] = useState<'table' | 'text'>(() => {
    try {
      return localStorage.getItem('apos.script.view') === 'text' ? 'text' : 'table';
    } catch {
      return 'table';
    }
  });
  const setViewMode = (v: 'table' | 'text') => {
    setView(v);
    try {
      localStorage.setItem('apos.script.view', v);
    } catch {
      /* אין אחסון */
    }
  };
  // מה השתנה: סימון עדין על הטקסט עצמו (על המקור, לא על תרגום). מבנה התסריט לא משתנה
  const [changeMode, setChangeMode] = useChangeMode();
  const [showBefore, setShowBefore] = useState(false);
  const diff = translated ? null : (pickChanges(changes, changeMode)?.changes ?? null);
  const chg = (i: number) => diff?.scenes.find((s) => s.index === i);
  // כמה הוקים לבחירה: מוצגים כחלופות, לא כשורות קריינות ברצף
  const hooks = hookOptions(c);
  const textScenes = c.scenes.filter((s) => s.onScreenText.trim()).length;
  return (
    <section className="card">
      <div className="row between version-head">
        <div>
          <h2>
            v{version.label} · {c.title || 'ללא כותרת'}{' '}
            {version.source === 'demo' ? <ModeTag mode="demo" /> : version.source === 'manual' ? <ModeTag mode="manual" /> : <ModeTag mode="auto" />}
          </h2>
          <div className="small muted">
            {version.provider ? (version.provider === "collab" ? version.model : `${version.provider} · ${version.model}`) : `נכתב ע"י ${version.createdBy}`} · {fmtDateTime(version.createdAt)}
            {!isLatest && ' · גרסה ישנה (לקריאה)'}
          </div>
          <ApprovedOn info={approval} />
        </div>
        {/* הסדר שאוהד ביקש: עריכה, מחיקה, PDF, Word, שפה, בחר כסופי, ובסוף שלח ללקוח */}
        <div className="row gap-s version-actions">
          <button className="btn" onClick={() => onEdit()} title="בסיום תבחר: לשמור על הגרסה הזו או כגרסה חדשה">
            <Icon n="pen" /> ערוך
          </button>
          {version.status !== 'client_approved' && (
            <ConfirmButton
              className="btn btn-danger-ghost"
              confirmLabel="למחוק? לחץ שוב"
              disabled={del.busy}
              onConfirm={async () => {
                const r = await del.run(() => api.del(`/api/scripts/${version.id}`));
                if (r) await onChanged();
              }}
            >
              <Icon n="trash" /> מחק
            </ConfirmButton>
          )}
          {!isCloud() && (
            <a className="btn" href={`/api/scripts/${version.id}/view${translated ? `?lang=${toLang}` : ''}`} target="_blank" rel="noopener" title={translated ? 'פותח את התרגום בדפדפן — ומשם שמירה כ-PDF' : "פותח את התסריט בדפדפן, ממותג — ומשם 'שמור כ-PDF' לשליחה ללקוח"}>
              <Icon n="eye" /> פתח / PDF
            </a>
          )}
          {!isCloud() && (
            <a className="btn" href={`/api/scripts/${version.id}/docx${translated ? `?lang=${toLang}` : ''}`} download title={translated ? 'קובץ Word של התרגום' : 'קובץ Word מעוצב לשליחה ללקוח — בלי הערות פנימיות'}>
              <Icon n="download" /> Word
            </a>
          )}
          {!isCloud() && (
            <div className="seg lang-seg" role="group" aria-label="שפת התצוגה" title="תרגום לתצוגה, ל-PDF ול-Word — הגרסה עצמה לא משתנה">
              <button className={shown === 'en' ? 'on' : ''} disabled={tr.busy} onClick={() => showLang('en')}>
                {tr.busy && toLang === 'en' ? '…' : 'to English'}
              </button>
              <button className={shown === 'he' ? 'on' : ''} disabled={tr.busy} onClick={() => showLang('he')}>
                {tr.busy && toLang === 'he' ? '…' : 'to Hebrew'}
              </button>
            </div>
          )}
          {isFinal ? (
            <Tag tone="ok"><Icon n="star" holo /> הגרסה הסופית</Tag>
          ) : (
            <button
              className="btn"
              disabled={fin.busy}
              onClick={chooseFinal}
              title={isLatest ? 'מאשר את הגרסה הזו פנימית כגרסה הסופית' : 'יוצר עותק של הגרסה הזו כגרסה האחרונה ומאשר אותו כסופי (ההיסטוריה נשמרת)'}
            >
              <Icon n="star" holo /> בחר כסופי
            </button>
          )}
          {!isCloud() && (
            <button className="btn" onClick={() => setDocs(true)} title="קישור ישיר לתסריט ב-Google Docs + הודעת וואטסאפ, וסימון שנשלח ללקוח">
              <Icon n="link" /> שלח כ-Docs
            </button>
          )}
          {!isCloud() && (
            <button className="btn btn-primary" onClick={() => setSharing(true)} title="קישור פרטי ללקוח + הודעת וואטסאפ מוכנה, ומעקב אם הוא פתח">
              <Icon n="send" /> שלח ללקוח
            </button>
          )}
        </div>
      </div>
      <InlineError error={tr.error} onClose={tr.clearError} />
      <InlineError error={fin.error} onClose={fin.clearError} />
      {docs && (
        <DocsSendDialog version={version} videoName={videoName} contactName={contact.name} alreadySent={docsSent} onChanged={onChanged} onClose={() => setDocs(false)} />
      )}
      {sharing && <ShareDialog version={version} lang={translated ? toLang : null} videoName={videoName} contact={contact} onClose={() => setSharing(false)} />}
      <InlineError error={del.error} onClose={del.clearError} />
      {translated && <div className="notice small">מוצג תרגום ל{toLang === 'he' ? 'עברית' : 'אנגלית'} · Word ו-PDF מורידים עכשיו את התרגום · "{srcLang === 'he' ? 'to Hebrew' : 'to English'}" מחזיר למקור</div>}
      {c.logline && <p className="logline" dir={ltr ? 'ltr' : 'rtl'}>{c.logline}</p>}
      <TimingSummary content={version.content} language={language} target={target} />
      <div className="row between wrap gap-s">
        <div className="seg editor-mode" role="tablist" aria-label="תצוגה">
          <button role="tab" aria-selected={view === 'table'} className={view === 'table' ? 'on' : ''} onClick={() => setViewMode('table')}>
            כל התסריט
          </button>
          <button role="tab" aria-selected={view === 'text'} className={view === 'text' ? 'on' : ''} onClick={() => setViewMode('text')} title="רק הטקסטים שעולים על המסך במושן גרפיק">
            <Icon n="type" /> טקסט במושן ({textScenes})
          </button>
        </div>
        <CopyNarration content={c} />
        {!translated && (
          <button className="btn btn-sm" onClick={() => onEdit('order')} title="הקריינות משפט אחרי משפט, ומשנים את הסדר בגרירה">
            <Icon n="grip" /> סדר משפטים
          </button>
        )}
        {!translated && <ChangeLine vc={changes} mode={changeMode} setMode={setChangeMode} showBefore={showBefore} setShowBefore={setShowBefore} />}
        {view === 'text' && (
          <button className="btn btn-sm" onClick={() => onEdit('text')} disabled={!!translated} title={translated ? 'עורכים את המקור — חזור לשפת המקור' : 'עריכת כל הטקסטים במקום אחד'}>
            <Icon n="pen" /> ערוך טקסטים
          </button>
        )}
      </div>
      {view === 'text' && (
        <div className="motion-view" dir={ltr ? 'ltr' : 'rtl'}>
          {c.scenes.map((s, i) => {
            const st = motionTextStats(s.onScreenText);
            return (
              <div key={s.id} className={`motion-row ${st.lines ? '' : 'empty'}`}>
                <div className="narr-meta small">
                  <strong>{i + 1}</strong>
                  <span className="muted">{STORY_ROLE_LABELS[s.storyRole] ?? s.storyRole}</span>
                  <span className="muted">{s.estDurationSec}{ltr ? 's' : ' ש׳'}</span>
                </div>
                <div>
                  {st.lines && chg(i)?.fields.onScreenText ? (
                    <div className="motion-text motion-marked">
                      <MarkedText change={chg(i)!.fields.onScreenText!} />
                    </div>
                  ) : st.lines ? (
                    <div className="motion-text">
                      {s.onScreenText.split('\n').map((l) => l.trim()).filter(Boolean).map((l, k) => (
                        <div key={k}>{l}</div>
                      ))}
                    </div>
                  ) : (
                    <div className="muted small">{ltr ? 'No on-screen text' : 'בלי טקסט על המסך'}</div>
                  )}
                  {s.narration && <div className="small muted motion-narr"><Icon n="mic" /> {s.narration}</div>}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {/* תסריט באנגלית: משמאל לימין; בעברית: מימין לשמאל. בשניהם: קריינות, טקסט על המסך, ויזואל, ואז השאר */}
      <ClientWordsBlock words={words} who={contact.name || 'הלקוח'} />
      {view === 'table' && <table className={`scenes-table ${ltr ? 'scenes-ltr' : ''}`} dir={ltr ? 'ltr' : 'rtl'}>
        <thead>
          <tr>
            {(ltr ? ['Narration', 'On-screen text', 'Visual', 'Duration', 'Notes'] : ['קריינות', 'טקסט על המסך', 'מה רואים', 'משך', 'הערות']).map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {c.scenes.map((s, i) => (
            <Fragment key={s.id}>
            {hooks.length > 0 && (i === 0 || i === hooks.length) && (
              <tr className="hooks-head">
                <td colSpan={5}>{i === 0 ? <><b>קודם בוחרים פתיחה: {hooks.length} אפשרויות</b> <span className="muted">רק אחת מהן תיכנס לסרטון</span></> : <b>המשך התסריט</b>}</td>
              </tr>
            )}
            <tr className={hooks[i] ? 'hook-option' : undefined}>
              <td className="narration">
                <div className="scene-tag">
                  {hooks[i] ? <><b>אפשרות {hooks[i].n}</b> <Tag>{hooks[i].name}</Tag></> : <><b>{sectionNumber(hooks, i)}</b> <Tag>{STORY_ROLE_LABELS[s.storyRole] ?? s.storyRole}</Tag></>}
                  {!translated && <SceneWords words={words} scene={i} />}
                  {chg(i)?.status === 'added' && <span className="chg-note">סצנה חדשה</span>}
                </div>
                <Marked change={chg(i)?.fields.narration} showBefore={showBefore}>{hooks[i]?.narration ?? s.narration}</Marked>
              </td>
              <td><Marked change={chg(i)?.fields.onScreenText} showBefore={showBefore}>{s.onScreenText}</Marked></td>
              <td><Marked change={chg(i)?.fields.visualAction} showBefore={showBefore}>{s.visualAction}</Marked></td>
              <td className={timing.scenes[i]?.tooDense ? 'warn-text' : ''}>
                {s.estDurationSec}
                {ltr ? 's' : 'ש׳'}
                <div className="small muted">
                  {ltr ? 'read' : 'הקראה'} ~{timing.scenes[i]?.narrationSec}
                  {ltr ? 's' : 'ש׳'}
                </div>
              </td>
              <td className="small"><Marked change={chg(i)?.fields.notes} showBefore={showBefore}>{s.notes}</Marked></td>
            </tr>
            </Fragment>
          ))}
        </tbody>
      </table>}
    </section>
  );
}

function ScriptEditor({
  projectId,
  base,
  initial,
  language,
  target,
  versions,
  initialNote = '',
  manual = false,
  initialMode,
  onCancel,
  onSaved,
}: {
  projectId: string;
  /** נפתח ישר למצב מסוים (למשל "ערוך טקסטים" מתצוגת הטקסט במושן) */
  initialMode?: EditorMode;
  versions: ScriptVersion[];
  base: ScriptVersion | null;
  initial: ScriptContent;
  /** תיאור השינוי שממולא מראש (הוספה ידנית: "נוסח שהלקוח ערך") */
  initialNote?: string;
  /** הוספה ידנית: נשמר רק כגרסה חדשה, לא דורס את גרסת הבסיס */
  manual?: boolean;
  language: string;
  target: number | null;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const [c, setC] = useState<ScriptContent>(initial);
  // מצב עריכה: כל השדות / "קריינות בלבד" / "טקסט במושן" — שורה קומפקטית לכל סצנה (נזכר בין כניסות, אלא אם נפתח ממצב מסוים)
  const [mode, setModeState] = useState<EditorMode>(() => {
    if (initialMode) return initialMode;
    try {
      const m = localStorage.getItem('apos.editor.mode');
      if (m === 'all' || m === 'narr' || m === 'order' || m === 'text') return m;
      return localStorage.getItem('apos.editor.narrOnly') === '1' ? 'narr' : 'all';
    } catch {
      return 'all';
    }
  });
  const setMode = (v: EditorMode) => {
    setModeState(v);
    try {
      localStorage.setItem('apos.editor.mode', v);
    } catch {
      /* אין אחסון — לא נורא */
    }
  };
  const narrOnly = mode === 'narr';
  const textOnly = mode === 'text';
  const wps = wordsPerSecond(language);
  // כיוון השדות לפי שפת התסריט (אנגלית: משמאל לימין)
  const ltr = !mostlyHebrew(c);
  const [note, setNote] = useState(initialNote);
  const act = useAction();
  const dense = denseScenes(c);
  const splitDense = () => {
    setC(splitDenseScenes(c, () => crypto.randomUUID(), (v) => (ltr ? `Continues: ${v}` : `המשך: ${v}`)));
    if (!note.trim()) setNote(ltr ? 'Split long scenes, same words' : 'פיצול סצנות עמוסות, בלי שינוי במילים');
  };
  const setScene = (i: number, patch: Partial<ScriptContent['scenes'][number]>) =>
    setC((x) => ({ ...x, scenes: x.scenes.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const move = (i: number, d: number) =>
    setC((x) => {
      const s = [...x.scenes];
      const j = i + d;
      if (j < 0 || j >= s.length) return x;
      [s[i], s[j]] = [s[j], s[i]];
      return { ...x, scenes: s };
    });
  const saveNew = async () => {
    const r = await act.run(() =>
      api.post(`/api/projects/${projectId}/scripts`, { content: c, parentId: base?.id ?? null, changeNote: note }),
    );
    if (r) await onSaved();
  };
  /** שמירה על אותה גרסה (בלי ליצור גרסה חדשה) */
  const saveInPlace = async () => {
    if (!base) return;
    const r = await act.run(() => api.put(`/api/scripts/${base.id}`, { content: c, changeNote: note }));
    if (r) await onSaved();
  };
  const lockedBase = base?.status === 'client_approved';
  // תצוגה מקדימה של מספר הגרסה: שינוי קטן → v6.1, שינוי כולל בקריינות וגם בוויזואל → v7
  const next = nextScriptNumbers(versions, base, base ? scriptChangeSize(base.content, c) : 'major');
  const nextLabel = versionLabel(next.major, next.minor);
  return (
    <section className="card" data-editing="true">
      <div className="row between version-head editor-head">
        <h2>{manual ? `הוספה ידנית${base ? ` (על בסיס v${base.label})` : ''}` : base ? `עריכת v${base.label}` : 'תסריט חדש (ידני)'}</h2>
        <div className="row gap-s">
          <button className="btn btn-ghost" onClick={onCancel}>
            ביטול
          </button>
          {base && !manual && (
            <button
              className="btn"
              onClick={saveInPlace}
              disabled={act.busy || c.scenes.length === 0 || lockedBase}
              title={
                lockedBase
                  ? 'הלקוח אישר את הגרסה הזו — אפשר לשמור רק כגרסה חדשה'
                  : base.status === 'internal_approved'
                    ? `מעדכן את v${base.label} עצמה. היא אושרה פנימית — אחרי השמירה תחזור לטיוטה ותצטרך לאשר שוב`
                    : `מעדכן את v${base.label} עצמה, בלי ליצור גרסה חדשה`
              }
            >
              {act.busy ? 'שומר…' : `שמור (v${base.label})`}
            </button>
          )}
          <button className="btn btn-primary" onClick={saveNew} disabled={act.busy || c.scenes.length === 0}>
            {act.busy ? 'שומר…' : `שמור כגרסה חדשה (v${nextLabel})`}
          </button>
        </div>
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      <div className="grid-2">
        <Field label="כותרת">
          <input value={c.title} onChange={(e) => setC({ ...c, title: e.target.value })} />
        </Field>
        <Field label="תיאור השינוי">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="מה שונה בגרסה הזו" />
        </Field>
      </div>
      <Field label="Logline">
        <input value={c.logline} onChange={(e) => setC({ ...c, logline: e.target.value })} />
      </Field>
      <TimingSummary content={c} language={language} target={target} />
      <div className="seg editor-mode" role="tablist" aria-label="מצב עריכה">
        <button role="tab" aria-selected={mode === 'all'} className={mode === 'all' ? 'on' : ''} onClick={() => setMode('all')}>
          כל השדות
        </button>
        <button role="tab" aria-selected={narrOnly} className={narrOnly ? 'on' : ''} onClick={() => setMode('narr')}>
          <Icon n="mic" holo /> קריינות בלבד
        </button>
        <button role="tab" aria-selected={mode === 'order'} className={mode === 'order' ? 'on' : ''} onClick={() => setMode('order')} title="הקריינות משפט אחרי משפט, ומשנים את הסדר בגרירה">
          <Icon n="grip" /> סדר משפטים
        </button>
        <button role="tab" aria-selected={textOnly} className={textOnly ? 'on' : ''} onClick={() => setMode('text')} title="כל הטקסטים שעולים על המסך במושן גרפיק, סצנה אחרי סצנה">
          <Icon n="type" /> טקסט במושן
        </button>
      </div>
      {dense.length > 0 && (
        <div className="row gap-s small">
          <span className="muted">{dense.length === 1 ? `סצנה ${dense[0] + 1} עמוסה בקריינות` : `סצנות ${dense.map((i) => i + 1).join(', ')} עמוסות בקריינות`}</span>
          <button className="btn btn-sm" onClick={splitDense} title="מחלק כל סצנה עמוסה לסצנות קצרות לפי משפטים. המילים והזמן הכולל לא משתנים, והוויזואל נשאר בחלק הראשון">
            פצל לסצנות קצרות
          </button>
        </div>
      )}
      {mode === 'order' && <NarrationOrder content={c} language={language} ltr={ltr} onChange={setC} />}
      {textOnly && (
        <div className="narr-list motion-edit" dir={ltr ? 'ltr' : 'rtl'}>
          <div className="small muted">{ltr ? 'Each line = a separate line on screen. Leave empty for no text.' : 'כל שורה = שורה נפרדת על המסך. ריק = בלי טקסט בסצנה.'}</div>
          {c.scenes.map((s, i) => {
            const st = motionTextStats(s.onScreenText);
            return (
              <div key={s.id || i} className="narr-row">
                <div className="narr-meta small">
                  <strong>{i + 1}</strong>
                  <span className="muted">{STORY_ROLE_LABELS[s.storyRole] ?? s.storyRole}</span>
                  <span className="muted">{s.estDurationSec} ש׳</span>
                  {st.lines > 0 && (
                    <span className={st.longest > 32 ? 'warn-text' : 'muted'} title="שורה ארוכה מ-32 תווים קשה לקריאה במושן">
                      {st.lines} שורות · {st.words} מילים
                    </span>
                  )}
                </div>
                <textarea
                  rows={Math.max(2, s.onScreenText.split('\n').length)}
                  value={s.onScreenText}
                  onChange={(e) => setScene(i, { onScreenText: e.target.value })}
                  placeholder={ltr ? 'No on-screen text' : 'בלי טקסט על המסך'}
                />
                {s.narration && (
                  <div className="narr-visual small muted" title={s.narration}>
                    <Icon n="mic" /> {s.narration}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {narrOnly && (
        <div className="narr-list" dir={ltr ? 'ltr' : 'rtl'}>
          {c.scenes.map((s, i) => {
            const w = countWords(s.narration);
            const need = Math.round((w / wps) * 10) / 10;
            return (
              <div key={s.id || i} className="narr-row">
                <div className="narr-meta small">
                  <strong>{i + 1}</strong>
                  <span className="muted">{STORY_ROLE_LABELS[s.storyRole] ?? s.storyRole}</span>
                  <span className={need > s.estDurationSec ? 'warn-text' : 'muted'} title={`${w} מילים ≈ ${need} שנ׳ קריינות · משך הסצנה ${s.estDurationSec} שנ׳`}>
                    {w} מילים · {need}/{s.estDurationSec} ש׳
                  </span>
                </div>
                <textarea
                  rows={Math.max(1, Math.ceil(s.narration.length / 70))}
                  value={s.narration}
                  onChange={(e) => setScene(i, { narration: e.target.value })}
                  placeholder={ltr ? 'No narration' : 'בלי קריינות'}
                />
                {s.visualAction && (
                  <div className="narr-visual small muted" title={s.visualAction}>
                    <Icon n="eye" /> {s.visualAction}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {mode === 'all' && c.scenes.map((s, i) => (
        <div key={s.id || i} className="scene-edit">
          <div className="row between">
            <strong>סצנה {i + 1}</strong>
            <div className="row gap-s">
              <select value={s.storyRole} onChange={(e) => setScene(i, { storyRole: e.target.value })}>
                {STORY_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {STORY_ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={0}
                step={0.5}
                className="num"
                value={s.estDurationSec}
                onChange={(e) => setScene(i, { estDurationSec: Number(e.target.value) || 0 })}
                title="משך בשניות"
              />
              <span className="small muted">ש׳</span>
              <button className="btn-link" onClick={() => move(i, -1)} disabled={i === 0} aria-label="למעלה">
                <Icon n="arrowUp" />
              </button>
              <button className="btn-link" onClick={() => move(i, 1)} disabled={i === c.scenes.length - 1} aria-label="למטה">
                <Icon n="arrowDown" />
              </button>
              <button className="btn-link danger-text" onClick={() => setC({ ...c, scenes: c.scenes.filter((_, j) => j !== i) })}>
                מחק
              </button>
            </div>
          </div>
          {/* אותו סדר כמו בתצוגה: קריינות, טקסט על המסך, ויזואל, הערות — ובכיוון של שפת התסריט */}
          {/* כל שדה עם כותרת בולטת וצבע משלו — שתמיד יהיה ברור מה עורכים. קריינות ומה רואים ברוחב מלא */}
          <div className="sf-stack" dir={ltr ? 'ltr' : 'rtl'}>
            <label className="sf sf-narr">
              <span className="sf-label"><Icon n="mic" holo /> {ltr ? 'Narration — what we hear' : 'קריינות — מה שומעים'}</span>
              <textarea rows={Math.max(2, Math.ceil(s.narration.length / 80))} value={s.narration} onChange={(e) => setScene(i, { narration: e.target.value })} placeholder={ltr ? 'No narration' : 'בלי קריינות'} />
            </label>
            <label className="sf sf-visual">
              <span className="sf-label"><Icon n="eye" /> {ltr ? 'Visual — what we see' : 'מה רואים — ויזואל'}</span>
              <textarea rows={Math.max(2, Math.ceil(s.visualAction.length / 90))} value={s.visualAction} onChange={(e) => setScene(i, { visualAction: e.target.value })} />
            </label>
            <div className="sf-row">
              <label className="sf sf-onscreen">
                <span className="sf-label"><Icon n="type" /> {ltr ? 'On-screen text' : 'טקסט על המסך'}</span>
                <textarea rows={2} value={s.onScreenText} onChange={(e) => setScene(i, { onScreenText: e.target.value })} />
              </label>
              <label className="sf sf-notes">
                <span className="sf-label"><Icon n="note" /> {ltr ? 'Production notes' : 'הערות הפקה'}</span>
                <input value={s.notes} onChange={(e) => setScene(i, { notes: e.target.value })} />
              </label>
            </div>
          </div>
        </div>
      ))}
      {mode === 'all' && <button
        className="btn"
        onClick={() =>
          setC({
            ...c,
            scenes: [
              ...c.scenes,
              { id: crypto.randomUUID(), storyRole: 'other', narration: '', onScreenText: '', visualAction: '', estDurationSec: 3, notes: '' },
            ],
          })
        }
      >
        <Icon n="plus" /> הוסף סצנה
      </button>}
    </section>
  );
}

/**
 * אישור מהיר בראש דף התסריט (אוהד 15.12): לחיצה אחת על הגרסה האחרונה — אישור פנימי, אישור לקוח
 * ויצירת סטורי בורד — ומעבר ללשונית הסטורי בורד. מה שכבר נעשה מדלגים עליו; סטורי בורד קיים לא נוצר שוב.
 */
function FastApproveBar({ projectId, version, clientName, onDone }: { projectId: string; version: ScriptVersion; clientName: string; onDone: () => Promise<unknown> }) {
  const act = useAction();
  const navigate = useNavigate();
  const approved = version.status === 'client_approved';
  const go = async () => {
    if (!approved && !window.confirm(`לסמן את תסריט v${version.label} כמאושר (פנימי + לקוח${clientName ? `: ${clientName}` : ''}) ולעבור לסטורי בורד?`)) return;
    const r = await act.run(() => api.post<{ storyboard: string }>(`/api/scripts/${version.id}/approve-to-storyboard`, {}));
    if (r === undefined) return;
    await onDone();
    navigate(`/projects/${projectId}/storyboard`);
  };
  return (
    <div className="fast-approve row between gap-s" dir="rtl">
      <span className="small muted">
        {approved ? `תסריט v${version.label} מאושר ע"י הלקוח` : `גרסה אחרונה: v${version.label} · ${SCRIPT_STATUS_LABELS[version.status]}`}
      </span>
      <button type="button" className="btn btn-primary" disabled={act.busy} onClick={() => void go()}>
        {approved ? <><Icon n="arrowLeft" /> לסטורי בורד</> : <><Icon n="bolt" /> התסריט מאושר <Icon n="arrowLeft" /> לסטורי בורד</>}
      </button>
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}

function ApprovalPanel({
  version,
  approvals,
  running,
  onDone,
  clientName,
}: {
  version: ScriptVersion;
  approvals: Approval[];
  running: boolean;
  onDone: () => Promise<void>;
  clientName: string;
}) {
  const act = useAction();
  const [note, setNote] = useState('');
  const [clientBy, setClientBy] = useState('');
  const [changes, setChanges] = useState('');
  const [changesFrom, setChangesFrom] = useState<'internal' | 'client'>('internal');
  const lastChangeNote = approvals.find((a) => a.subjectId === version.id && a.decision === 'changes_requested')?.note ?? '';
  const [feedback, setFeedback] = useState(lastChangeNote);
  const shownNote = useRef(lastChangeNote);
  useEffect(() => {
    // הערה חדשה מהשרת מחליפה את השדה רק אם לא התחלת לכתוב בו
    setFeedback((x) => (x === shownNote.current ? lastChangeNote : x));
    shownNote.current = lastChangeNote;
  }, [lastChangeNote]);
  const mine = approvals.filter((a) => a.subjectId === version.id);

  const post = async (url: string, body: object) => {
    const r = await act.run(() => api.post(url, body));
    if (r) {
      setNote('');
      setChanges('');
      await onDone();
    }
  };

  return (
    <section className="card approval">
      <h2>אישורים — v{version.label}</h2>
      <div className="gates">
        <Gate n={1} title="טיוטת AI / עריכה" done />
        <Gate n={2} title="אישור פנימי שלי" done={version.status === 'internal_approved' || version.status === 'client_approved'} />
        <Gate n={3} title="אישור לקוח" done={version.status === 'client_approved'} />
        <Gate n={4} title="מעבר לסטורי בורד" done={version.status === 'client_approved'} />
      </div>
      <InlineError error={act.error} onClose={act.clearError} />

      {(version.status === 'draft' || version.status === 'changes_requested') && (
        <div className="approval-row">
          <input placeholder="הערה לאישור (אופציונלי)" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn btn-primary" disabled={act.busy} onClick={() => post(`/api/scripts/${version.id}/approve-internal`, { note })}>
            <Icon n="check" /> אשר פנימית
          </button>
        </div>
      )}

      {version.status === 'internal_approved' && (
        <div className="approval-row">
          {!isCloud() && (
            <a className="btn" href={`/api/scripts/${version.id}/docx`} download>
              <Icon n="download" /> Word לשליחה ללקוח
            </a>
          )}
          <span className="small">שלח את התסריט ללקוח. לאחר שאישר:</span>
          <input placeholder={`מי אישר מטעם ${clientName || 'הלקוח'}`} value={clientBy} onChange={(e) => setClientBy(e.target.value)} />
          <input placeholder="הערה / ערוץ (מייל, וואטסאפ…)" value={note} onChange={(e) => setNote(e.target.value)} />
          <button
            className="btn btn-primary"
            disabled={act.busy || !clientBy.trim()}
            onClick={() => post(`/api/scripts/${version.id}/client-approval`, { approvedBy: clientBy, note })}
          >
            <Icon n="check" /> סמן אישור לקוח
          </button>
        </div>
      )}

      {version.status === 'client_approved' && (
        <div className="notice ok">התסריט אושר ע"י הלקוח. יצירת הסטורי בורד מופעלת אוטומטית (אם הוגדר בפרויקט).</div>
      )}

      {version.status !== 'client_approved' && (
        <details className="approval-more">
          <summary>בקשת שינויים</summary>
          <div className="approval-row">
            <select value={changesFrom} onChange={(e) => setChangesFrom(e.target.value as 'internal' | 'client')}>
              <option value="internal">משוב פנימי</option>
              <option value="client">משוב לקוח</option>
            </select>
            <input placeholder="מה צריך לשנות" value={changes} onChange={(e) => setChanges(e.target.value)} />
            <button
              className="btn"
              disabled={act.busy || !changes.trim()}
              onClick={() => post(`/api/scripts/${version.id}/request-changes`, { from: changesFrom, note: changes, by: changesFrom === 'client' ? clientBy : undefined })}
            >
              סמן "נדרשים שינויים"
            </button>
          </div>
        </details>
      )}

      <details className="approval-more" open={version.status === 'changes_requested'}>
        <summary>יצירת גרסה מתוקנת ב-AI לפי משוב</summary>
        <textarea rows={3} placeholder="המשוב שיישלח למודל" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
        <div className="row end">
          <button
            className="btn"
            disabled={act.busy || running || !feedback.trim()}
            onClick={() => post(`/api/scripts/${version.id}/revise`, { feedback })}
          >
            צור גרסה מתוקנת
          </button>
        </div>
      </details>

      {mine.length > 0 && (
        <ul className="approval-log small">
          {mine.map((a) => (
            <li key={a.id}>
              {fmtDateTime(a.createdAt)} · {a.kind === 'client' ? 'לקוח' : 'פנימי'} · {a.decision === 'approved' ? <><Icon n="check" /> אושר</> : <><Icon n="undo" /> שינויים</>} · {a.by}
              {a.note && ` — ${a.note}`}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Gate({ n, title, done }: { n: number; title: string; done: boolean }) {
  return (
    <div className={`gate ${done ? 'gate-done' : ''}`}>
      <span className="gate-n">{done ? <><Icon n="check" /></> : n}</span> {title}
    </div>
  );
}

function Compare({
  versions,
  selected,
  compareId,
  setCompareId,
}: {
  versions: ScriptVersion[];
  selected: ScriptVersion;
  compareId: string;
  setCompareId: (id: string) => void;
}) {
  const other = versions.find((v) => v.id === compareId);
  const diff = useMemo(() => (other ? diffScripts(other.content, selected.content) : []), [other, selected]);
  if (versions.length < 2) return null;
  return (
    <section className="card">
      <div className="row between">
        <h2>השוואת גרסאות</h2>
        <select value={compareId} onChange={(e) => setCompareId(e.target.value)}>
          <option value="">השווה את v{selected.label} מול…</option>
          {versions
            .filter((v) => v.id !== selected.id)
            .map((v) => (
              <option key={v.id} value={v.id}>
                v{v.label}
              </option>
            ))}
        </select>
      </div>
      {other && (
        <table className="diff-table">
          <thead>
            <tr>
              <th>#</th>
              <th>v{other.label}</th>
              <th>v{selected.label}</th>
            </tr>
          </thead>
          <tbody>
            {diff.map((d) => (
              <tr key={d.index} className={`diff-${d.status}`}>
                <td>{d.index + 1}</td>
                <td>{d.before ? <SceneCell s={d.before} fields={d.fields} /> : <span className="muted">—</span>}</td>
                <td>{d.after ? <SceneCell s={d.after} fields={d.fields} /> : <span className="muted">נמחקה</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function SceneCell({ s, fields }: { s: ScriptContent['scenes'][number]; fields: string[] }) {
  const hl = (f: string) => (fields.includes(f) ? 'diff-hl' : '');
  return (
    <div className="cmp-cell">
      {/* הקריינות היא הטקסט הראשי: גדולה ומודגשת. הוויזואל מופרד ממנה בקו, קטן וצפוף (אוהד 23.12) */}
      <div className="cmp-vo" dir="auto">
        <Icon n="mic" holo /> <span className={hl('narration')}>{s.narration}</span>
      </div>
      {s.onScreenText && (
        <div className="cmp-text">
          <span className="cmp-label">על המסך</span>
          <div dir="auto"><span className={hl('onScreenText')}>{s.onScreenText}</span></div>
        </div>
      )}
      <div className="cmp-visual">
        <span className="cmp-label"><Icon n="clapper" holo /> ויזואל · <span className={hl('estDurationSec')}>{s.estDurationSec} שנ׳</span></span>
        <div dir="auto"><span className={hl('visualAction')}>{s.visualAction}</span></div>
      </div>
    </div>
  );
}

function Comments({
  projectId,
  version,
  comments,
  onDone,
}: {
  projectId: string;
  version: ScriptVersion;
  comments: Comment[];
  onDone: () => Promise<void>;
}) {
  const [text, setText] = useState('');
  const act = useAction();
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await act.run(() =>
      api.post(`/api/projects/${projectId}/comments`, { subjectType: 'script_version', subjectId: version.id, text }),
    );
    if (r) {
      setText('');
      await onDone();
    }
  };
  return (
    <section className="card">
      <h2>הערות ל-v{version.label}</h2>
      {comments.length === 0 && <div className="muted small">אין הערות</div>}
      <ul className="comments">
        {comments.map((c) => (
          <li key={c.id}>
            <span className="small muted">
              {c.author} · {fmtDateTime(c.createdAt)}
            </span>
            <div>{c.text}</div>
          </li>
        ))}
      </ul>
      <form className="approval-row" onSubmit={add}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="הוסף הערה…" />
        <button className="btn" disabled={act.busy || !text.trim()}>
          הוסף
        </button>
      </form>
      <InlineError error={act.error} />
    </section>
  );
}

/**
 * "+ הוספה ידנית": תסריט שהלקוח ערך אחרי שקיבל את שלנו (או כל נוסח שנכתב מחוץ למערכת).
 * הדבקה או קובץ Word ← הטקסט מסודר בסצנות של הגרסה שנשלחה ← העורך, לבדיקה ← "שמור כגרסה חדשה" = טיוטה חדשה ברשימה.
 */
function ManualScriptAdd({
  projectId,
  versions,
  defaultBaseId,
  onClose,
  onParsed,
}: {
  projectId: string;
  versions: ScriptVersion[];
  defaultBaseId: string | null;
  onClose: () => void;
  onParsed: (baseId: string | null, content: ScriptContent, note: string) => void;
}) {
  const [baseId, setBaseId] = useState<string>(defaultBaseId ?? '');
  const [fromClient, setFromClient] = useState(true);
  const [text, setText] = useState('');
  const act = useAction();
  const fileRef = useRef<HTMLInputElement>(null);
  const base = versions.find((v) => v.id === baseId) ?? null;
  const note = () => (fromClient ? `נוסח שהלקוח ערך${base ? ` (על בסיס v${base.label})` : ''}` : 'הוספה ידנית');
  const done = (content: ScriptContent) => {
    if (!content.scenes.length) return false;
    onParsed(base?.id ?? null, content, note());
    return true;
  };
  const fromText = () => {
    const c = parseEditedScriptText(text, base?.content ?? null);
    if (!done(c)) void act.run(() => Promise.reject(new Error('לא נמצא טקסט של תסריט')));
  };
  const fromFile = async (f: File) => {
    const r = await act.run(() =>
      api.upload<{ content: ScriptContent }>(`/api/projects/${projectId}/scripts/parse-file${base ? `?baseId=${encodeURIComponent(base.id)}` : ''}`, f),
    );
    if (r && !done(r.content)) void act.run(() => Promise.reject(new Error('לא נמצאו סצנות בקובץ')));
  };
  return (
    <section className="card stack" dir="rtl">
      <div className="row between">
        <h2>הוספה ידנית של תסריט</h2>
        <button className="btn btn-sm btn-ghost" onClick={onClose}>
          ביטול
        </button>
      </div>
      <p className="small muted">
        הדבק את התסריט שהלקוח ערך, או העלה את קובץ ה-Word שהוא החזיר. הטקסט מסודר בסצנות של הגרסה שנשלחה (מה שהלקוח לא שינה נשאר ממנה), נפתח בעורך לבדיקה, ונשמר כטיוטה חדשה ברשימת הגרסאות.
      </p>
      <div className="grid-2">
        <Field label="מבוסס על הגרסה שנשלחה ללקוח">
          <select value={baseId} onChange={(e) => setBaseId(e.target.value)}>
            <option value="">בלי בסיס (תסריט חדש)</option>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                v{v.label} · {SCRIPT_STATUS_LABELS[v.status]} · {fmtDateTime(v.createdAt)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="מקור">
          <label className="row gap-s">
            <input type="checkbox" checked={fromClient} onChange={(e) => setFromClient(e.target.checked)} /> הלקוח ערך את הנוסח
          </label>
        </Field>
      </div>
      <textarea
        rows={10}
        placeholder={'הדבק כאן את התסריט.\nאפשר עם "סצנה 1", "סצנה 2"… (ושדות כמו "קריינות:", "טקסט על המסך:", "מה רואים:"), או פסקה לכל סצנה — פסקה בלי תווית נחשבת קריינות.'}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <InlineError error={act.error} onClose={act.clearError} />
      <div className="row gap-s wrap">
        <button className="btn btn-primary" disabled={act.busy || !text.trim()} onClick={fromText}>
          המשך לבדיקה בעורך
        </button>
        {!isCloud() && (
          <>
            <button className="btn" disabled={act.busy} onClick={() => fileRef.current?.click()} title="קובץ ה-Word שהמערכת הפיקה וחזר מהלקוח עם שינויים (או כל Word / טקסט)">
              <Icon n="clip" /> {act.busy ? 'קורא…' : 'העלה Word מהלקוח'}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".docx,.txt,.md,.markdown"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void fromFile(f);
              }}
            />
          </>
        )}
        {base && (
          <button className="btn btn-ghost" disabled={act.busy} onClick={() => onParsed(base.id, structuredClone(base.content), note())} title="פותח את הגרסה בעורך — מקלידים את השינויים של הלקוח ושומרים כגרסה חדשה">
            הקלד את השינויים בעצמי
          </button>
        )}
      </div>
    </section>
  );
}

/** "שפר עם ChatGPT / Claude":מודל אחד עובר על כל התסריט כבמאי ומחזיר גרסה משופרת. הערה אופציונלית מכוונת אותו. */
type ScriptNote = { id: string; text: string; by: 'openai' | 'claude'; status: string; createdAt: string; versionLabel: string | null };

function ImproveBar({
  projectId,
  version,
  isLatest,
  running,
  onDone,
}: {
  projectId: string;
  version: ScriptVersion;
  isLatest: boolean;
  running: boolean;
  onDone: () => Promise<void> | void;
}) {
  const act = useAction();
  const [note, setNote] = useState('');
  // קובץ שמצורף להנחיה (Word / טקסט) — הטקסט שלו נשלח יחד עם ההנחיה
  const [doc, setDoc] = useState<{ name: string; text: string; truncated: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const upload = useAction();
  useEffect(() => {
    setDoc(null);
  }, [version.id]);
  // ההנחיה האחרונה שנשלחה לשיפור (נשמרת בשרת עם המשימה) — כדי שלא תיעלם אחרי השליחה
  const jobs = useApi<Job[]>(isCloud() ? null : `/api/projects/${projectId}/jobs`, { pollMs: running ? 4000 : 0 });
  const last = (jobs.data ?? []).find((j) => j.type === 'script.revise' && j.payload.improveBy && String(j.payload.feedback ?? '').trim());
  const [showAll, setShowAll] = useState(false);
  // "הצג הכול": כל הנחיות התיקון שניתנו בפרויקט, לא רק האחרונה
  const notes = useApi<{ notes: ScriptNote[] }>(showAll && !isCloud() ? `/api/projects/${projectId}/script-notes` : null, { pollMs: running ? 4000 : 0 });
  const older = (notes.data?.notes ?? []).filter((n) => n.id !== last?.id);
  // "כתוב מחדש": תסריט חדש מהעובדות והכיוון, עם QA — לא ליטוש של הנוסח הקיים ("⚡ מהיר": בלי סבבי QA)
  const [fast] = useFastScript();
  const rewrite = async () => {
    const r = await act.run(() => api.post(`/api/scripts/${version.id}/rewrite`, { note, ...(fast ? { fast: true } : {}) }));
    if (r) {
      setNote('');
      await Promise.all([onDone(), jobs.reload()]);
    }
  };
  // תסריט שנתקע ב-QA: סבב תיקון ב-ChatGPT לפי מה שהדוח השאיר פתוח — בלחיצה אחת, בלי לנסח הנחיה
  const qa = version.content.qa;
  const qaStuck = Boolean(qa && !qa.passed && qaFixNote(qa));
  const qaRound = async () => {
    const r = await act.run(() => api.post(`/api/scripts/${version.id}/improve`, { fromQa: true }));
    if (r) await Promise.all([onDone(), jobs.reload()]);
  };
  const go = async (by: 'openai' | 'claude') => {
    const r = await act.run(() => api.post(`/api/scripts/${version.id}/improve`, { by, note, doc }));
    if (r) {
      setNote('');
      setDoc(null);
      await Promise.all([onDone(), jobs.reload()]);
    }
  };
  return (
    <section className="card stack">
      {qaStuck && (
        <div className="row between wrap gap-s notice warn small">
          <span>התסריט לא עבר QA ({qa!.total}/100). אפשר לשלוח ל-ChatGPT סבב תיקון לפי מה שהדוח מצא, בלי לכתוב הנחיה.</span>
          <button className="btn btn-sm" disabled={act.busy || running} onClick={qaRound} title={qaFixNote(qa!)}>
            <Icon n="sparkle" holo /> סבב תיקון לפי ה-QA
          </button>
        </div>
      )}
      <div className="row gap-s improve-row">
        <textarea
          className="grow"
          rows={note.length > 90 ? 4 : 2}
          placeholder="שיפור כללי של כל התסריט — אפשר לכוון (למשל: הוק חזק יותר, ניסוח טבעי יותר)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        {!isCloud() && (
          <>
            <button className="btn btn-ghost" disabled={upload.busy} onClick={() => fileRef.current?.click()} title="מצרף Word, טקסט או Markdown — הטקסט שלו נשלח עם ההנחיה">
              <Icon n="clip" /> צרף קובץ
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".docx,.txt,.md,.markdown,.csv"
              hidden
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                const r = await upload.run(() => api.upload<{ name: string; text: string; truncated: boolean }>('/api/doc-text', f));
                if (r) setDoc(r);
              }}
            />
          </>
        )}
        <button
          className="btn btn-primary"
          disabled={act.busy || running}
          onClick={rewrite}
          title={
            fast
              ? 'מהיר: ChatGPT כותב תסריט חדש מהעובדות ומהכיוון בשתי הודעות, בלי סבבי QA (מכבים ליד "גרסאות")'
              : 'ChatGPT כותב תסריט חדש מהעובדות ומהכיוון — לא מלטש את הנוסח הזה — ועובר QA. ההנחיה (אם יש) מסבירה מה לא עבד'
          }
        >
          <Icon n="pen" /> {fast ? <>כתוב מחדש <Icon n="bolt" /></> : 'כתוב מחדש'}
        </button>
        <button className="btn" disabled={act.busy || running} onClick={() => go('openai')} title="תיקון בתוך אותו שלד: ChatGPT מלטש את הגרסה הזו — נוצרת גרסה חדשה">
          <Icon n="sparkle" holo /> שפר עם ChatGPT
        </button>
        <button className="btn btn-ghost" disabled={act.busy || running} onClick={() => go('claude')} title="Claude משפר רק את &quot;מה רואים&quot; ונותן הצעות. הקריינות והטקסט על המסך לא משתנים">
          <Icon n="clapper" holo /> שפר ויזואל עם Claude
        </button>
      </div>
      {!isLatest && <div className="small muted">משפר את v{version.label} — תיווצר ממנה גרסה חדשה (הגרסאות האחרות לא משתנות)</div>}
      {doc && (
        <div className="row gap-s small attached-doc">
          <Tag tone="info"><Icon n="clip" /> {doc.name}</Tag>
          <span className="muted">
            {doc.text.length.toLocaleString('he-IL')} תווים{doc.truncated ? ' (נחתך ל-15,000)' : ''} · יישלח עם ההנחיה
          </span>
          <button className="btn-link small" onClick={() => setDoc(null)}>
            הסר
          </button>
        </div>
      )}
      <InlineError error={upload.error} onClose={upload.clearError} />
      {last && (
        <div className="last-note small">
          <div className="row between wrap gap-s">
            <span className="muted">
              ההנחיה האחרונה · {last.payload.improveBy === 'openai' ? 'ChatGPT' : 'Claude'} · {fmtDateTime(last.createdAt)}
            </span>
            <span className="row gap-s">
              <button className="btn-link small" onClick={() => setShowAll((x) => !x)}>
                {showAll ? 'הצג פחות' : 'הצג הכול'}
              </button>
              <button className="btn btn-sm" onClick={() => setNote(String(last.payload.feedback))} title="מעתיק את ההנחיה לתיבה — אפשר לערוך ולשלוח שוב">
                <Icon n="undo" /> השתמש שוב
              </button>
            </span>
          </div>
          <div className={showAll ? 'last-note-text' : 'last-note-text clamp-2'} dir="auto">{String(last.payload.feedback)}</div>
          {showAll && (
            <div className="note-history">
              <span className="muted">
                {notes.data ? (older.length ? `כל ההנחיות הקודמות (${older.length})` : 'אין הנחיות קודמות בפרויקט הזה') : notes.error ? `לא נטען: ${notes.error}` : 'טוען…'}
              </span>
              {older.map((n) => (
                <div key={n.id} className="note-item">
                  <div className="row between wrap gap-s">
                    <span className="muted">
                      {n.versionLabel ? `על v${n.versionLabel} · ` : ''}{n.by === 'claude' ? 'Claude' : 'ChatGPT'} · {fmtDateTime(n.createdAt)}
                      {n.status === 'cancelled' ? ' · בוטלה' : n.status === 'failed' ? ' · נכשלה' : ''}
                    </span>
                    <button className="btn-link small" onClick={() => setNote(n.text)} title="מעתיק את ההנחיה לתיבה — אפשר לערוך ולשלוח שוב">
                      <Icon n="undo" /> השתמש שוב
                    </button>
                  </div>
                  <div className="last-note-text" dir="auto">{n.text}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}
