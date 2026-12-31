import {
  imageModel,
  KIE_USD_PER_CREDIT,
  hfImageCredits,
  ANIMATION_MODEL_OPTIONS,
  IMAGE_MODEL_OPTIONS,
  REFERENCE_CATEGORIES,
  SHOT_APPROVAL_LABELS,
  isBlankShot,
  suggestLipsync,
  VERIFICATION_LABELS,
  type MediaEngine,
  type Reference,
  type Shot,
  type ShotFields,
  type Storyboard,
} from '@apos/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ConfirmButton, Empty, ErrorBox, Field, InlineError, Loading, ModeTag, Modal, StatusBadge, Tag } from '../components/ui';
import { api, assetUrl, isCloud, thumbUrl, useAction, useApi } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import type { TabProps } from './ProjectPage';
import { Icon } from '../components/Icon';
import { HfRouteToggle, hfRouteCost } from '../components/HfRoute';
import { LikeButton } from '../components/LikeButton';
import { boardImages } from '../components/ApproveBoard';
import { ImagesStageBar, ShotFrameControls, useProduction } from './ProductionTab';

interface StoryboardData {
  versions: Storyboard[];
  storyboard: Storyboard | null;
  shots: Shot[];
  /** שוטים שהוסתרו: לא נספרים ולא נכנסים לשום פעולה, מוצגים רק ב"מוסתרים" */
  hiddenShots?: Shot[];
  references: Reference[];
  /** התמונה של כל שוט מההפקה (shotId → טייק) */
  frames?: Record<string, { mediaId: string; assetId?: string | null; status: string; version: number; outdated?: boolean }>;
  /** כל הטייקים של כל שוט, מהישן לחדש */
  frameTakes?: Record<string, FrameTake[]>;
  /** כל ההנפשות (קליפים וליפסינק) של כל שוט, מהישנה לחדשה — מקובצות לפי מנוע בכרטיס */
  clipTakes?: Record<string, ClipTake[]>;
  /** שוטים ש-Claude מתקן עכשיו לפי ההערה */
  fixing?: string[];
  /** שוטים עם הערה שכבר נוצרה להם תמונה חדשה אחריה — ההערה טופלה ולא חוסמת את "סגור עריכה" */
  revisionHandled?: string[];
  /** שוטים שתמונה חדשה שלהם כבר בדרך: running = נוצרת עכשיו בהיגספילד, queued = ממתינה בתור */
  imageQueued?: Record<string, 'queued' | 'running'>;
  /** שוטים עם תמונה שמחכים לאישור בלי הערה, וכמה נשארים לבדיקה */
  rest?: { shots: string[]; left: number };
  /** נפתח לעריכה אחרי שאושר — "סגור עריכה" משאיר את התמונות של שוטים שלא השתנו */
  editingAfterApproval?: boolean;
  /** שוטים שתוקנו אחרי שהועלתה להם תמונה — התמונה בסטורי בורד ישנה */
  previewOutdated?: string[];
  /** הסטורי בורד מבוסס על תסריט ישן: הגרסה האחרונה, והאם אפשר כבר לבנות ממנה (אושרה) */
  scriptRefresh?: { scriptVersionId: string; label: string; status: string; ready: boolean } | null;
}

/** הורדת הסטורי בורד כ-Word: מראה שהקובץ בהכנה (תמונות של 20 שוטים לוקחות כמה שניות) ושגיאה ברורה אם נכשל */
function StoryboardDocxButton({ url }: { url: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const download = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        let msg = `שגיאה ${res.status}`;
        try {
          msg = (JSON.parse(t) as { error?: string }).error ?? msg;
        } catch {
          if (res.status === 502 || res.status === 503) msg = 'השרת עולה מחדש — נסה שוב בעוד דקה';
        }
        throw new Error(msg);
      }
      const cd = res.headers.get('content-disposition') ?? '';
      const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
      const name = star ? decodeURIComponent(star) : 'storyboard.docx';
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch (e) {
      setErr(e instanceof Error && e.message !== 'Failed to fetch' ? e.message : 'אין חיבור לשרת — נסה שוב');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        className="btn"
        onClick={download}
        disabled={busy}
        title="קובץ Word לשליחה ללקוח: לכל שוט התמונה, מה קורה בו, הקריינות בצד ועמודה ריקה להערות. נפתח גם ב-Google Docs. בלי פרומפטים והערות פנימיות"
      >
        {busy ? <span className="spinner" /> : <><Icon n="file" /></>} {busy ? 'מכין את הקובץ…' : 'ייצוא ללקוח (Word / Docs)'}
      </button>
      {err && <span className="small" style={{ color: 'var(--danger, #c0392b)' }}>{err}</span>}
    </>
  );
}

const approvalTone = (a: string) => (a === 'approved' ? 'completed' : a === 'needs_revision' ? 'needs_revision' : 'waiting_internal');

export function StoryboardTab({ detail, reload: reloadProject }: TabProps) {
  const { project, state } = detail;
  const sbStage = state.stages.find((s) => s.key === 'storyboard')!;
  // The script stage shows ✓ already at internal approval; the storyboard still needs the client's approval.
  const scriptDone = !!state.stages.find((s) => s.key === 'script')!.milestones.find((m) => m.label === 'אישור לקוח')?.done;
  const running = sbStage.status === 'in_progress';
  const [version, setVersion] = useState<string>('');
  const [fixingNow, setFixingNow] = useState(false);
  const [stageSlot, setStageSlot] = useState<HTMLElement | null>(null);
  const { data, error, loading, reload } = useApi<StoryboardData>(
    `/api/projects/${project.id}/storyboard${version ? `?version=${version}` : ''}`,
    { pollMs: running || fixingNow ? 2000 : 8000 },
  );
  useEffect(() => setFixingNow((data?.fixing?.length ?? 0) > 0), [data]);
  // שמירה ב-PHOTOEDIT (בטאב אחר) של מסמך שמקושר לשוט: מרעננים מיד, בלי לחכות לסבב הבא
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel('apos-shot-image');
    ch.onmessage = (e: MessageEvent<{ projectId?: string }>) => {
      if (e.data?.projectId === project.id) void reload();
    };
    return () => ch.close();
  }, [project.id, reload]);
  const [openShot, setOpenShot] = useState<string | null>(null);
  /** טייק שנבחר בפס הממוזער לצפייה בכרטיס (עוד לא נקבע כטייק של השוט) */
  const [peek, setPeek] = useState<Record<string, string>>({});
  // סינון: רק טייקים שסומנו בלייק (נשמר בדפדפן בין כניסות)
  const [likedOnly, setLikedOnly] = useState(() => localStorage.getItem('sb-liked-only') === '1');
  const toggleLikedOnly = () =>
    setLikedOnly((v) => {
      localStorage.setItem('sb-liked-only', v ? '0' : '1');
      return !v;
    });
  /** מציג גם את השוטים המוסתרים, במקום שלהם, כדי להחזיר אותם */
  const [showHidden, setShowHidden] = useState(false);
  /** תצוגה מלאה של תמונת השוט — נשמרת כשעוברים בין שוטים */
  const [fullView, setFullView] = useState(false);
  const act = useAction();
  // התמונות הן חלק מהסטורי בורד: כפתורי השלב למעלה, ופעולות כל תמונה מתחת לשוט שלה
  const prod = useProduction(detail, reloadProject);

  const refresh = async () => {
    await Promise.all([reload(), reloadProject(), prod.prod.reload()]);
  };
  const post = async (url: string, body?: object) => {
    const r = await act.run(() => api.post(url, body));
    if (r !== undefined) await refresh();
    return r;
  };
  /** טייק ← שוט חדש: הטייק נכנס לשוט חדש מיד אחרי השוט שלו, באותה סצנה (בלי ג'נרציה, בלי עלות) */
  const newShotFromTake = async (take: { id: string; version: number }) => {
    if (!window.confirm(`לפתוח את טייק v${take.version} כשוט חדש מיד אחרי השוט הזה? הטייק נשאר גם בשוט המקורי.`)) return;
    const r = await post(`/api/media/${take.id}/new-shot`);
    const n = (r as { shot?: { number?: number } } | undefined)?.shot?.number;
    if (n) window.alert(`נפתח שוט ${n} מהטייק. השוט נכנס באותה סצנה, בלי קריינות ובאורך 2 שניות.`);
  };
  /** מחיקת טייק (תמונה או הנפשה) — אחרי אישור; טייק מאושר השרת מסרב, וההודעה שלו מוצגת */
  const deleteTake = async (shotId: string, take: { id: string; version: number }): Promise<boolean> => {
    if (!window.confirm(`למחוק את טייק v${take.version}? אי אפשר לשחזר.`)) return false;
    let refused = '';
    const r = await act.run(async () => {
      try {
        return await api.del<{ ok: boolean }>(`/api/media/${take.id}`);
      } catch (e) {
        // הסירוב מוצג פעם אחת, בחלון ליד הטייק — לא גם בפס השגיאה של הדף
        refused = e instanceof Error ? e.message : String(e);
        return undefined;
      }
    });
    if (refused) {
      window.alert(refused);
      // המצב בשרת השתנה (למשל הטייק אושר בינתיים) — מרעננים כדי שהכפתור ייעלם
      await refresh();
      return false;
    }
    if (r === undefined) return false;
    setPeek((p) => {
      if (p[shotId] !== take.id) return p;
      const n = { ...p };
      delete n[shotId];
      return n;
    });
    await refresh();
    return true;
  };

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;
  const sb = data?.storyboard ?? null;
  const shots = data?.shots ?? [];
  const hiddenShots = data?.hiddenShots ?? [];
  // מה שמוצג ברשת: המוסתרים מופיעים רק כשמבקשים, לפי המספר שלהם
  const shown = showHidden && hiddenShots.length ? [...shots, ...hiddenShots].sort((a, b) => a.number - b.number) : shots;
  const refs = data?.references ?? [];
  const readOnly = !sb || sb.status !== 'draft';
  const approvedCount = shots.filter((s) => s.approval === 'approved').length;
  const revisionHandled = new Set(data?.revisionHandled ?? []);
  const likedCount = [...Object.values(data?.frameTakes ?? {}), ...Object.values(data?.clipTakes ?? {})].flat().filter((t) => t.liked).length;
  // תיקון שכבר יש לו תמונה חדשה לא נחשב "בתיקון" ולא חוסם
  const fixing = new Set((data?.fixing ?? []).filter((id) => !revisionHandled.has(id)));
  const needsRevision = shots.filter((s) => s.approval === 'needs_revision' && !revisionHandled.has(s.id));
  // התמונה של השוט לא מראה את התיקון: טייק שנוצר לפני התיקון, או תמונה שהועלתה לשוט לפני התיקון
  const previewOutdated = new Set(data?.previewOutdated ?? []);
  const imageQueued = data?.imageQueued ?? {};
  // תמונה ישנה שעוד לא נשלחה לתמונה חדשה (שוט שהתמונה שלו כבר בדרך מוצג בנפרד)
  const imgOutdated = (id: string) => !imageQueued[id] && (!!data?.frames?.[id]?.outdated || previewOutdated.has(id));
  const queuedShots = shots.filter((s) => !!imageQueued[s.id]);
  const queuedRunning = queuedShots.some((s) => imageQueued[s.id] === 'running');
  // "✨ תקן וייצר מחדש": שוטים עם הערה שלא טופלה + שוטים שכבר תוקנו ומחכים לתמונה חדשה
  const fixTargets = shots.filter(
    (s) => !fixing.has(s.id) && ((s.approval === 'needs_revision' && !!s.revisionNote && !revisionHandled.has(s.id)) || (s.approval !== 'needs_revision' && imgOutdated(s.id))),
  );
  const fixWithImages = fixTargets.some((s) => !!data?.frames?.[s.id] || !!s.previewAssetId);
  const editing = !!data?.editingAfterApproval && sb?.status === 'draft';
  // שוטים שעוד אין להם תמונה, או שהתמונה שלהם ישנה כי השוט תוקן — רק להם תיווצר תמונה באישור
  const outdatedCount = shots.filter((s) => imgOutdated(s.id)).length;
  const needImage = shots.filter((s) => {
    const f = data?.frames?.[s.id];
    return !f || f.status === 'failed' || f.status === 'rejected' || !!f.outdated;
  }).length;

  if (!sb) {
    return (
      <div className="stack">
        {running ? (
          <div className="notice">
            <span className="spinner" /> {sbStage.detail}
          </div>
        ) : sbStage.status === 'blocked' ? (
          <div className="error-box">
            {sbStage.detail} <Link to={`/projects/${project.id}/jobs`}>פרטים וניסיון חוזר</Link>
          </div>
        ) : null}
        <Empty title={scriptDone ? 'אין עדיין סטורי בורד' : 'הסטורי בורד ממתין לאישור לקוח על התסריט'}>
          {scriptDone ? (
            <button className="btn btn-primary" onClick={() => post(`/api/projects/${project.id}/storyboard/generate`)} disabled={act.busy || running}>
              צור סטורי בורד מהתסריט המאושר
            </button>
          ) : (
            <Link to={`/projects/${project.id}/script`}>למסך התסריט</Link>
          )}
          <div className="small muted">
            {project.settings.chatgptScope === 'script_and_visual'
              ? 'מצב: Claude מפתח את הסטורי בורד ואת הפרומפטים לכל שוט.'
              : 'מצב: תסריט בלבד — ייווצר שלד שוטים מהסצנות למילוי ידני.'}{' '}
            <Link to={`/projects/${project.id}/settings`}>שנה בהגדרות</Link>
          </div>
        </Empty>
        <InlineError error={act.error} onClose={act.clearError} />
      </div>
    );
  }

  const shotRefs = (id: string) => refs.filter((r) => r.shotId === id);
  const current = shown.find((s) => s.id === openShot) ?? null;
  // התמונה שמוצגת לשוט: פריים שנוצר, אחרת תמונה שהועלתה, אחרת רפרנס מאושר
  const shotImage = (s: Shot): string | undefined => {
    if (peek[s.id]) return `/api/media/${peek[s.id]}/file`;
    const frame = data?.frames?.[s.id];
    if (frame) return `/api/media/${frame.mediaId}/file?v=${frame.assetId ?? ''}`;
    if (s.previewAssetId) return assetUrl(s.previewAssetId);
    return shotRefs(s.id).find((x) => x.status === 'approved' && x.category !== 'fix' && x.imageUrl)?.imageUrl ?? undefined;
  };
  // הטייקים של השוט (תמונות והנפשות) — אותו פס בכרטיס ובחלון השוט
  const shotTakes = (s: Shot) => {
    const frame = data?.frames?.[s.id];
    const preview = shotImage(s);
    return (
      <>
        <TakesStrip
          takes={(data?.frameTakes?.[s.id] ?? []).filter((t) => !likedOnly || t.liked)}
          forceShow={likedOnly}
          onLiked={() => void reload()}
          shownId={frame?.mediaId}
          peekId={peek[s.id]}
          busy={act.busy}
          canPick={sb.status !== 'superseded'}
          onPeek={(id) => setPeek((p) => ({ ...p, [s.id]: id }))}
          onDelete={(t) => deleteTake(s.id, t)}
          onNewShot={(t) => newShotFromTake(t)}
          onPick={async (id) => {
            await post(`/api/media/${id}/pick`);
            setPeek((p) => {
              const n = { ...p };
              delete n[s.id];
              return n;
            });
          }}
        />
        <ClipTakes
          takes={(data?.clipTakes?.[s.id] ?? []).filter((t) => !likedOnly || t.liked)}
          onLiked={() => void reload()}
          poster={preview ? thumbUrl(preview) : undefined}
          lipsyncShot={!!s.lipsync}
          busy={act.busy}
          canPick={sb.status !== 'superseded'}
          onPick={async (id) => {
            await post(`/api/media/${id}/pick`);
          }}
          onDelete={(t) => deleteTake(s.id, t)}
          onNewShot={(t) => newShotFromTake(t)}
        />
      </>
    );
  };
  const sourceMode = sb.source === 'demo' ? 'demo' : sb.source === 'skeleton' ? 'manual' : 'auto';

  return (
    <div className="stack">
      <div className="sticky-bar">
        <div className="row gap-s wrap">
          <select value={version || String(sb.version)} onChange={(e) => setVersion(e.target.value)}>
            {data!.versions.map((v) => (
              <option key={v.id} value={v.version}>
                v{v.version} · {{ draft: 'טיוטה', approved: 'מאושר', superseded: 'הוחלף' }[v.status]}
              </option>
            ))}
          </select>
          <ModeTag mode={sourceMode} />
          <span className="small muted">
            {sb.source === 'skeleton' ? 'שלד מהתסריט' : sb.provider ? (sb.provider === "collab" ? sb.model : `${sb.provider} · ${sb.model}`) : ''} · {fmtDateTime(sb.createdAt)}
          </span>
          {sb.status === 'draft' && project.settings.generator === 'higgsfield' && <HfRouteToggle project={project} onChanged={refresh} />}
        </div>
        {/* כפתורי "תמונות השוטים" (אישור, הרצה, בדיקת איכות) נכנסים לכאן, כדי שגם הם יישארו בגלילה */}
        <div ref={setStageSlot} className="row gap-s wrap sticky-bar-stage" />
        <div className="row gap-s wrap">
          {shots.length > 0 && <StoryboardDocxButton url={`/api/projects/${project.id}/storyboard/docx?version=${sb.version}`} />}
          {shots.length > 0 && (
            <a className="btn" href={`/api/projects/${project.id}/storyboard/view?version=${sb.version}`} target="_blank" rel="noopener" title="מצגת ללקוח: כל שוט בעמוד משלו בגודל מלא, עם הקריינות — ומשם 'שמור כ-PDF'">
              <Icon n="eye" /> מצגת / PDF
            </a>
          )}
          {sb.status === 'draft' && (
            <>
              <button className="btn" onClick={() => post(`/api/projects/${project.id}/shots`, {})} disabled={act.busy}>
                <Icon n="plus" /> שוט
              </button>
              {fixTargets.length > 0 && (
                <button
                  className="btn btn-primary"
                  disabled={act.busy}
                  onClick={() => void post(`/api/projects/${project.id}/shots/fix-and-regenerate`, {})}
                  title={
                    fixWithImages
                      ? 'בלחיצה אחת: Claude מתקן כל שוט לפי ההערה שכתבת עליו, התיקון מאושר, ותמונה חדשה נוצרת מהפרומפט המתוקן. הקריינות לא משתנה.'
                      : 'Claude מתקן כל שוט לפי ההערה שכתבת עליו (תיאור, פרומפט תמונה והנפשה) והתיקון מאושר. הקריינות לא משתנה.'
                  }
                >
                  <Icon n="sparkle" /> {fixWithImages ? 'תקן וייצר מחדש' : 'תקן לפי ההערות'} ({fixTargets.length})
                </button>
              )}
              <button
                className={fixTargets.length > 0 ? 'btn' : 'btn btn-primary'}
                onClick={() => post(`/api/projects/${project.id}/storyboard/approve`, {})}
                disabled={act.busy || shots.length === 0 || needsRevision.length > 0 || fixing.size > 0}
                title={
                  needsRevision.length > 0 || fixing.size > 0
                    ? 'יש שוטים עם הערות שעוד לא תוקנו — לחץ "תקן" קודם'
                    : editing
                      ? 'סוגר את העריכה. התמונות שכבר נוצרו נשארות; רק שוט ששינית בו את התמונה יצטרך תמונה חדשה'
                      : 'מאשר את כל השוטים ואת הסטורי בורד. אין צורך לאשר כל שוט לחוד'
                }
              >
                {editing ? <><Icon n="lock" /> סגור עריכה</> : <><Icon n="check" /> אשר סטורי בורד</>}
                {project.settings.autoAdvance && needImage > 0
                  ? project.settings.generator === 'higgsfield'
                    ? <> <Icon n="arrowLeft" /> {needImage} תמונות בהיגספילד · {hfRouteCost(project.settings.hfRoute, needImage * hfImageCredits(project.settings.imageModel))}</>
                    : <> <Icon n="arrowLeft" /> יתחיל {needImage} תמונות (~${(needImage * imageModel(project.settings.imageModel).credits * KIE_USD_PER_CREDIT).toFixed(2)})</>
                  : ''}
              </button>
            </>
          )}
          {sb.status === 'approved' && (
            <button
              className="btn"
              onClick={() => post(`/api/projects/${project.id}/storyboard/reopen`)}
              disabled={act.busy}
              title="לתיקונים (למשל בפגישה עם לקוח). התמונות שכבר נוצרו נשארות, ובסגירה רק שוט ששינית יצטרך תמונה חדשה"
            >
              <Icon n="pen" /> פתח לעריכה
            </button>
          )}
          {sb.status !== 'superseded' && (data?.rest?.shots.length ?? 0) > 0 && (
            <button
              className="btn"
              disabled={act.busy}
              onClick={() => {
                const { shots: waiting, left } = data!.rest!;
                const stay = left ? ` עוד ${left} עם תיקון, תמונה ישנה או פסילה ב-QA יישארו לבדיקה שלך.` : '';
                if (window.confirm(`לאשר ${waiting.length} שוטים שלא ביקשת לתקן?${stay}`)) void post(`/api/projects/${project.id}/storyboard/approve-rest`);
              }}
              title="מאשר את השוטים שיש להם תמונה ואין עליהם הערה. מה שתוקן, נפסל ב-QA או מחכה לתמונה חדשה נשאר לבדיקה. לא יוצר כלום ולא עולה כסף"
            >
              <Icon n="check" /> אשר את כל השאר ({data!.rest!.shots.length})
            </button>
          )}
          {(likedOnly || likedCount > 0) && (
            <button
              className={`btn liked-filter${likedOnly ? ' on' : ''}`}
              aria-pressed={likedOnly}
              onClick={toggleLikedOnly}
              title={likedOnly ? 'מציג רק טייקים עם לייק. לחץ כדי להציג את כולם' : 'להציג רק את הטייקים שסימנת בלייק'}
            >
              {likedOnly ? <><Icon n="heartFill" /></> : <><Icon n="heart" /></>} רק לייקים ({likedCount})
            </button>
          )}
          {hiddenShots.length > 0 && (
            <button
              className="btn"
              aria-pressed={showHidden}
              onClick={() => setShowHidden((v) => !v)}
              title={showHidden ? 'להציג רק את השוטים שבסרט' : 'להציג גם את השוטים שהסתרת, כדי להחזיר אותם'}
            >
              <Icon n={showHidden ? 'eyeOff' : 'eye'} /> {showHidden ? 'סגור מוסתרים' : 'מוסתרים'} ({hiddenShots.length})
            </button>
          )}
          {sb.status !== 'superseded' && scriptDone && (
            <button
              className="btn btn-ghost"
              onClick={() => post(`/api/projects/${project.id}/storyboard/generate`)}
              disabled={act.busy || running}
              title="יוצר גרסה חדשה; הגרסה הנוכחית נשמרת בהיסטוריה"
            >
              <Icon n="refresh" /> צור גרסה חדשה
            </button>
          )}
        </div>
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      {running && (
        <div className="notice">
          <span className="spinner" /> {sbStage.detail}
        </div>
      )}
      {sb.status === 'superseded' && <div className="notice">זו גרסה קודמת. אפשר לערוך בה את הקריינות ואת פרטי השוטים, והגרסה האחרונה לא משתנה.</div>}
      {editing && (
        <div className="notice warn">
          <Icon n="pen" /> מצב עריכה. התמונות שכבר נוצרו נשמרות. כשתסיים לחץ "סגור עריכה": שוט שלא שינית נשאר עם התמונה שלו, ורק שוט ששינית בו את התמונה יצטרך
          תמונה חדשה.
          {outdatedCount > 0 && (
            <>
              {' '}
              <strong>
                {outdatedCount === 1 ? 'שוט אחד תוקן ומחכה' : `${outdatedCount} שוטים תוקנו ומחכים`} לתמונה חדשה (
                {shots.filter((s) => imgOutdated(s.id)).map((s) => `#${s.number}`).join(', ')}). לחץ "תקן וייצר מחדש" — התמונה
                החדשה תיווצר מהפרומפט המתוקן, בלי לאשר כל שוט לחוד.
              </strong>
            </>
          )}
        </div>
      )}
      {!editing && sb.status === 'draft' && outdatedCount > 0 && (
        <div className="notice warn">
          <strong>
            {outdatedCount === 1 ? 'שוט אחד תוקן' : `${outdatedCount} שוטים תוקנו`} לפי ההערות (
            {shots.filter((s) => imgOutdated(s.id)).map((s) => `#${s.number}`).join(', ')}), אבל התמונה שמוצגת עדיין הישנה.
          </strong>{' '}
          התיקון כבר נמצא בתיאור ובפרומפט של השוט. לחץ "תקן וייצר מחדש" כדי ש-Claude ייצר תמונה חדשה לפי התיקון בהיגספילד (אנלימיטד) ויחליף אותה כאן.
        </div>
      )}
      {sb.status !== 'superseded' && queuedShots.length > 0 && (
        <div className="notice">
          <span className="spinner" />{' '}
          <strong>
            התיקונים התקבלו <Icon n="check" /> תמונה חדשה לשוטים {queuedShots.map((s) => `#${s.number}`).join(', ')}{' '}
            {queuedRunning ? 'נוצרת עכשיו בהיגספילד' : 'ממתינה בתור להיגספילד'}.
          </strong>{' '}
          היא תחליף את התמונה הישנה כאן ברגע שתעלה, אין צורך ללחוץ שוב. אפשר להמשיך לכתוב הערות על שוטים אחרים — הן נכנסות לאותו תור.
        </div>
      )}
      {sb.status !== 'superseded' && <ImagesStageBar
          slot={stageSlot}
          p={prod}
          detail={detail}
          board={boardImages(
            shots,
            (s) => (data?.frames?.[s.id] ? data.frames[s.id].status !== 'rejected' : !!s.previewAssetId),
            (s) => imgOutdated(s.id) || !!imageQueued[s.id] || fixing.has(s.id) || needsRevision.includes(s),
          )}
        />}
      {data?.scriptRefresh && sb.status !== 'superseded' ? (
        <div className="notice warn row gap-s wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <span>
            הסטורי בורד הזה (v{sb.version}) נבנה מגרסת תסריט קודמת. הגרסה האחרונה היא <strong>v{data.scriptRefresh.label}</strong>
            {data.scriptRefresh.ready
              ? '. אפשר לבנות ממנה סטורי בורד חדש: הגרסה הנוכחית ותמונותיה נשמרות בהיסטוריה, והתמונות החדשות נוצרות כשמאשרים את הסטורי בורד החדש.'
              : ' ועוד לא אושרה. אשר אותה במסך התסריט, ואז יופיע כאן הכפתור.'}
          </span>
          {data.scriptRefresh.ready ? (
            <ConfirmButton
              className="btn btn-primary"
              confirmLabel={`בטוח? לחץ שוב ליצירה מ-v${data.scriptRefresh.label}`}
              disabled={act.busy || running}
              onConfirm={async () => {
                await post(`/api/projects/${project.id}/storyboard/generate`, { fromLatestScript: true });
              }}
            >
              <Icon n="refresh" /> צור סטורי בורד מחדש לתסריט v{data.scriptRefresh.label}
            </ConfirmButton>
          ) : (
            <Link className="btn" to={`/projects/${project.id}/script`}>
              למסך התסריט
            </Link>
          )}
        </div>
      ) : (
        sbStage.detail.includes('גרסת תסריט קודמת') && <div className="notice warn">{sbStage.detail}</div>
      )}

      {shots.length === 0 ? (
        <Empty title="אין שוטים בגרסה הזו" />
      ) : (
        <div className={`shot-grid ar-${project.brief.aspectRatio.replace(':', 'x') || '16x9'}`}>
          {shown.map((s, i) => {
            const r = shotRefs(s.id);
            const frame = data?.frames?.[s.id];
            const preview = shotImage(s);
            return (
              <div key={s.id} className={`shot-card ap-${s.approval}${s.hidden ? ' is-hidden' : ''}`}>
                {(sb.status === 'draft' || sb.status === 'approved') && (
                  <>
                    {i === 0 && (
                      <button type="button" className="shot-insert is-before" disabled={act.busy} title={`הוסף שוט לפני שוט ${s.number}`} aria-label={`הוסף שוט לפני שוט ${s.number}`} onClick={() => void post(`/api/projects/${project.id}/shots`, { at: s.number })}>
                        +
                      </button>
                    )}
                    <button type="button" className="shot-insert" disabled={act.busy} title={`הוסף שוט אחרי שוט ${s.number}`} aria-label={`הוסף שוט אחרי שוט ${s.number}`} onClick={() => void post(`/api/projects/${project.id}/shots`, { at: s.number + 1 })}>
                      +
                    </button>
                  </>
                )}
                <button type="button" className="shot-open" onClick={() => setOpenShot(s.id)} title="פתח את השוט לעריכה">
                <div className={`shot-thumb ar-${project.brief.aspectRatio.replace(':', 'x') || '16x9'}`}>
                  {preview ? <img src={thumbUrl(preview)} alt={`שוט ${s.number}`} loading="lazy" referrerPolicy="no-referrer" /> : <span>שוט {s.number}</span>}
                  {imageQueued[s.id] && (
                    <span className="shot-thumb-flag" title="התיקון התקבל. התמונה החדשה תחליף את הישנה ברגע שתעלה">
                      {imageQueued[s.id] === 'running' ? <><Icon n="hourglass" /> תמונה חדשה נוצרת עכשיו</> : <><Icon n="hourglass" /> תמונה חדשה בתור</>}
                    </span>
                  )}
                  {imgOutdated(s.id) && (
                    <span className="shot-thumb-flag" title="השוט תוקן אחרי שהתמונה נוצרה. תמונה חדשה לפי התיקון תיווצר בלחיצה על &quot;תקן וייצר מחדש&quot;">
                      <Icon n="refresh" /> תמונה ישנה · <Icon n="sparkle" /> תקן וייצר מחדש
                    </span>
                  )}
                </div>
                <div className="shot-meta">
                  {/* כותרת השוט: מספר וסצנה, ומיד לידם סטטוס האישור של השוט — לא בשורה נפרדת מתחת לקריינות */}
                  <div className="row between gap-s">
                    <span className="row gap-s shot-head">
                      <strong>
                        #{s.number} · סצנה {s.sceneIndex + 1}
                      </strong>
                      {s.hidden ? <Tag>מוסתר</Tag> : <StatusBadge status={approvalTone(s.approval)} label={SHOT_APPROVAL_LABELS[s.approval]} />}
                    </span>
                    <span className="small muted">
                      {r.length > 0 && (
                        <span title="רפרנסים מאושרים / סה״כ">
                          <Icon n="image" /> {r.filter((x) => x.status === 'approved').length}/{r.length} ·{' '}
                        </span>
                      )}
                      {s.durationSec}ש׳
                    </span>
                  </div>
                  <div className="small">{[s.shotType, s.cameraAngle].filter(Boolean).join(' · ') || <span className="muted">ללא סוג שוט</span>}</div>
                  {s.action && <div className="small muted clamp-2">{s.action}</div>}
                  {!s.imagePrompt && <div className="small warn-text">חסר פרומפט תמונה</div>}
                </div>
                </button>
                <ShotNarration shot={s} canEdit={!s.hidden} onChanged={refresh} />
                {!s.hidden && shotTakes(s)}
                {!s.hidden && sb.status !== 'superseded' && <ShotFrameControls p={prod} shotId={s.id} shotApproved={s.approval === 'approved'} />}
                {!s.hidden && <ShotFixBox shot={s} blank={isBlankShot(s, !!frame)} fixing={fixing.has(s.id)} readOnly={readOnly} onChanged={refresh} />}
                {sb.status !== 'superseded' && (
                  <div className="row end gap-s shot-del">
                    <button
                      type="button"
                      className="btn btn-sm shot-hide"
                      disabled={act.busy}
                      onClick={() => void post(`/api/shots/${s.id}/hidden`, { hidden: !s.hidden })}
                      title={
                        s.hidden
                          ? 'מחזיר את השוט לסרט, למקום שלו'
                          : `השוט יוצא מהסטורי בורד, מההפקה וממה שהלקוח רואה, ונשמר עם הטייקים שלו.${s.narration?.trim() ? ' הקריינות שלו מוסתרת איתו.' : ''} מחזירים ב"מוסתרים" למעלה`
                      }
                    >
                      <Icon n={s.hidden ? 'eye' : 'eyeOff'} /> {s.hidden ? 'הצג' : 'הסתר'}
                    </button>
                    <ConfirmButton
                      disabled={act.busy}
                      confirmLabel={
                        (sb.status === 'approved' ? 'הסטורי בורד ייפתח לעריכה. ' : '') +
                        (s.narration?.trim() ? 'למחוק? הקריינות תעבור לשוט הסמוך' : 'בטוח? לחץ שוב')
                      }
                      onConfirm={async () => {
                        await act.run(() => api.del(`/api/shots/${s.id}`));
                        if (openShot === s.id) setOpenShot(null);
                        await refresh();
                      }}
                    >
                      מחק
                    </ConfirmButton>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {current && (
        <ShotEditor
          key={current.id}
          projectId={project.id}
          shot={current}
          total={shots.length + hiddenShots.length}
          refs={shotRefs(current.id)}
          readOnly={readOnly || current.hidden}
          refsLocked={sb.status === 'superseded'}
          aspectRatio={project.brief.aspectRatio}
          onClose={() => {
            setOpenShot(null);
            setFullView(false);
          }}
          onChanged={refresh}
          imageUrl={shotImage(current)}
          takes={shotTakes(current)}
          fixing={fixing.has(current.id)}
          fullView={fullView}
          onFullView={setFullView}
          onNavigate={(dir) => {
            const i = shown.findIndex((s) => s.id === current.id);
            const next = shown[i + dir];
            if (next) setOpenShot(next.id);
          }}
          hasPrev={shown.findIndex((s) => s.id === current.id) > 0}
          hasNext={shown.findIndex((s) => s.id === current.id) < shown.length - 1}
        />
      )}
    </div>
  );
}

/** הקריינות של השוט על הכרטיס: לחיצה פותחת עריכה במקום. עובד גם בסטורי בורד מאושר, בלי לפתוח אותו ובלי לגעת בתמונה */
function ShotNarration({ shot, canEdit, onChanged }: { shot: Shot; canEdit: boolean; onChanged: () => Promise<void> }) {
  const text = shot.narration?.trim() ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ voice: 'board' | 'script' | 'old'; recorded: boolean } | null>(null);
  const act = useAction();
  const save = async () => {
    if (draft === null || act.busy) return;
    if (draft.trim() === text) {
      setDraft(null);
      return;
    }
    const r = await act.run(() => api.post<{ voice: 'board' | 'script' | 'old'; recorded: boolean }>(`/api/shots/${shot.id}/narration`, { narration: draft }));
    if (!r) return; // נכשל: הנוסח שנכתב נשאר בתיבה
    await onChanged();
    setSaved(r);
    setDraft(null);
  };
  if (draft !== null && canEdit) {
    return (
      <div className="shot-vo-edit">
        <textarea
          autoFocus
          dir={!draft || /[א-ת]/.test(draft) ? 'rtl' : 'ltr'}
          rows={3}
          maxLength={2000}
          value={draft}
          disabled={act.busy}
          aria-label={`קריינות לשוט ${shot.number}`}
          placeholder="מה הקריין אומר בשוט הזה"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void save();
            } else if (e.key === 'Escape') setDraft(null);
          }}
        />
        <div className="row gap-s">
          <button type="button" className="btn btn-sm btn-primary" disabled={act.busy} onClick={() => void save()}>
            שמור קריינות
          </button>
          <button type="button" className="btn btn-sm" disabled={act.busy} onClick={() => setDraft(null)}>
            ביטול
          </button>
        </div>
        <InlineError error={act.error} onClose={act.clearError} />
      </div>
    );
  }
  if (!canEdit && !text) return null;
  const start = () => {
    setSaved(null);
    setDraft(text);
  };
  return (
    <div className="shot-vo-wrap">
      {text && (
        <div className="shot-vo small" title={`קריינות לשוט הזה:\n${text}`}>
          <span aria-hidden><Icon n="mic" /></span> {text}
        </div>
      )}
      {canEdit && (
        <button type="button" className="btn btn-sm shot-vo-btn" onClick={start}>
          <Icon n={text ? 'pen' : 'mic'} /> {text ? 'ערוך קריינות' : 'הוסף קריינות'}
        </button>
      )}
      {saved && (
        <div className={`small ${saved.voice === 'old' || (saved.voice === 'board' && !saved.recorded) ? 'ok-text' : 'warn-text'}`}>
          {saved.voice === 'old'
            ? 'נשמר בגרסה הזו. ההקלטה ממשיכה לפי הגרסה האחרונה.'
            : saved.voice === 'script'
            ? 'נשמר בסטורי בורד. ההקלטה נלקחת מהתסריט, כי הקריינות בשוטים לא זהה לו. צריך לעדכן גם שם.'
            : saved.recorded
              ? 'נשמר. ההקלטה הקיימת בנוסח הקודם, צריך טייק קריינות חדש.'
              : 'נשמר. ההקלטה תהיה לפי הנוסח הזה.'}
        </div>
      )}
    </div>
  );
}

type FrameTake = { id: string; version: number; status: string; note: string; createdAt: string; engine?: MediaEngine; liked?: boolean };

/** טייק מאושר (או כזה שעוד נוצר) לא נמחק — בטל אישור קודם */
const canDeleteTake = (t: { status: string }) => t.status !== 'approved' && t.status !== 'generating';

/** כפתור מחיקה קטן בפינת טייק — מופיע במעבר עכבר (ותמיד במסך מגע); לא מפעיל את הלחיצה של הטייק עצמו */
function TakeDeleteButton({ disabled, onDelete }: { disabled: boolean; onDelete: () => void }) {
  return (
    <button
      type="button"
      className="take-del"
      aria-label="מחק טייק"
      title="מחק טייק"
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        onDelete();
      }}
    >
      <Icon n="trash" />
    </button>
  );
}

const TAKE_STATUS: Record<string, string> = { approved: 'מאושר', ready: 'ממתין', rejected: 'הוחלף', failed: 'נכשל', generating: 'בעבודה' };

/** כל הטייקים של השוט כתמונות ממוזערות, כמו בדף מוצר: לחיצה מציגה את הטייק בכרטיס, ו"קבע" הופך אותו לטייק של השוט */
function TakesStrip({
  takes,
  shownId,
  peekId,
  busy,
  canPick,
  forceShow,
  onLiked,
  onPeek,
  onPick,
  onDelete,
  onNewShot,
}: {
  takes: FrameTake[];
  /** בסינון "רק לייקים" — גם טייק יחיד מוצג */
  forceShow?: boolean;
  onLiked?: () => void;
  shownId?: string;
  peekId?: string;
  busy: boolean;
  canPick: boolean;
  onPeek: (id: string) => void;
  onPick: (id: string) => Promise<void>;
  onDelete: (take: FrameTake) => Promise<boolean>;
  /** טייק ← שוט חדש באותה סצנה */
  onNewShot?: (take: FrameTake) => Promise<void>;
}) {
  // טייק יחיד מוצג בפס רק כשאפשר למחוק אותו (אחרת אין כאן מה לבחור)
  if (takes.length === 0 || (takes.length === 1 && !forceShow && !(canPick && canDeleteTake(takes[0])))) return null;
  const active = peekId ?? shownId;
  const sel = takes.find((x) => x.id === active);
  return (
    <div className="takes-strip">
      <div className="takes-row" role="listbox" aria-label="טייקים של השוט">
        {[...takes].reverse().map((x) => (
          <div key={x.id} className="take-cell" role="none">
            <button
              type="button"
              role="option"
              aria-selected={x.id === active}
              className={`take-thumb st-${x.status}${x.id === active ? ' on' : ''}${x.id === shownId ? ' shown' : ''}`}
              title={`v${x.version} · ${x.engine ? `${x.engine.label} · ` : ''}${TAKE_STATUS[x.status] ?? x.status}${x.note ? ` · ${x.note}` : ''}`}
              onClick={() => onPeek(x.id)}
            >
              <img src={thumbUrl(`/api/media/${x.id}/file`)} alt={`v${x.version}`} loading="lazy" />
              {x.engine && <b className={`take-engine${x.engine.known ? '' : ' unknown'}`}>{x.engine.short}</b>}
              <span>v{x.version}</span>
            </button>
            {canPick && canDeleteTake(x) && <TakeDeleteButton disabled={busy} onDelete={() => void onDelete(x)} />}
            <LikeButton id={x.id} liked={!!x.liked} variant="corner" onChanged={onLiked} />
          </div>
        ))}
      </div>
      {/* הטייק שמוצג כבר מתואר בפאנל התמונה שמתחת — השורה מופיעה רק כשמציצים בטייק אחר */}
      {sel && (sel.id !== shownId || peekId === sel.id) && (
        <div className="takes-info small">
          <span>
            v{sel.version}
            {sel.engine ? ` · ${sel.engine.label}` : ''} · {TAKE_STATUS[sel.status] ?? sel.status}
            {sel.note ? ` · ${sel.note}` : ''}
          </span>
          <span className="takes-actions">
            {canPick && sel.id !== shownId && (
              <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void onPick(sel.id)}>
                <Icon n="check" /> קבע כטייק של השוט
              </button>
            )}
            {canPick && onNewShot && sel.status !== 'generating' && sel.status !== 'failed' && (
              <button type="button" className="btn btn-sm" disabled={busy} title="פותח את הטייק כשוט חדש מיד אחרי השוט הזה, באותה סצנה" onClick={() => void onNewShot(sel)}>
                <Icon n="plus" /> שוט חדש מהטייק
              </button>
            )}
          </span>
        </div>
      )}
    </div>
  );
}

type ClipTake = FrameTake & { kind?: string; mime?: string | null; durationSec?: number | null };

const CLIP_STATUS: Record<string, string> = { approved: 'נבחר', ready: 'ממתין', rejected: 'נפסל', failed: 'נכשל', generating: 'בעבודה' };

/**
 * כל ההנפשות של השוט, מקובצות לפי המנוע/הכלי שבו נוצרו (Kling · 4, Happy Wan · 2, Seedance · 6).
 * שורה אחת שנגללת לרוחב; לחיצה על טייק פותחת אותו גדול בכרטיס, ומשם אפשר להפוך אותו לטייק של השוט.
 * כל תמונה ממוזערת מציגה את הפריים הראשון של הטייק שלה, אבל טוענת אותו רק כשהיא נכנסת למסך (IntersectionObserver),
 * כך שפרויקט עם עשרות טייקים לא טוען את כולם בפתיחת הסטורי בורד. עד אז — תמונת השוט כפוסטר.
 */
function LazyClipThumb({ id, poster }: { id: string; poster?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        setNear(true);
        io.disconnect();
      }
    }, { rootMargin: '150px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return <video ref={ref} src={near ? `/api/media/${id}/file#t=0.1` : undefined} poster={poster} muted preload={near ? 'metadata' : 'none'} playsInline />;
}

function ClipTakes({
  takes,
  poster,
  lipsyncShot,
  busy,
  canPick,
  onPick,
  onDelete,
  onLiked,
  onNewShot,
}: {
  takes: ClipTake[];
  poster?: string;
  lipsyncShot: boolean;
  busy: boolean;
  canPick: boolean;
  onPick: (id: string) => Promise<void>;
  onDelete: (take: ClipTake) => Promise<boolean>;
  onLiked?: () => void;
  /** הנפשה ← שוט חדש באותה סצנה */
  onNewShot?: (take: ClipTake) => Promise<void>;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  if (takes.length === 0) return null;
  // שוט ליפסינק עם ליפסינק מאושר: העריכה לוקחת אותו ולא את קליפ ההנפשה — הקליפ המאושר הוא רק הבסיס שלו
  const lip = lipsyncShot ? [...takes].reverse().find((t) => t.kind === 'lipsync' && t.status === 'approved') : undefined;
  const statusLabel = (t: ClipTake) => (lip && t.kind !== 'lipsync' && t.status === 'approved' ? 'בסיס' : (CLIP_STATUS[t.status] ?? t.status));
  // קבוצות לפי שם המנוע הקצר, בסדר הגרסה הראשונה של כל קבוצה (הטייקים כבר ממוינים לפי גרסה)
  const groups = new Map<string, ClipTake[]>();
  for (const t of takes) {
    const key = t.engine?.short || '?';
    const list = groups.get(key);
    if (list) list.push(t);
    else groups.set(key, [t]);
  }
  const sel = takes.find((t) => t.id === openId) ?? null;
  const select = (id: string) => {
    setNoteOpen(false);
    setOpenId((cur) => (cur === id ? null : id));
  };
  return (
    <div className="clip-takes" dir="rtl">
      <div className="clip-takes-row" role="listbox" aria-label="הנפשות של השוט">
        <strong className="clip-takes-title small">הנפשות ({takes.length})</strong>
        {[...groups.entries()].map(([engine, list]) => (
          <div key={engine} className="clip-group">
            <span className="clip-group-chip" dir="ltr" title={list[0].engine?.label ?? engine}>
              {engine} · {list.length}
            </span>
            {list.map((t) => (
              <div key={t.id} className="take-cell" role="none">
                <button
                  type="button"
                  role="option"
                  aria-selected={t.id === openId}
                  className={`clip-tile st-${t.status}${t.id === openId ? ' on' : ''}`}
                  title={`${t.kind === 'lipsync' ? 'ליפסינק ' : ''}v${t.version} · ${t.engine?.label ?? engine} · ${statusLabel(t)}${t.note ? ` · ${t.note}` : ''}`}
                  onClick={() => select(t.id)}
                >
                  <LazyClipThumb id={t.id} poster={poster} />
                  <b className={`clip-tile-status st-${t.status}${statusLabel(t) === 'בסיס' ? ' base' : ''}`}>{statusLabel(t)}</b>
                  <span>
                    {t.kind === 'lipsync' ? 'LS ' : ''}v{t.version}
                  </span>
                </button>
                <LikeButton id={t.id} liked={!!t.liked} variant="corner" onChanged={onLiked} />
                {canPick && canDeleteTake(t) && (
                  <TakeDeleteButton
                    disabled={busy}
                    onDelete={() =>
                      void onDelete(t).then((deleted) => {
                        if (deleted) setOpenId((cur) => (cur === t.id ? null : cur));
                      })
                    }
                  />
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
      {sel && (
        <div className="clip-player">
          <video key={sel.id} src={`/api/media/${sel.id}/file`} controls autoPlay muted loop playsInline />
          <div className="clip-player-info small">
            <div className="row between gap-s">
              <span>
                <strong>
                  {sel.kind === 'lipsync' ? 'ליפסינק ' : ''}v{sel.version}
                </strong>{' '}
                · {statusLabel(sel)}
                {sel.durationSec ? ` · ${Math.round(sel.durationSec * 10) / 10}ש׳` : ''}
              </span>
              <button type="button" className="btn btn-sm" onClick={() => setOpenId(null)} aria-label="סגור">
                <Icon n="x" />
              </button>
            </div>
            {/* שם המנוע המלא (Happy Wan Prime · 1080p · Higgsfield) — בשורה משלו ובבידוד LTR, כדי שלא יתפרק בתוך העברית */}
            <div className="clip-engine-label" dir="ltr" title={sel.engine?.label ?? '?'}>
              {sel.engine?.label ?? '?'}
            </div>
            {sel.note && (
              <div className={`clip-note${noteOpen ? '' : ' clamp-2'}`} onClick={() => setNoteOpen((o) => !o)} title={noteOpen ? 'הצג פחות' : 'הצג הכול'}>
                {sel.note}
              </div>
            )}
            {/* בשוט ליפסינק הסרט משתמש בליפסינק: בחירת קליפ מחליפה רק את קליפ הבסיס, ולא את מה שנכנס לסרט */}
            {lip && sel.kind !== 'lipsync' && (
              <div className="small muted">
                בשוט הזה הסרט משתמש בליפסינק v{lip.version}. בחירת קליפ כאן לא משנה אותו עד שמריצים ליפסינק מחדש.
              </div>
            )}
            {canPick && sel.status !== 'approved' && (
              <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void onPick(sel.id)}>
                {lip && sel.kind !== 'lipsync' ? <><Icon n="check" /> לבחור כקליפ הבסיס לליפסינק</> : <><Icon n="check" /> להפוך לטייק של השוט</>}
              </button>
            )}
            {canPick && onNewShot && sel.status !== 'generating' && sel.status !== 'failed' && (
              <button type="button" className="btn btn-sm" disabled={busy} title="פותח את ההנפשה כשוט חדש מיד אחרי השוט הזה, באותה סצנה" onClick={() => void onNewShot(sel)}>
                <Icon n="plus" /> שוט חדש מההנפשה
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** תיקון ישירות על כרטיס השוט: כותבים ושולחים — Claude מתקן ברקע והתמונה החדשה מחליפה את הישנה לבד */
function ShotFixBox({
  shot,
  blank = false,
  fixing,
  readOnly,
  onChanged,
  panel,
}: {
  shot: Shot;
  /** שוט ריק שנוסף ב-+: כותבים איזה שוט ליצור, לא מה לתקן */
  blank?: boolean;
  fixing: boolean;
  readOnly: boolean;
  onChanged: () => Promise<void>;
  /** תיבה גדולה ליד התמונה (חלון השוט / תצוגה מלאה): כותבים את התיקון ורואים את התמונה באותו זמן */
  panel?: boolean;
}) {
  const [note, setNote] = useState('');
  const [sent, setSent] = useState(false);
  // תמונות שאוהד מצרף לתיקון (📎 או הדבקה): עולות כרפרנס מאושר של השוט ונשלחות למודל התמונה יחד עם התיקון
  const [files, setFiles] = useState<Array<{ file: File; url: string }>>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const act = useAction();
  const addFiles = (list: FileList | File[] | null) => {
    const imgs = Array.from(list ?? []).filter((f) => /^image\/(png|jpe?g|webp)$/i.test(f.type));
    if (!imgs.length) return;
    setSent(false);
    setFiles((cur) => [...cur, ...imgs.map((file) => ({ file, url: URL.createObjectURL(file) }))].slice(0, 4));
  };
  const dropFile = (i: number) =>
    setFiles((cur) => {
      URL.revokeObjectURL(cur[i].url);
      return cur.filter((_, j) => j !== i);
    });
  const send = async () => {
    const text = note.trim() || (files.length ? 'לפי התמונה שצירפתי' : blank && !fixing ? shot.revisionNote.trim() : '');
    if (!text) return;
    const r = await act.run(async () => {
      for (const f of files) await api.upload(`/api/shots/${shot.id}/fix-image?note=${encodeURIComponent(text.slice(0, 300))}`, f.file);
      return api.post(`/api/shots/${shot.id}/request-revision`, { note: text });
    });
    if (r !== undefined) {
      files.forEach((f) => URL.revokeObjectURL(f.url));
      setFiles([]);
      setNote('');
      setSent(true);
      await onChanged();
    }
  };
  const hasNote = !!shot.revisionNote?.trim();
  if (panel && readOnly && !hasNote) return null;
  return (
    <div className={`shot-fix${panel ? ' panel' : ''}${blank ? ' create' : ''}`} onMouseDown={panel ? (e) => e.stopPropagation() : undefined}>
      {panel && !readOnly && <strong className="shot-fix-title">{blank ? <><Icon n="sparkle" /> איזה שוט חדש ליצור?</> : <><Icon n="pen" /> מה לתקן בשוט {shot.number}?</>}</strong>}
      {hasNote && (
        <div className={`small ${shot.approval === 'needs_revision' || (blank && !fixing) ? 'warn-text' : 'ok-text'}`} title={shot.revisionNote}>
          {fixing ? (
            <>
              <span className="spinner" /> {blank ? 'Claude כותב את השוט' : 'Claude מתקן'}: {shot.revisionNote}
            </>
          ) : blank ? (
            <>השוט עוד לא נוצר: {shot.revisionNote}</>
          ) : shot.approval === 'needs_revision' ? (
            <><Icon n="undo" /> לתיקון: {shot.revisionNote}</>
          ) : (
            <><Icon n="sparkle" /> תוקן לפי: {shot.revisionNote}</>
          )}
        </div>
      )}
      {!readOnly && (
        <div className="shot-fix-row">
          <textarea
            rows={panel ? 5 : blank ? 3 : 1}
            placeholder={blank ? 'איזה שוט חדש ליצור?' : panel ? 'כתוב מה לשנות בתמונה, תוך כדי שאתה מסתכל עליה. Enter שולח, Shift+Enter שורה חדשה' : 'מה לתקן בשוט הזה?'}
            value={note}
            disabled={act.busy}
            onChange={(e) => {
              setNote(e.target.value);
              setSent(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            onPaste={(e) => {
              const imgs = Array.from(e.clipboardData.files);
              if (imgs.length) {
                e.preventDefault();
                addFiles(imgs);
              }
            }}
          />
          <div className="shot-fix-actions">
            <button type="button" className="btn btn-sm" disabled={act.busy || (!note.trim() && !files.length && !(blank && !fixing && hasNote))} onClick={() => void send()} title={blank ? 'Claude כותב את השוט לפי הבקשה, והתמונה נוצרת בהיגספילד באנלימיטד ועולה לכאן לבד' : 'שולח: Claude מתקן את השוט ברקע ותמונה חדשה מחליפה את הישנה כאן לבד (הקריינות לא משתנה)'}>
              {blank ? (hasNote && !fixing && !note.trim() ? 'נסה שוב' : 'צור שוט') : panel ? 'שלח תיקון' : 'תקן'}
            </button>
            <button type="button" className="btn btn-sm" disabled={act.busy || files.length >= 4} onClick={() => fileInput.current?.click()} title="לצרף תמונה לתיקון (רפרנס). אפשר גם להדביק תמונה בתיבה עם Ctrl+V" aria-label="צרף תמונה">
              <Icon n="clip" />{panel ? ' צרף תמונה' : ''}
            </button>
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
        </div>
      )}
      {!readOnly && files.length > 0 && (
        <div className="shot-fix-files">
          {files.map((f, i) => (
            <div key={f.url} className="shot-fix-file">
              <img src={f.url} alt={f.file.name} />
              <button type="button" disabled={act.busy} onClick={() => dropFile(i)} aria-label="הסר תמונה" title="הסר">
                <Icon n="x" />
              </button>
            </div>
          ))}
        </div>
      )}
      {panel && sent && !note && <div className="small ok-text"><Icon n="check" /> {blank ? 'הבקשה' : 'התיקון'} נשלח{blank ? 'ה' : ''}. אפשר לעבור לשוט הבא ולהמשיך לכתוב.</div>}
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}

const TEXT_FIELDS: Array<[keyof ShotFields, string, boolean?]> = [
  ['action', 'תיאור הפעולה', true],
  ['narration', 'קריינות', true],
  ['shotType', 'סוג שוט'],
  ['cameraAngle', 'זווית מצלמה'],
  ['composition', 'קומפוזיציה ומיקום הדמות', true],
  ['movement', 'תנועת גוף, ראש ומבט', true],
  ['lens', 'עדשה ועומק שדה'],
  ['lighting', 'תאורה'],
  ['colorMood', 'צבעוניות ואווירה'],
  ['character', 'דמות', true],
  ['wardrobe', 'לבוש וסטיילינג'],
  ['consistencyNotes', 'דרישות עקביות בין שוטים', true],
];

function ShotEditor({
  projectId,
  shot,
  total,
  refs,
  readOnly,
  refsLocked,
  aspectRatio,
  onClose,
  onChanged,
  onNavigate,
  hasPrev,
  hasNext,
  imageUrl,
  fixing,
  fullView,
  onFullView,
  takes,
}: {
  projectId: string;
  shot: Shot;
  total: number;
  refs: Reference[];
  readOnly: boolean;
  refsLocked: boolean;
  aspectRatio: string;
  onClose: () => void;
  onChanged: () => Promise<void>;
  /** מעבר לשוט הקודם (-1) או הבא (+1) בלי לסגור את החלון */
  onNavigate: (dir: -1 | 1) => void;
  hasPrev: boolean;
  hasNext: boolean;
  /** התמונה של השוט (פריים שנוצר / תמונה שהועלתה / רפרנס מאושר) */
  imageUrl?: string;
  /** Claude מתקן את השוט עכשיו ברקע */
  fixing: boolean;
  fullView: boolean;
  onFullView: (open: boolean) => void;
  /** פס הטייקים של השוט (תמונות והנפשות): הצצה וקביעת טייק גם מתוך החלון */
  takes?: ReactNode;
}) {
  const [f, setF] = useState<Shot>(shot);
  const [dirty, setDirty] = useState(false);
  // בגרסה קודמת (refsLocked) עורכים את הטקסטים; סדר, מחיקה, אישור ותמונות נשארים נעולים
  const locked = readOnly && !(refsLocked && !shot.hidden);
  const latest = useRef(f);
  latest.current = f;
  const act = useAction();
  useEffect(() => {
    if (!dirty) setF(shot);
  }, [shot, dirty]);
  const set = <K extends keyof Shot>(k: K, v: Shot[K]) => {
    setF((x) => ({ ...x, [k]: v }));
    setDirty(true);
  };

  const run = async (fn: () => Promise<unknown>) => {
    const r = await act.run(fn);
    await onChanged();
    return r;
  };
  const save = async () => {
    const { id: _i, storyboardId: _s, projectId: _p, number: _n, approval: _a, revisionNote: _r, previewAssetId: _pa, updatedAt: _u, hidden: _h, ...fields } = f;
    const r = await act.run(() => api.patch(`/api/shots/${shot.id}`, fields));
    if (r) {
      // קודם הנתונים החדשים ורק אז "נשמר": אחרת השדות קופצים לרגע לנוסח הישן. מה שהוקלד בזמן השמירה נשאר
      const sent = f;
      await onChanged();
      if (latest.current === sent) setDirty(false);
    }
    return !!r;
  };
  // מעבר בין שוטים: שינויים שלא נשמרו נשמרים קודם, ואם השמירה נכשלה נשארים בשוט
  const go = async (dir: -1 | 1) => {
    if (act.busy || (dir === -1 ? !hasPrev : !hasNext)) return;
    if (dirty && !locked && !(await save())) return;
    onNavigate(dir);
  };
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      // מימין לשמאל: חץ שמאלה = השוט הבא, חץ ימינה = הקודם
      void goRef.current(e.key === 'ArrowLeft' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // בתצוגה מלאה Esc סוגר רק את התצוגה המלאה, לא את חלון השוט (נתפס לפני המאזין של החלון)
  const showFull = fullView && !!imageUrl;
  useEffect(() => {
    if (!showFull) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      onFullView(false);
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [showFull, onFullView]);
  const uploadPreview = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    // מחליף את התמונה שמוצגת לשוט: גרסה חדשה בהפקה כשיש כבר תמונה מההפקה, אחרת תמונת השוט בטיוטה
    await run(() => api.upload(`/api/shots/${shot.id}/image`, file));
  };
  // עריכה ב-PHOTOEDIT בטאב חדש: המסמך מקושר לשוט, וכל שמירה בענן מחליפה את התמונה כאן
  const photoeditUrl = `/photoedit?project=${encodeURIComponent(projectId)}&shot=${encodeURIComponent(shot.id)}&name=${encodeURIComponent(`שוט ${shot.number}`)}${
    imageUrl ? `&image=${encodeURIComponent(imageUrl)}` : ''
  }`;

  return (
    <Modal title={`שוט ${shot.number} מתוך ${total}`} onClose={onClose} wide>
      {showFull &&
        createPortal(
        <div className="shot-fullview" role="dialog" aria-label={`שוט ${shot.number} בתצוגה מלאה`} onMouseDown={(e) => e.target === e.currentTarget && onFullView(false)}>
          <div className="shot-fullview-bar">
            <strong>
              שוט {shot.number} מתוך {total}
            </strong>
            {shot.narration?.trim() && <span className="shot-fullview-vo"><Icon n="mic" /> {shot.narration.trim()}</span>}
            <button type="button" className="btn btn-sm" onClick={() => onFullView(false)} title="חזרה לעריכה (Esc)">
              <Icon n="x" /> סגור
            </button>
          </div>
          {/* התיקון נכתב ליד התמונה, כדי לראות אותה תוך כדי כתיבה */}
          <ShotFixBox shot={shot} fixing={fixing} readOnly={readOnly} onChanged={onChanged} panel />
          <div className="shot-fullview-stage" onMouseDown={(e) => e.target === e.currentTarget && onFullView(false)}>
            <img src={imageUrl} alt={`שוט ${shot.number}`} referrerPolicy="no-referrer" onMouseDown={(e) => e.stopPropagation()} />
            <button type="button" className="shot-fullview-nav prev" onClick={() => void go(-1)} disabled={!hasPrev || act.busy} title="השוט הקודם (חץ ימינה)" aria-label="השוט הקודם">
              <Icon n="arrowRight" />
            </button>
            <button type="button" className="shot-fullview-nav next" onClick={() => void go(1)} disabled={!hasNext || act.busy} title="השוט הבא (חץ שמאלה)" aria-label="השוט הבא">
              <Icon n="arrowLeft" />
            </button>
          </div>
        </div>,
          document.body,
        )}
      <div className="row between wrap gap-s modal-sticky-head">
        <div className="row gap-s">
          <button type="button" className="btn btn-sm" onClick={() => void go(-1)} disabled={!hasPrev || act.busy} title="השוט הקודם (חץ ימינה במקלדת)">
            <Icon n="arrowRight" /> הקודם
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void go(1)} disabled={!hasNext || act.busy} title="השוט הבא (חץ שמאלה במקלדת)">
            הבא <Icon n="arrowLeft" />
          </button>
          <StatusBadge status={approvalTone(shot.approval)} label={SHOT_APPROVAL_LABELS[shot.approval]} />
          {shot.revisionNote && <span className="small warn-text"><Icon n="undo" /> {shot.revisionNote}</span>}
          {dirty && <Tag tone="warn">לא נשמר</Tag>}
        </div>
        {readOnly && !refsLocked && (
          <ConfirmButton
            disabled={act.busy}
            confirmLabel={`הסטורי בורד ייפתח לעריכה. ${shot.narration?.trim() ? 'למחוק? הקריינות תעבור לשוט הסמוך' : 'בטוח? לחץ שוב'}`}
            onConfirm={async () => {
              await act.run(() => api.del(`/api/shots/${shot.id}`));
              await onChanged();
              onClose();
            }}
          >
            מחק שוט
          </ConfirmButton>
        )}
        {readOnly && !locked && (
          <button className="btn btn-primary" onClick={save} disabled={!dirty || act.busy}>
            שמור
          </button>
        )}
        {!readOnly && (
          <div className="row gap-s">
            <button className="btn btn-sm" onClick={() => run(() => api.post(`/api/shots/${shot.id}/move`, { direction: 'up' }))} disabled={shot.number === 1 || act.busy} title="הזז את השוט מקום אחד אחורה בסדר">
              <Icon n="arrowUp" />
            </button>
            <button className="btn btn-sm" onClick={() => run(() => api.post(`/api/shots/${shot.id}/move`, { direction: 'down' }))} disabled={shot.number === total || act.busy} title="הזז את השוט מקום אחד קדימה בסדר">
              <Icon n="arrowDown" />
            </button>
            <ConfirmButton
              disabled={act.busy}
              confirmLabel={shot.narration?.trim() ? 'למחוק? הקריינות תעבור לשוט הסמוך' : 'בטוח? לחץ שוב'}
              onConfirm={async () => {
                await act.run(() => api.del(`/api/shots/${shot.id}`));
                await onChanged();
                onClose();
              }}
            >
              מחק שוט
            </ConfirmButton>
            <button className="btn btn-primary" onClick={save} disabled={!dirty || act.busy}>
              שמור
            </button>
          </div>
        )}
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      {readOnly && <div className="notice">{locked ? 'לקריאה בלבד (סטורי בורד מאושר או שוט מוסתר).' : 'גרסה קודמת: אפשר לערוך את פרטי השוט. הגרסה האחרונה לא משתנה.'}</div>}

      <div className="shot-editor">
        <div className="stack">
          <div className="grid-3">
            <Field label="סצנה">
              <input type="number" min={1} value={f.sceneIndex + 1} disabled={locked} onChange={(e) => set('sceneIndex', Math.max(0, Number(e.target.value) - 1))} />
            </Field>
            <Field label="משך (שניות)">
              <input type="number" min={0} step={0.5} value={f.durationSec} disabled={locked} onChange={(e) => set('durationSec', Number(e.target.value) || 0)} />
            </Field>
            <Field label="פורמט">
              <input value={aspectRatio} disabled />
            </Field>
          </div>
          <div className="grid-2">
            {TEXT_FIELDS.map(([k, label, long]) => (
              <Field key={k} label={label}>
                {long ? (
                  <textarea rows={2} value={String(f[k] ?? '')} disabled={locked} onChange={(e) => set(k, e.target.value as never)} />
                ) : (
                  <input value={String(f[k] ?? '')} disabled={locked} onChange={(e) => set(k, e.target.value as never)} />
                )}
              </Field>
            ))}
          </div>
          <PromptField label="פרומפט ליצירת תמונה" value={f.imagePrompt} disabled={locked} onChange={(v) => set('imagePrompt', v)} />
          <PromptField label="פרומפט להנפשה" value={f.animationPrompt} disabled={locked} onChange={(v) => set('animationPrompt', v)} />
          <div className="grid-3">
            <Field label="מודל תמונה מומלץ">
              <ModelSelect options={IMAGE_MODEL_OPTIONS} value={f.imageModel} disabled={locked} onChange={(v) => set('imageModel', v)} />
            </Field>
            <Field label="מודל הנפשה מומלץ">
              <ModelSelect options={ANIMATION_MODEL_OPTIONS} value={f.animationModel} disabled={locked} onChange={(v) => set('animationModel', v)} />
            </Field>
            <Field label="נימוק לבחירת מודל ההנפשה">
              <input value={f.animationModelReason} disabled={locked} onChange={(e) => set('animationModelReason', e.target.value)} />
            </Field>
          </div>
          {/* ליפסינק: הוראת הפקה, ניתן לשנות גם בסטורי בורד מאושר (לא מחזיר את השוט לבדיקה) */}
          <div dir="rtl" style={{ textAlign: 'right', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={!!f.lipsync}
                disabled={act.busy || refsLocked}
                onChange={async (e) => {
                  const on = e.target.checked;
                  const r = await act.run(() => api.post(`/api/shots/${shot.id}/lipsync`, { on }));
                  if (r) {
                    setF((x) => ({ ...x, lipsync: on }));
                    await onChanged();
                  }
                }}
              />
              ליפסינק (הדמות אומרת את הקריינות למצלמה, Intone בהיגספילד)
            </label>
            {suggestLipsync(f) && !f.lipsync && <Tag>מומלץ: שוט דיבור</Tag>}
          </div>
        </div>

        <div className="stack shot-editor-side">
          <div className="preview-box">
            {imageUrl ? (
              <>
                <button type="button" className="preview-zoom" onClick={() => onFullView(true)} title="תצוגה מלאה">
                  <img src={thumbUrl(imageUrl, 1280)} alt="תצוגה מקדימה" referrerPolicy="no-referrer" />
                </button>
                <button type="button" className="btn btn-sm" onClick={() => onFullView(true)} title="תמונה גדולה עם תיבת התיקון לידה">
                  <Icon n="expand" /> תצוגה מלאה + תיקון
                </button>
              </>
            ) : (
              <div className="muted small">אין תמונה לשוט. ניתן להעלות פריים שנוצר ידנית.</div>
            )}
            {takes}
            {/* החלפת תמונה מותרת גם בסטורי בורד מאושר (נכנסת כגרסה חדשה בהפקה), לא בגרסה ישנה */}
            {!refsLocked && (
              <div className="row gap-s">
                <label className="btn btn-sm" title="מחליף את התמונה של השוט בקובץ מהמחשב">
                  {imageUrl ? 'החלף תמונה' : 'העלה תמונה לשוט'}
                  <input type="file" accept="image/*" hidden onChange={uploadPreview} />
                </label>
                {imageUrl && (
                  <a
                    className="btn btn-sm"
                    href={photoeditUrl}
                    target="_blank"
                    rel="noreferrer"
                    title="פותח את התמונה ב-PHOTOEDIT בטאב חדש. כל שמירה בענן שם מחליפה את התמונה של השוט כאן, מיד"
                  >
                    ערוך ב-PHOTOEDIT
                  </a>
                )}
                {!readOnly && shot.previewAssetId && (
                  <button className="btn btn-sm btn-ghost" onClick={() => run(() => api.patch(`/api/shots/${shot.id}`, { previewAssetId: null }))}>
                    הסר
                  </button>
                )}
              </div>
            )}
            {/* מה לתקן — מיד מתחת לתמונה, נשארת על המסך בזמן גלילה בשדות */}
            <ShotFixBox shot={shot} blank={isBlankShot(shot, !!imageUrl)} fixing={fixing} readOnly={readOnly} onChanged={onChanged} panel />
          </div>

          {!readOnly && (
            <div className="card inner">
              <strong>אישור השוט</strong>
              {dirty && <div className="small warn-text">שמור את השינויים לפני אישור.</div>}
              <div className="row gap-s">
                <button
                  className="btn btn-primary"
                  disabled={dirty || act.busy || shot.approval === 'approved'}
                  onClick={() => run(() => api.post(`/api/shots/${shot.id}/approve`))}
                >
                  <Icon n="check" /> אשר שוט
                </button>
              </div>
            </div>
          )}

          <References shot={f} refs={refs} readOnly={refsLocked} onChanged={onChanged} />
        </div>
      </div>
    </Modal>
  );
}

function ModelSelect({ options, value, disabled, onChange }: { options: string[]; value: string; disabled?: boolean; onChange: (v: string) => void }) {
  const all = value && !options.includes(value) ? [value, ...options] : options;
  return (
    <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">—</option>
      {all.map((o) => (
        <option key={o}>{o}</option>
      ))}
    </select>
  );
}

function PromptField({ label, value, disabled, onChange }: { label: string; value: string; disabled?: boolean; onChange: (v: string) => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Field label={label} group>
      <textarea dir="ltr" rows={4} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className="mono" />
      <div className="row end">
        <button type="button" className="btn btn-sm" onClick={copy} disabled={!value}>
          {copied ? <><Icon n="check" /> הועתק</> : 'העתק'}
        </button>
      </div>
    </Field>
  );
}

/** חיפוש מבוסס קישורים: פותח חיפוש בפלטפורמה בלשונית חדשה — ללא סריקה או עקיפת התחברות. */
function searchQuery(shot: Shot) {
  return [shot.shotType, shot.cameraAngle, shot.lighting, shot.action].filter(Boolean).join(' ').slice(0, 120);
}

function References({ shot, refs, readOnly, onChanged }: { shot: Shot; refs: Reference[]; readOnly: boolean; onChanged: () => Promise<void> }) {
  const act = useAction();
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState(searchQuery(shot));
  const patch = async (id: string, body: object) => {
    const r = await act.run(() => api.patch(`/api/references/${id}`, body));
    if (r) await onChanged();
  };
  const enc = encodeURIComponent(q);
  return (
    <div className="card inner">
      <div className="row between">
        <strong>רפרנסים ({refs.length})</strong>
        {!readOnly && (
          <button className="btn btn-sm" onClick={() => setAdding((a) => !a)}>
            {adding ? 'סגור' : <><Icon n="plus" /> רפרנס</>}
          </button>
        )}
      </div>
      <div className="small muted">חיפוש בלשונית חדשה (ידני), ואז הדבק כאן את קישור המקור:</div>
      <div className="approval-row">
        <input value={q} onChange={(e) => setQ(e.target.value)} dir="auto" />
        <a className="btn btn-sm" href={`https://www.pinterest.com/search/pins/?q=${enc}`} target="_blank" rel="noreferrer">
          Pinterest
        </a>
        <a className="btn btn-sm" href={`https://unsplash.com/s/photos/${enc}`} target="_blank" rel="noreferrer">
          Unsplash
        </a>
        <a className="btn btn-sm" href={`https://www.pexels.com/search/${enc}/`} target="_blank" rel="noreferrer">
          Pexels
        </a>
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
      {adding && <AddReference shotId={shot.id} onDone={async () => { setAdding(false); await onChanged(); }} />}
      {refs.length === 0 && !adding && <div className="muted small">אין רפרנסים לשוט</div>}
      <ul className="ref-list">
        {refs.map((r) => (
          <li key={r.id} className={`ref ref-${r.status}`}>
            <a href={r.url} target="_blank" rel="noreferrer" className="ref-thumb">
              {r.imageUrl ? <img src={r.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <Icon n="link" />}
            </a>
            <div className="ref-body">
              <div className="row gap-s wrap">
                <Tag>{r.platform}</Tag>
                <Tag>{REFERENCE_CATEGORIES[r.category] ?? r.category}</Tag>
                <Tag tone={r.verification === 'verified_real' ? 'ok' : r.verification === 'suspected_ai' ? 'danger' : 'neutral'}>
                  {VERIFICATION_LABELS[r.verification]}
                </Tag>
                <Tag tone={r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'danger' : 'warn'}>
                  {{ candidate: 'מועמד', approved: 'מאושר', rejected: 'נפסל' }[r.status]}
                </Tag>
              </div>
              {r.description && <div className="small">{r.description}</div>}
              <div className="small muted">
                התאמה {r.matchScore ?? '—'}/10 · איכות {r.qualityScore ?? '—'}/10 {r.rightsNote && `· זכויות: ${r.rightsNote}`}
              </div>
              {!readOnly && <div className="row gap-s wrap">
                <select value={r.verification} onChange={(e) => patch(r.id, { verification: e.target.value })} disabled={act.busy}>
                  {Object.entries(VERIFICATION_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                {r.status !== 'approved' && (
                  <button className="btn btn-sm" onClick={() => patch(r.id, { status: 'approved' })} disabled={act.busy}>
                    <Icon n="check" /> אשר
                  </button>
                )}
                {r.status !== 'rejected' && (
                  <button className="btn btn-sm btn-ghost" onClick={() => patch(r.id, { status: 'rejected' })} disabled={act.busy}>
                    <Icon n="x" /> פסול
                  </button>
                )}
                <button
                  className="btn-link danger-text small"
                  onClick={async () => {
                    await act.run(() => api.del(`/api/references/${r.id}`));
                    await onChanged();
                  }}
                >
                  מחק
                </button>
              </div>}
            </div>
          </li>
        ))}
      </ul>
      <div className="small muted">
        רפרנסים משמשים להשראה והנחיה חזותית בלבד. שימוש מסחרי ישיר בתמונה מחייב בדיקת זכויות. "לא מאומת" = לא ניתן לקבוע שזה צילום אמיתי.
      </div>
    </div>
  );
}

function AddReference({ shotId, onDone }: { shotId: string; onDone: () => Promise<void> }) {
  const [r, setR] = useState({
    url: '',
    imageUrl: '',
    category: 'other',
    description: '',
    verification: 'unverified',
    matchScore: '',
    qualityScore: '',
    rightsNote: '',
  });
  const act = useAction();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await act.run(() =>
      api.post(`/api/shots/${shotId}/references`, {
        ...r,
        matchScore: r.matchScore === '' ? null : Number(r.matchScore),
        qualityScore: r.qualityScore === '' ? null : Number(r.qualityScore),
      }),
    );
    if (res) await onDone();
  };
  return (
    <form className="stack add-ref" onSubmit={submit}>
      <Field label="קישור מקור" required>
        <input dir="ltr" type="url" required value={r.url} onChange={(e) => setR({ ...r, url: e.target.value })} placeholder="https://www.pinterest.com/pin/…" />
      </Field>
      <Field label="קישור ישיר לתמונה (לתצוגה מקדימה)" hint="אופציונלי">
        <input dir="ltr" value={r.imageUrl} onChange={(e) => setR({ ...r, imageUrl: e.target.value })} />
      </Field>
      <div className="grid-2">
        <Field label="סוג רפרנס">
          <select value={r.category} onChange={(e) => setR({ ...r, category: e.target.value })}>
            {Object.entries(REFERENCE_CATEGORIES).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="אימות מקור">
          <select value={r.verification} onChange={(e) => setR({ ...r, verification: e.target.value })}>
            {Object.entries(VERIFICATION_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="ציון התאמה לשוט (0–10)">
          <input type="number" min={0} max={10} value={r.matchScore} onChange={(e) => setR({ ...r, matchScore: e.target.value })} />
        </Field>
        <Field label="איכות צילום (0–10)">
          <input type="number" min={0} max={10} value={r.qualityScore} onChange={(e) => setR({ ...r, qualityScore: e.target.value })} />
        </Field>
      </div>
      <Field label="תיאור — מה לקחת מהרפרנס">
        <input value={r.description} onChange={(e) => setR({ ...r, description: e.target.value })} />
      </Field>
      <Field label="זכויות / הערות שימוש">
        <input value={r.rightsNote} onChange={(e) => setR({ ...r, rightsNote: e.target.value })} />
      </Field>
      <InlineError error={act.error} />
      <div className="row end">
        <button className="btn btn-primary" disabled={act.busy || !r.url}>
          הוסף רפרנס
        </button>
      </div>
    </form>
  );
}
