/**
 * חדר תיקונים (כמו החדרים ש-Claude פותח לאוהד): הסרטון בצד ימין ונשאר בעין, ולידו השוטים.
 * לחיצה על שוט (בפס או ברשת) מנגנת רק אותו ופותחת אותו לבד: תמונה, קריינות, הערות לפי שוט / פריים / קריינות / טקסט,
 * היסטוריית התיקונים שלו מגרסאות קודמות, ואישור השוט בגרסה הזו. ההערות נשלחות בלחיצה לסבב התיקונים.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { InlineError, Loading, ErrorBox } from '../components/ui';
import { api, assetUrl, thumbUrl, useAction, useApi } from '../lib/api';
import { fmtDate } from '../lib/format';
import type { TabProps } from './ProjectPage';

type Kind = 'general' | 'shot' | 'frame' | 'vo' | 'text';
const KIND_HE: Record<Kind, string> = { general: 'כללי', shot: 'שוט', frame: 'פריים', vo: 'קריינות', text: 'טקסט על המסך' };

interface Note {
  id: string;
  mediaId: string | null;
  shotId: string | null;
  shotNumber: number | null;
  kind: Kind;
  atSec: number | null;
  text: string;
  done: boolean;
  author?: string;
  revisionId: string | null;
  createdAt: string;
}
interface RoomShot {
  id: string;
  number: number;
  narration: string;
  action: string;
  durationSec: number;
  startSec: number;
  frameMediaId: string | null;
  previewAssetId: string | null;
}
interface Approval {
  shotId: string;
  mediaId: string | null;
  approvedAt: string;
}
interface Room {
  offer: boolean;
  versions: Array<{ id: string; number: number; createdAt: string; durationSec: number | null; status: string; note: string }>;
  shots: RoomShot[];
  notes: Note[];
  approvals?: Approval[];
  openRevision: number | null;
}

const FPS = 30;
const fmtSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtFine = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`;
const thumb = (s: RoomShot) => (s.frameMediaId ? `/api/media/${s.frameMediaId}/file` : s.previewAssetId ? assetUrl(s.previewAssetId) : null);

export function ReviewTab({ detail, reload }: TabProps) {
  const { project } = detail;
  const room = useApi<Room>(`/api/projects/${project.id}/review`);
  const act = useAction();
  const video = useRef<HTMLVideoElement>(null);
  // נגינה של שוט אחד: הסרטון נעצר בסוף השוט
  const seg = useRef<{ start: number; end: number } | null>(null);
  const [vid, setVid] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const [wide, setWide] = useState(false);
  const [sel, setSel] = useState<string>('general');
  const [sent, setSent] = useState<string | null>(null);
  const r = room.data;
  const version = r?.versions.find((v) => v.id === vid) ?? r?.versions[0] ?? null;

  useEffect(() => {
    setNow(0);
    seg.current = null;
  }, [version?.id]);

  const timed = !!r && r.shots.some((s) => s.durationSec > 0);
  const activeShot = useMemo(() => {
    if (!r || !timed) return null;
    return r.shots.find((s) => now >= s.startSec && now < s.startSec + (s.durationSec || 0)) ?? null;
  }, [r, now, timed]);

  if (room.loading && !r) return <Loading />;
  if (room.error && !r) return <ErrorBox error={room.error} onRetry={room.reload} />;
  if (!r) return null;

  const vId = version?.id ?? null;
  // הערות של הגרסה הזו, והערות שנכתבו בלי גרסה
  const notes = r.notes.filter((n) => !version || !n.mediaId || n.mediaId === version.id);
  const pending = r.notes.filter((n) => !n.revisionId && !n.done);
  const approvals = r.approvals ?? [];
  const approved = new Set(approvals.filter((a) => a.mediaId === vId).map((a) => a.shotId));
  const shot = sel === 'general' ? null : (r.shots.find((s) => s.id === sel) ?? null);
  const totalSec = r.shots.reduce((t, s) => t + (s.durationSec || 0), 0);

  const refresh = async () => {
    await room.reload();
    await reload();
  };
  const add = async (body: { shotId?: string | null; kind: Kind; text: string; atSec?: number | null }) => {
    const ok = await act.run(() => api.post(`/api/projects/${project.id}/review/notes`, { ...body, mediaId: vId }));
    if (ok !== undefined) await refresh();
    return ok !== undefined;
  };
  const upload = async (file: File) => {
    const ok = await act.run(() => api.upload(`/api/projects/${project.id}/media/upload?kind=final&source=manual`, file));
    if (ok !== undefined) {
      setVid(null);
      await refresh();
    }
  };
  const seek = (sec: number, play = false) => {
    const v = video.current;
    if (!v) return;
    seg.current = null;
    v.currentTime = sec;
    if (play) void v.play().catch(() => undefined);
    else v.pause();
  };
  const playShot = (s: RoomShot) => {
    const v = video.current;
    if (!v || !timed || !(s.durationSec > 0)) return;
    v.currentTime = s.startSec + 0.05;
    seg.current = { start: s.startSec, end: s.startSec + s.durationSec };
    void v.play().catch(() => undefined);
  };
  const open = (s: RoomShot | null) => {
    setSel(s ? s.id : 'general');
    if (s) playShot(s);
  };
  const step = (dir: 1 | -1) => {
    if (!shot) return;
    const i = r.shots.findIndex((s) => s.id === shot.id);
    const next = r.shots[i + dir];
    if (next) open(next);
  };
  const approve = async (s: RoomShot, on: boolean) => {
    if ((await act.run(() => api.post(`/api/projects/${project.id}/review/approve`, { shotId: s.id, mediaId: vId, approved: on }))) !== undefined) await room.reload();
  };
  const send = async () => {
    const res = await act.run(() => api.post<{ round: { number: number }; sent: number }>(`/api/projects/${project.id}/review/send`));
    if (res) {
      setSent(`${res.sent} הערות נשלחו לסבב תיקונים ${res.round.number}`);
      await refresh();
    }
  };

  const openCount = notes.filter((n) => !n.done && !n.revisionId).length;
  // בלי סרטון: המסך מציג את הפריים של השוט שנבחר (או של הראשון)
  const screenShot = shot ?? r.shots[0] ?? null;
  const screenImg = screenShot ? thumb(screenShot) : null;
  const barOn = version ? activeShot?.id : shot?.id;
  // פס השוטים מתחת למסך — לפי אורך כל שוט, גם לפני שיש סרטון
  const bar = timed ? (
    <div className="rr-bar" role="group" aria-label="שוטים">
      {r.shots.map((s) => (
        <button
          type="button"
          key={s.id}
          style={{ flex: Math.max(s.durationSec, 0.1) }}
          title={`שוט ${s.number}`}
          aria-label={`שוט ${s.number}`}
          className={[barOn === s.id ? 'on' : '', sel === s.id ? 'sel' : '', approved.has(s.id) ? 'ok' : ''].join(' ')}
          onClick={() => open(s)}
        />
      ))}
    </div>
  ) : null;

  return (
    <div className="review-room stack">
      <div className="row between wrap gap-s">
        <h2>
          <Icon n="clapper" /> חדר תיקונים · {project.clientName || project.name}
          {version && <span className="rr-ver"> v{version.number}</span>}
        </h2>
        <div className="row gap-s wrap">
          {r.versions.length > 1 && (
            <select value={version?.id ?? ''} onChange={(e) => setVid(e.target.value)} aria-label="גרסה">
              {r.versions.map((v) => (
                <option key={v.id} value={v.id}>
                  גרסה {v.number} · {fmtDate(v.createdAt)}
                </option>
              ))}
            </select>
          )}
          <button className="btn btn-sm btn-primary" disabled={act.busy || !pending.length} onClick={() => void send()}>
            <Icon n="send" /> שלח {pending.length || ''} הערות לסבב תיקונים{r.openRevision ? ` ${r.openRevision}` : ''}
          </button>
        </div>
      </div>
      <div className="small muted row gap-s wrap">
        {totalSec > 0 && <span>אורך {fmtSec(totalSec)}</span>}
        {r.shots.length > 0 && (
          <span>
            {approved.size}/{r.shots.length} שוטים אושרו
          </span>
        )}
        <span>{openCount ? `${openCount} הערות פתוחות` : 'אין הערות פתוחות לגרסה הזו'}</span>
      </div>

      <InlineError error={act.error} onClose={act.clearError} />
      {sent && (
        <div className="card row between wrap gap-s">
          <span><Icon n="checkCircle" /> {sent}</span>
          <Link to={`/projects/${project.id}/overview`}>לסבב התיקונים</Link>
        </div>
      )}

      <div className={`rr-grid ${wide ? 'rr-wide' : ''}`}>
        {/* הסרטון בצד ימין, דביק בגלילה */}
        <aside className="rr-player card">
          {version ? (
            <>
              <video
                ref={video}
                key={version.id}
                src={`/api/media/${version.id}/file`}
                controls
                playsInline
                preload="metadata"
                onLoadedMetadata={(e) => setWide(e.currentTarget.videoWidth > e.currentTarget.videoHeight)}
                onSeeking={(e) => {
                  // גרירה ידנית בסרגל מבטלת את "נגן רק את השוט"
                  const t = e.currentTarget.currentTime;
                  if (seg.current && (t < seg.current.start - 0.1 || t > seg.current.end)) seg.current = null;
                }}
                onTimeUpdate={(e) => {
                  const t = e.currentTarget.currentTime;
                  if (seg.current && t >= seg.current.end - 0.04) {
                    e.currentTarget.pause();
                    seg.current = null;
                  }
                  setNow(t);
                }}
              />
              {bar}
              <div className="rr-tc">
                <span>{activeShot ? `שוט ${activeShot.number}` : 'מיקום'}</span>
                <strong>{fmtFine(now)}</strong>
                <span className="row gap-s">
                  <button className="btn btn-sm btn-ghost" title="פריים אחורה" onClick={() => seek(Math.max(0, now - 1 / FPS))}>
                    <Icon n="chevronRight" />
                  </button>
                  <button className="btn btn-sm btn-ghost" title="פריים קדימה" onClick={() => seek(now + 1 / FPS)}>
                    <Icon n="chevronLeft" />
                  </button>
                </span>
              </div>
              <div className="row between wrap gap-s small">
                <span className="muted">לחיצה על שוט מנגנת רק אותו</span>
                <label className="btn btn-sm btn-ghost rr-upload">
                  <Icon n="upload" /> גרסה חדשה
                  <input type="file" accept="video/*" hidden disabled={act.busy} onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
                </label>
              </div>
            </>
          ) : (
            <>
              {/* עוד אין סרטון: אותו מסך 9:16 עם הפריים של השוט שנבחר, והעלאה בתוכו */}
              <div className="rr-screen">
                {screenImg && <img src={thumbUrl(screenImg, 1280)} alt="" />}
                <div className="rr-screen-over">
                  <span>עוד אין גרסה של הסרטון במערכת</span>
                  <span className="small">MP4, עדיף עותק 720p לטלפון</span>
                  <label className="btn btn-primary rr-upload">
                    <Icon n="upload" /> העלה גרסה
                    <input type="file" accept="video/*" hidden disabled={act.busy} onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
                  </label>
                </div>
              </div>
              {bar}
              {shot && timed && (
                <div className="rr-tc">
                  <span>שוט {shot.number}</span>
                  <strong>
                    {fmtFine(shot.startSec)}
                  </strong>
                  <span>{shot.durationSec} שנ׳</span>
                </div>
              )}
              <span className="small muted">לחיצה על שוט בפס פותחת אותו</span>
            </>
          )}
        </aside>

        <section className="rr-main stack">
          {/* כל השוטים: לחיצה פותחת שוט לבד */}
          <div className="rr-strip">
            <button type="button" className={`rr-tile rr-tile-gen ${sel === 'general' ? 'sel' : ''}`} onClick={() => open(null)}>
              <span className="rr-tile-img">כללי</span>
              <span className="rr-tile-cap">
                כל הסרטון
                {notes.filter((n) => !n.shotId).length > 0 && <em>{notes.filter((n) => !n.shotId).length}</em>}
              </span>
            </button>
            {r.shots.map((s) => {
              const img = thumb(s);
              const cnt = notes.filter((n) => n.shotId === s.id && !n.done).length;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`rr-tile ${sel === s.id ? 'sel' : ''} ${activeShot?.id === s.id ? 'on' : ''}`}
                  onClick={() => open(s)}
                  title={s.action || `שוט ${s.number}`}
                >
                  {img ? <img className="rr-tile-img" src={thumbUrl(img)} alt="" loading="lazy" /> : <span className="rr-tile-img">{s.number}</span>}
                  {approved.has(s.id) && <span className="rr-tile-ok"><Icon n="check" /></span>}
                  <span className="rr-tile-cap">
                    שוט {s.number}
                    {cnt > 0 && <em>{cnt}</em>}
                  </span>
                </button>
              );
            })}
          </div>

          {/* השוט שנבחר, לבד */}
          {shot ? (
            <ShotPanel
              key={shot.id}
              shot={shot}
              timed={timed}
              hasVideo={!!version}
              isFirst={r.shots[0]?.id === shot.id}
              isLast={r.shots[r.shots.length - 1]?.id === shot.id}
              approved={approved.has(shot.id)}
              approvedBefore={!approved.has(shot.id) && approvals.some((a) => a.shotId === shot.id)}
              notes={notes.filter((n) => n.shotId === shot.id)}
              history={r.notes.filter((n) => n.shotId === shot.id && version && n.mediaId && n.mediaId !== version.id)}
              versionNo={(id) => r.versions.find((v) => v.id === id)?.number ?? null}
              now={version ? now : null}
              inShot={activeShot?.id === shot.id}
              busy={act.busy}
              run={act.run}
              onPlay={() => playShot(shot)}
              onStep={step}
              onSeek={version ? (sec) => seek(sec) : undefined}
              onApprove={(on) => void approve(shot, on)}
              onAdd={(kind, text, atSec) => add({ shotId: shot.id, kind, text, atSec })}
              onChanged={refresh}
            />
          ) : (
            <section className="card stack">
              <div className="rr-panel-head">
                <span className="rr-num">כללי</span>
                <h3>הערות על כל הסרטון</h3>
              </div>
              <p className="small muted">קצב, סדר שוטים, מוזיקה, צבע, כרטיס סיום — כל מה שלא שייך לשוט אחד. לשוט מסוים: לחץ עליו למעלה או בפס שמתחת לסרטון.</p>
              <NoteList notes={notes.filter((n) => !n.shotId)} busy={act.busy} onSeek={version ? seek : undefined} onChanged={refresh} run={act.run} />
              <NoteForm
                kinds={['general', 'frame', 'vo', 'text']}
                busy={act.busy}
                now={version ? now : null}
                placeholder="הערה על כל הסרטון (קצב, מוזיקה, כרטיס סיום…)"
                onAdd={(kind, text, atSec) => add({ kind, text, atSec, shotId: kind === 'frame' ? (activeShot?.id ?? null) : null })}
              />
            </section>
          )}
        </section>
      </div>
    </div>
  );
}

function ShotPanel(props: {
  shot: RoomShot;
  timed: boolean;
  hasVideo: boolean;
  isFirst: boolean;
  isLast: boolean;
  approved: boolean;
  approvedBefore: boolean;
  notes: Note[];
  history: Note[];
  versionNo: (id: string) => number | null;
  now: number | null;
  inShot: boolean;
  busy: boolean;
  run: <R>(fn: () => Promise<R>) => Promise<R | undefined>;
  onPlay: () => void;
  onStep: (dir: 1 | -1) => void;
  onSeek?: (sec: number) => void;
  onApprove: (on: boolean) => void;
  onAdd: (kind: Kind, text: string, atSec: number | null) => Promise<boolean>;
  onChanged: () => Promise<void>;
}) {
  const { shot: s } = props;
  const img = thumb(s);
  const open = props.notes.filter((n) => !n.done && !n.revisionId).length;
  return (
    <section className={`card rr-panel ${props.approved ? 'rr-approved' : ''}`}>
      <div className="rr-panel-head">
        <span className="rr-num">{s.number}</span>
        <h3>שוט {s.number}</h3>
        {props.timed && (
          <span className="muted small rr-time">
            {fmtSec(s.startSec)}–{fmtSec(s.startSec + s.durationSec)} · {s.durationSec} שנ׳
          </span>
        )}
        <span className="row gap-s rr-nav">
          <button className="btn btn-sm btn-ghost" disabled={props.isFirst} onClick={() => props.onStep(-1)} title="השוט הקודם">
            <Icon n="arrowRight" /> הקודם
          </button>
          <button className="btn btn-sm btn-ghost" disabled={props.isLast} onClick={() => props.onStep(1)} title="השוט הבא">
            הבא <Icon n="arrowLeft" />
          </button>
        </span>
      </div>

      <div className="rr-panel-body">
        {img ? (
          <img className="rr-panel-img" src={thumbUrl(img, 1280)} alt={`שוט ${s.number}`} />
        ) : (
          <div className="rr-panel-img rr-noimg">{s.number}</div>
        )}
        <div className="stack-s grow">
          {s.narration && (
            <div>
              <div className="small muted">קריינות</div>
              <div><Icon n="mic" /> {s.narration}</div>
            </div>
          )}
          {s.action && (
            <div>
              <div className="small muted">מה רואים</div>
              <div className="small">{s.action}</div>
            </div>
          )}
          <div className="row gap-s wrap rr-actions">
            {props.timed && props.hasVideo && (
              <button className="btn btn-sm" onClick={props.onPlay}>
                <Icon n="play" /> נגן את השוט
              </button>
            )}
            {props.approved ? (
              <button className="btn btn-sm rr-ok-btn" disabled={props.busy} onClick={() => props.onApprove(false)} title="בטל אישור">
                <Icon n="checkCircle" /> אושר · בטל
              </button>
            ) : (
              <button className="btn btn-sm btn-primary" disabled={props.busy} onClick={() => props.onApprove(true)}>
                <Icon n="check" /> אשר שוט
              </button>
            )}
            {props.approvedBefore && <span className="small muted">אושר בגרסה קודמת</span>}
          </div>
        </div>
      </div>

      <div className="stack-s">
        <h4 className="rr-h4">הערות ותיקונים{open ? ` (${open} פתוחות)` : ''}</h4>
        <NoteList notes={props.notes} busy={props.busy} onSeek={props.onSeek} onChanged={props.onChanged} run={props.run} />
        <NoteForm
          kinds={['shot', 'frame', 'vo', 'text']}
          busy={props.busy}
          now={props.now}
          placeholder={`מה לתקן בשוט ${s.number}?`}
          onAdd={props.onAdd}
          frameHint={props.inShot ? undefined : 'עצור את הסרטון על פריים בתוך השוט'}
        />
      </div>

      {props.history.length > 0 && (
        <details className="rr-hist">
          <summary>היסטוריית תיקונים ({props.history.length})</summary>
          <ul className="rr-notes">
            {props.history.map((n) => (
              <li key={n.id} className="muted">
                <span>
                  <span className="rr-kind">{(n.mediaId && props.versionNo(n.mediaId)) ? `v${props.versionNo(n.mediaId)}` : 'גרסה קודמת'}</span>
                  <span className="rr-kind">{KIND_HE[n.kind]}</span>
              {n.author && <span className="rr-kind rr-client">{n.author === 'הלקוח' ? n.author : `הלקוח · ${n.author}`}</span>}
                  {n.atSec != null && <span>{fmtSec(n.atSec)} </span>}
                  {n.text}
                </span>
                <span className="small">{n.done ? 'תוקן' : n.revisionId ? 'נשלח לסבב' : 'פתוח'}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function NoteForm({
  kinds,
  busy,
  now,
  placeholder,
  onAdd,
  frameHint,
}: {
  kinds: Kind[];
  busy: boolean;
  now: number | null;
  placeholder: string;
  onAdd: (kind: Kind, text: string, atSec: number | null) => Promise<boolean>;
  /** הסרטון לא עומד בתוך השוט — להזכיר לעצור עליו */
  frameHint?: string;
}) {
  const [kind, setKind] = useState<Kind>(kinds[0]);
  const [text, setText] = useState('');
  const submit = async () => {
    if (!text.trim()) return;
    if (await onAdd(kind, text, kind === 'frame' && now != null ? now : null)) setText('');
  };
  return (
    <div className="rr-form">
      <div className="row gap-s wrap">
        {kinds.map((k) => (
          <button key={k} type="button" className={`chip ${kind === k ? 'chip-on' : ''}`} onClick={() => setKind(k)}>
            {KIND_HE[k]}
          </button>
        ))}
        {kind === 'frame' && now != null && <span className="small muted">בזמן {fmtSec(now)} ({frameHint ?? 'עצור את הסרטון על הפריים'})</span>}
      </div>
      <div className="row gap-s">
        <textarea
          rows={2}
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void submit();
          }}
        />
        <button className="btn btn-sm" disabled={busy || !text.trim()} onClick={() => void submit()}>
          הוסף
        </button>
      </div>
    </div>
  );
}

function NoteList({
  notes,
  busy,
  onSeek,
  onChanged,
  run,
}: {
  notes: Note[];
  busy: boolean;
  onSeek?: (sec: number) => void;
  onChanged: () => Promise<void>;
  run: <R>(fn: () => Promise<R>) => Promise<R | undefined>;
}) {
  if (!notes.length) return null;
  const go = async (fn: () => Promise<unknown>) => {
    if ((await run(fn)) !== undefined) await onChanged();
  };
  return (
    <ul className="rr-notes">
      {notes.map((n) => (
        <li key={n.id} className={n.done ? 'muted' : ''}>
          <label className="row gap-s">
            <input type="checkbox" checked={n.done} disabled={busy} onChange={(e) => void go(() => api.post(`/api/review-notes/${n.id}`, { done: e.target.checked }))} />
            <span style={n.done ? { textDecoration: 'line-through' } : undefined}>
              <span className="rr-kind">{KIND_HE[n.kind]}</span>
              {n.author && <span className="rr-kind rr-client">{n.author === 'הלקוח' ? n.author : `הלקוח · ${n.author}`}</span>}
              {n.atSec != null &&
                (onSeek ? (
                  <button type="button" className="link-btn" onClick={() => onSeek(n.atSec!)}>
                    {fmtSec(n.atSec)}
                  </button>
                ) : (
                  <span>{fmtSec(n.atSec)}</span>
                ))}{' '}
              {n.text}
            </span>
          </label>
          {n.revisionId ? (
            <span className="small muted">נשלח לסבב</span>
          ) : (
            <button type="button" className="btn btn-sm btn-ghost" title="מחק" disabled={busy} onClick={() => void go(() => api.del(`/api/review-notes/${n.id}`))}>
              <Icon n="trash" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** ההצעה: גרסה ראשונה מוכנה → לעבוד בחדר תיקונים */
export function ReviewOfferCard({ detail, reload }: TabProps) {
  const act = useAction();
  const { project } = detail;
  if (!detail.reviewOffer) return null;
  return (
    <section className="card rr-offer row between wrap gap-s">
      <div className="stack-s">
        <strong><Icon n="clapper" /> יש גרסה של הסרטון — לעבוד בחדר תיקונים?</strong>
        <span className="small muted">הסרטון למעלה, כל השוטים מתחתיו, והערות לפי שוט, פריים, קריינות וטקסט. משם בלחיצה אחת לסבב התיקונים.</span>
      </div>
      <div className="row gap-s">
        <Link className="btn btn-sm btn-primary" to={`/projects/${project.id}/review`}>
          פתח חדר תיקונים
        </Link>
        <button
          className="btn btn-sm btn-ghost"
          disabled={act.busy}
          onClick={async () => {
            if ((await act.run(() => api.patch(`/api/projects/${project.id}`, { settings: { reviewRoom: 'dismissed' } }))) !== undefined) await reload();
          }}
        >
          לא צריך
        </button>
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}
