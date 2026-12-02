/**
 * חדר תיקונים (כמו החדרים של סופיה וקבע לי תור): הסרטון בראש הדף ונשאר בעין בגלילה, אחריו הערות כלליות,
 * ואז כרטיס לכל שוט (תמונה, קריינות, קפיצה לזמן) עם הערה לפי שוט / פריים / קריינות / טקסט על המסך.
 * ההערות נשמרות לכל גרסה, ובלחיצה נשלחות לסבב התיקונים.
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
interface Room {
  offer: boolean;
  versions: Array<{ id: string; number: number; createdAt: string; durationSec: number | null; status: string; note: string }>;
  shots: RoomShot[];
  notes: Note[];
  openRevision: number | null;
}

const fmtSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const thumb = (s: RoomShot) => (s.frameMediaId ? `/api/media/${s.frameMediaId}/file` : s.previewAssetId ? assetUrl(s.previewAssetId) : null);

export function ReviewTab({ detail, reload }: TabProps) {
  const { project } = detail;
  const room = useApi<Room>(`/api/projects/${project.id}/review`);
  const act = useAction();
  const video = useRef<HTMLVideoElement>(null);
  const [vid, setVid] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const [sent, setSent] = useState<string | null>(null);
  const r = room.data;
  const version = r?.versions.find((v) => v.id === vid) ?? r?.versions[0] ?? null;

  useEffect(() => {
    setNow(0);
  }, [version?.id]);

  const timed = !!r && r.shots.some((s) => s.durationSec > 0);
  const activeShot = useMemo(() => {
    if (!r || !timed) return null;
    return r.shots.find((s) => now >= s.startSec && now < s.startSec + (s.durationSec || 0)) ?? null;
  }, [r, now, timed]);

  if (room.loading && !r) return <Loading />;
  if (room.error && !r) return <ErrorBox error={room.error} onRetry={room.reload} />;
  if (!r) return null;

  // הערות של הגרסה הזו, והערות שנכתבו בלי גרסה
  const notes = r.notes.filter((n) => !version || !n.mediaId || n.mediaId === version.id);
  const pending = r.notes.filter((n) => !n.revisionId && !n.done);

  const refresh = async () => {
    await room.reload();
    await reload();
  };
  const add = async (body: { shotId?: string | null; kind: Kind; text: string; atSec?: number | null }) => {
    const ok = await act.run(() => api.post(`/api/projects/${project.id}/review/notes`, { ...body, mediaId: version?.id ?? null }));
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
  const seek = (sec: number) => {
    if (!video.current) return;
    video.current.currentTime = sec;
    void video.current.play().catch(() => undefined);
  };
  const send = async () => {
    const res = await act.run(() => api.post<{ round: { number: number }; sent: number }>(`/api/projects/${project.id}/review/send`));
    if (res) {
      setSent(`${res.sent} הערות נשלחו לסבב תיקונים ${res.round.number}`);
      await refresh();
    }
  };

  return (
    <div className="review-room stack">
      <div className="row between wrap gap-s">
        <h2>
          🎬 חדר תיקונים · {project.clientName || project.name}
        </h2>
        {r.versions.length > 1 && (
          <select value={version?.id ?? ''} onChange={(e) => setVid(e.target.value)} aria-label="גרסה">
            {r.versions.map((v) => (
              <option key={v.id} value={v.id}>
                גרסה {v.number} · {fmtDate(v.createdAt)}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* הסרטון בראש הדף, דביק בגלילה */}
      <div className="rr-player card">
        {version ? (
          <>
            <video
              ref={video}
              key={version.id}
              src={`/api/media/${version.id}/file`}
              controls
              playsInline
              preload="metadata"
              onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)}
            />
            <div className="row between wrap gap-s small">
              <span>
                גרסה {version.number}
                {activeShot ? ` · שוט ${activeShot.number}` : ''} · {fmtSec(now)}
              </span>
              <label className="btn btn-sm btn-ghost rr-upload">
                <Icon n="upload" /> גרסה חדשה
                <input type="file" accept="video/*" hidden disabled={act.busy} onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
              </label>
            </div>
          </>
        ) : (
          <div className="stack">
            <p className="muted">עוד אין גרסה של הסרטון במערכת. העלה את הגרסה (MP4, עדיף עותק 720p לטלפון) ואפשר להתחיל להעיר.</p>
            <label className="btn btn-primary rr-upload">
              <Icon n="upload" /> העלה גרסה
              <input type="file" accept="video/*" hidden disabled={act.busy} onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
            </label>
          </div>
        )}
      </div>

      <InlineError error={act.error} onClose={act.clearError} />
      {sent && (
        <div className="card row between wrap gap-s">
          <span>✅ {sent}</span>
          <Link to={`/projects/${project.id}/overview`}>לסבב התיקונים</Link>
        </div>
      )}

      <section className="card stack">
        <div className="row between wrap gap-s">
          <h3>הערות כלליות</h3>
          <button className="btn btn-sm btn-primary" disabled={act.busy || !pending.length} onClick={() => void send()}>
            <Icon n="send" /> שלח {pending.length || ''} הערות לסבב תיקונים{r.openRevision ? ` ${r.openRevision}` : ''}
          </button>
        </div>
        <NoteForm
          kinds={['general', 'frame', 'vo', 'text']}
          busy={act.busy}
          now={version ? now : null}
          placeholder="הערה על כל הסרטון (קצב, מוזיקה, כרטיס סיום…)"
          onAdd={(kind, text, atSec) => add({ kind, text, atSec, shotId: kind === 'frame' ? activeShot?.id ?? null : null })}
        />
        <NoteList notes={notes.filter((n) => !n.shotId)} busy={act.busy} onSeek={version ? seek : undefined} onChanged={refresh} run={act.run} />
      </section>

      {r.shots.length > 0 && (
        <section className="stack">
          <h3>שוטים ({r.shots.length})</h3>
          {r.shots.map((s) => {
            const img = thumb(s);
            const mine = notes.filter((n) => n.shotId === s.id);
            return (
              <div key={s.id} className={`card rr-shot ${activeShot?.id === s.id ? 'rr-active' : ''}`}>
                <div className="rr-shot-head">
                  {img ? <img src={thumbUrl(img)} alt={`שוט ${s.number}`} loading="lazy" /> : <div className="rr-noimg">{s.number}</div>}
                  <div className="stack-s grow">
                    <div className="row between wrap gap-s">
                      <strong>
                        שוט {s.number}
                        {timed && (
                          <span className="muted small">
                            {' '}
                            · {fmtSec(s.startSec)}–{fmtSec(s.startSec + s.durationSec)}
                          </span>
                        )}
                      </strong>
                      {timed && version && (
                        <button className="btn btn-sm btn-ghost" onClick={() => seek(s.startSec)}>
                          <Icon n="play" /> נגן
                        </button>
                      )}
                    </div>
                    {s.narration && <div className="small">🎙 {s.narration}</div>}
                    {s.action && <div className="small muted">{s.action}</div>}
                  </div>
                </div>
                <NoteList notes={mine} busy={act.busy} onSeek={version ? seek : undefined} onChanged={refresh} run={act.run} />
                <NoteForm
                  kinds={['shot', 'frame', 'vo', 'text']}
                  busy={act.busy}
                  now={version ? now : null}
                  placeholder={`הערה על שוט ${s.number}`}
                  onAdd={(kind, text, atSec) => add({ shotId: s.id, kind, text, atSec })}
                />
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

function NoteForm({
  kinds,
  busy,
  now,
  placeholder,
  onAdd,
}: {
  kinds: Kind[];
  busy: boolean;
  now: number | null;
  placeholder: string;
  onAdd: (kind: Kind, text: string, atSec: number | null) => Promise<boolean>;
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
        {kind === 'frame' && now != null && <span className="small muted">בזמן {fmtSec(now)} (עצור את הסרטון על הפריים)</span>}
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
        <strong>🎬 יש גרסה של הסרטון — לעבוד בחדר תיקונים?</strong>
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
