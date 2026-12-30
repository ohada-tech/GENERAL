/**
 * תור ההחלטות: מסך מלא אחד שעובר על כל מה שמחכה לאוהד — תוצר גדול במרכז, הערה בצד, סרט שוטים למטה.
 * אישור נשלח אחרי כמה שניות שבהן אפשר לבטל. מה שמתחיל יצירה או נוגע בלקוח לא מאושר מכאן, רק נפתח במסך שלו.
 */
import { SCRIPT_STATUS_LABELS, STAGE_BY_KEY, stageHome, type DashboardData, type Media, type ScriptVersion, type Shot, type StageKey } from '@apos/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { coverSrc, hueOf } from '../components/ProjectHero';
import { Loading } from '../components/ui';
import { api, assetUrl, prefetch, thumbUrl, useApi } from '../lib/api';
import { decisionGroups, type Decision } from '../lib/decisions';
import type { ProjectDetail } from './ProjectPage';

interface Take {
  id: string;
  version: number;
  status: string;
}
interface Qa {
  verdict: 'pass' | 'fail' | 'unsure';
  note?: string;
}
interface Board {
  storyboard: { id: string; status: string; version: number } | null;
  shots: Shot[];
  frames?: Record<string, { mediaId: string; assetId?: string | null; status: string; outdated?: boolean; qa?: Qa | null }>;
  qaRunning?: string[];
  frameTakes?: Record<string, Take[]>;
  clipTakes?: Record<string, Take[]>;
  fixing?: string[];
  revisionHandled?: string[];
  imageQueued?: Record<string, 'queued' | 'running'>;
  previewOutdated?: string[];
}
interface Production {
  stages: Array<{ stage: StageKey; items: Array<{ kind: string; shotId: string | null; label: string; media: Media | null }> }>;
}

type Item =
  | { id: string; type: 'script'; title: string; script: ScriptVersion }
  | { id: string; type: 'shot'; title: string; shot: Shot; src?: string; prev?: string; qa?: Qa | 'running'; state: 'open' | 'busy' | 'done' }
  | { id: string; type: 'media'; title: string; media: Media; shot?: Shot; prev?: string; qa?: Qa | 'running'; stage: StageKey; state: 'open' | 'busy' | 'done' }
  | { id: string; type: 'open'; title: string; what: string; to: string };

type Mark = 'approved' | 'sent' | 'skipped';
const UNDO_MS = 6000;
/** תמונות והסרטון הסופי הם לא שלבים, ולכן יש להם שם משלהם */
const STAGE_WORK: Record<string, string> = { images: 'תמונות השוטים', editing: 'הסרטון הסופי' };
const mediaUrl = (id: string) => `/api/media/${id}/file?v=${id}`;

/** אישורים שמחכים לחלון הביטול. סגירת המסך או הדף שולחת אותם מיד, כדי שאישור לא ילך לאיבוד */
function useDelayedApprovals(onError: (id: string, msg: string) => void, onSent: () => void) {
  const pending = useRef(new Map<string, { url: string; timer: number }>());
  const cb = useRef({ onError, onSent });
  cb.current = { onError, onSent };
  const fire = useCallback((id: string) => {
    const p = pending.current.get(id);
    if (!p) return;
    window.clearTimeout(p.timer);
    pending.current.delete(id);
    void api
      .post(p.url, {})
      .then(() => cb.current.onSent())
      .catch((e) => cb.current.onError(id, e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => {
    const flush = () => {
      for (const [id, p] of pending.current) {
        window.clearTimeout(p.timer);
        pending.current.delete(id);
        void fetch(p.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin', keepalive: true }).catch(() => undefined);
      }
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);
  return {
    add: (id: string, url: string) => pending.current.set(id, { url, timer: window.setTimeout(() => fire(id), UNDO_MS) }),
    cancel: (id: string) => {
      const p = pending.current.get(id);
      if (!p) return false;
      window.clearTimeout(p.timer);
      pending.current.delete(id);
      return true;
    },
  };
}

function itemsOf(pid: string, actions: Decision[], board: Board | null, scripts: ScriptVersion[] | null, prod: Production | null, whole: boolean): Item[] {
  const out: Item[] = [];
  const shots = board?.shots ?? [];
  const shotBy = new Map(shots.map((s) => [s.id, s]));
  const checking = new Set(board?.qaRunning ?? []);
  const qaOf = (id: string | undefined, qa: unknown) => (id && checking.has(id) ? ('running' as const) : ((qa as Qa | null | undefined) ?? undefined));
  const wantBoard = whole || actions.some((a) => a.stage === 'storyboard' && a.kind === 'approval');
  for (const a of actions) {
    if (a.stage === 'script' && a.kind === 'approval' && a.label.startsWith('בדוק')) {
      const v = scripts?.[0];
      if (v && (v.status === 'draft' || v.status === 'changes_requested')) out.push({ id: v.id, type: 'script', title: `תסריט v${v.label}`, script: v });
    }
  }
  if (wantBoard && board?.storyboard?.status === 'draft') {
    const handled = new Set(board.revisionHandled ?? []);
    for (const s of shots) {
      const f = board.frames?.[s.id];
      const takes = (board.frameTakes?.[s.id] ?? []).filter((t) => t.status !== 'failed' && t.status !== 'generating');
      const at = takes.findIndex((t) => t.id === f?.mediaId);
      const busy = !!board.imageQueued?.[s.id] || (board.fixing ?? []).includes(s.id);
      out.push({
        id: s.id,
        type: 'shot',
        title: `שוט ${s.number}`,
        shot: s,
        src: f ? mediaUrl(f.mediaId) : s.previewAssetId ? assetUrl(s.previewAssetId) : undefined,
        prev: at > 0 ? mediaUrl(takes[at - 1].id) : undefined,
        qa: qaOf(f?.mediaId, f?.qa),
        state: busy ? 'busy' : s.approval === 'approved' ? 'done' : s.approval === 'needs_revision' && !handled.has(s.id) ? 'busy' : 'open',
      });
    }
    if (shots.length)
      out.push({ id: `${pid}:board`, type: 'open', title: 'אישור הסטורי בורד', what: 'האישור הסופי יכול להתחיל יצירת תמונות, ולכן הוא נעשה במסך הסטורי בורד, עם העלות מול העיניים.', to: `/projects/${pid}/storyboard` });
  }
  for (const st of prod?.stages ?? []) {
    if (!actions.some((a) => a.stage === st.stage && a.kind === 'approval') || st.stage === 'delivery') continue;
    const ready = st.items.filter((i) => i.media && (i.media.status === 'ready' || i.media.status === 'approved'));
    if (!ready.some((i) => i.media!.status === 'ready')) continue;
    for (const i of ready) {
      const shot = i.shotId ? shotBy.get(i.shotId) : undefined;
      const takes = (i.kind === 'frame' ? board?.frameTakes : board?.clipTakes)?.[i.shotId ?? ''] ?? [];
      const at = takes.findIndex((t) => t.id === i.media!.id);
      out.push({ id: i.media!.id, type: 'media', title: i.label || STAGE_BY_KEY[st.stage].label, media: i.media!, shot, stage: st.stage, qa: qaOf(i.media!.id, (i.media!.params as { qa?: unknown } | undefined)?.qa), prev: at > 0 && takes[at - 1].status !== 'failed' ? mediaUrl(takes[at - 1].id) : undefined, state: i.media!.status === 'approved' ? 'done' : 'open' });
    }
    out.push({ id: `${pid}:${st.stage}`, type: 'open', title: `אישור ${STAGE_WORK[st.stage] ?? STAGE_BY_KEY[st.stage].label}`, what: 'אישור השלב יכול להפעיל את השלב הבא, ולכן הוא נעשה במסך שלו.', to: `/projects/${pid}/${stageHome(st.stage)}` });
  }
  const covered = new Set(out.map((i) => (i.type === 'script' ? 'script' : i.type === 'media' ? i.stage : i.type === 'shot' ? 'storyboard' : '')));
  for (const a of actions) if (!covered.has(a.stage)) out.push({ id: `${pid}:${a.stage}:${a.label}`, type: 'open', title: a.label, what: a.kind === 'fix' ? 'זה צריך טיפול במסך של השלב.' : 'זה נפתח במסך של השלב.', to: `/projects/${pid}/${a.tab}` });
  return out;
}

export function ReviewQueue() {
  const { id: only } = useParams();
  const navigate = useNavigate();
  const dash = useApi<DashboardData>('/api/dashboard', { pollMs: 15000 });
  // התור קפוא מרגע הכניסה: רענון ברקע לא מזיז את מה שמסתכלים עליו
  const [order, setOrder] = useState<string[] | null>(null);
  const groups = useMemo(() => new Map(decisionGroups(dash.data).map((g) => [g.project.id, g])), [dash.data]);
  useEffect(() => {
    if (order || !dash.data) return;
    setOrder(only ? [only] : [...groups.keys()]);
  }, [order, dash.data, groups, only]);
  const [gi, setGi] = useState(0);
  const pid = order?.[gi];
  const exit = useCallback(() => (only ? navigate(`/projects/${only}/storyboard`) : navigate('/')), [navigate, only]);
  if (!order) return dash.error && !dash.data ? <div className="rq-empty"><p>{dash.error}</p><button className="btn" onClick={() => void dash.reload()}>נסה שוב</button></div> : <Loading />;
  if (!pid)
    return (
      <div className="rq-empty">
        <div className="rq-empty-mark"><Icon n="check" holo size={44} /></div>
        <h1>{order.length ? 'סיימת את התור' : 'אין החלטות פתוחות'}</h1>
        <p>{order.length ? 'כל מה שחיכה לך טופל. מה שנשלח לתיקון יחזור לכאן כשיהיה מוכן.' : 'כשמשהו יחכה לאישור שלך הוא יופיע כאן.'}</p>
        <Link className="btn btn-primary" to="/">למסך היום</Link>
      </div>
    );
  return (
    <ProjectReview
      key={pid}
      pid={pid}
      whole={!!only}
      actions={groups.get(pid)?.actions ?? []}
      dash={dash.data!}
      order={order}
      at={gi}
      onGroup={setGi}
      onExit={exit}
    />
  );
}

function ProjectReview({ pid, whole, actions: liveActions, dash, order, at, onGroup, onExit }: { pid: string; whole: boolean; actions: Decision[]; dash: DashboardData; order: string[]; at: number; onGroup: (i: number) => void; onExit: () => void }) {
  // הפעולות כפי שהיו בכניסה: אישור של פריט לא מעלים אותו באמצע
  const [actions] = useState(liveActions);
  const has = (st: string) => actions.some((a) => a.stage === st);
  const needBoard = whole || has('storyboard') || has('images') || has('animation');
  const needProd = (['images', 'animation', 'audio', 'editing'] as const).some(has);
  const summary = dash.projects.find((p) => p.id === pid);
  const detail = useApi<ProjectDetail>(`/api/projects/${pid}`, { pollMs: 20000 });
  const board = useApi<Board>(needBoard ? `/api/projects/${pid}/storyboard` : null, { pollMs: 5000 });
  const scripts = useApi<{ versions: ScriptVersion[] }>(has('script') ? `/api/projects/${pid}/scripts` : null, { pollMs: 15000 });
  const prod = useApi<Production>(needProd ? `/api/projects/${pid}/production` : null, { pollMs: 8000 });
  const loading = (needBoard && !board.data && !board.error) || (has('script') && !scripts.data && !scripts.error) || (needProd && !prod.data && !prod.error);
  const failed = board.error && !board.data ? board.error : scripts.error && !scripts.data ? scripts.error : prod.error && !prod.data ? prod.error : null;

  const items = useMemo(
    () => (loading ? [] : itemsOf(pid, actions, board.data, scripts.data?.versions ?? null, prod.data, whole)),
    [loading, pid, actions, board.data, scripts.data, prod.data, whole],
  );
  const [curId, setCurId] = useState<string | null>(null);
  const [marks, setMarks] = useState<Record<string, Mark>>({});
  const [toast, setToast] = useState<{ id: string; text: string; bad?: boolean } | null>(null);
  const [zoom, setZoom] = useState(false);
  const [before, setBefore] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [confirmPaid, setConfirmPaid] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const strip = useRef<HTMLDivElement>(null);

  const isOpen = useCallback((i: Item) => !marks[i.id] && (i.type === 'script' || i.type === 'open' || i.state === 'open'), [marks]);
  const first = items.find(isOpen) ?? items[0];
  const cur = items.find((i) => i.id === curId) ?? first;
  const idx = cur ? items.indexOf(cur) : -1;
  useEffect(() => {
    if (!curId && first) setCurId(first.id);
  }, [curId, first]);
  useEffect(() => {
    setBefore(false);
    setConfirmPaid(false);
    strip.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    for (const n of [items[idx + 1], items[idx + 2]]) {
      const src = n?.type === 'shot' ? n.src : n?.type === 'media' && n.media.kind === 'frame' ? mediaUrl(n.media.id) : undefined;
      if (src) new Image().src = thumbUrl(src, 1280);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.id]);
  useEffect(() => {
    const next = order[at + 1];
    if (next) prefetch(`/api/projects/${next}`);
  }, [order, at]);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), toast.bad ? 9000 : UNDO_MS);
    return () => window.clearTimeout(t);
  }, [toast]);

  const unmark = (id: string) => setMarks(({ [id]: _drop, ...rest }) => rest);
  // תיקון שחזר תוך כדי הסקירה: הפריט נפתח שוב עם הגרסה החדשה
  const ran = useRef(new Set<string>());
  useEffect(() => {
    for (const i of items) {
      if (marks[i.id] !== 'sent' || (i.type !== 'shot' && i.type !== 'media')) continue;
      if (i.state === 'busy') ran.current.add(i.id);
      else if (ran.current.delete(i.id)) unmark(i.id);
    }
  }, [items, marks]);
  const reloadAll = () => {
    if (needBoard) void board.reload();
    if (needProd) void prod.reload();
  };
  const approvals = useDelayedApprovals((id, msg) => {
    unmark(id);
    setCurId(id);
    setToast({ id, text: `האישור לא נשמר: ${msg}`, bad: true });
  }, reloadAll);

  const goNext = (from: Item, m: Record<string, Mark>) => {
    const open = (i: Item) => !m[i.id] && (i.type === 'script' || i.type === 'open' || i.state === 'open');
    const i = items.indexOf(from);
    const n = items.slice(i + 1).find(open) ?? items.slice(0, i).find(open);
    if (n) setCurId(n.id);
    else onGroup(at + 1);
  };
  const mark = (i: Item, how: Mark) => {
    const m = { ...marks, [i.id]: how };
    setMarks(m);
    goNext(i, m);
  };
  const step = (d: 1 | -1) => {
    const n = items[idx + d];
    if (n) setCurId(n.id);
  };
  const approve = () => {
    if (!cur || cur.type === 'open') return;
    if (marks[cur.id] === 'approved' || (cur.type !== 'script' && cur.state === 'done')) return step(1);
    if (cur.type !== 'script' && cur.state === 'busy') return setToast({ id: cur.id, text: 'התיקון עוד רץ. הפריט יחזור כשתהיה גרסה חדשה', bad: true });
    const url = cur.type === 'script' ? `/api/scripts/${cur.script.id}/approve-internal` : cur.type === 'shot' ? `/api/shots/${cur.shot.id}/approve` : `/api/media/${cur.media.id}/approve`;
    approvals.add(cur.id, url);
    setToast({ id: cur.id, text: `${cur.title} אושר` });
    mark(cur, 'approved');
  };
  const undo = () => {
    if (!toast || toast.bad) return;
    if (approvals.cancel(toast.id)) {
      unmark(toast.id);
      setCurId(toast.id);
      setToast(null);
    }
  };

  const s = detail.data?.project.settings;
  /** תיקון שמפעיל יצירה בתשלום: הלחיצה הראשונה מציגה את זה, והשנייה שולחת */
  const paid = !!s && cur?.type !== 'script' && (s.generator !== 'higgsfield' || s.hfRoute === 'credits');
  const note = cur ? (notes[cur.id] ?? '') : '';
  const send = async () => {
    if (!cur || cur.type === 'open' || !note.trim() || sending) return;
    // עד שההגדרות נטענו לא ידוע אם התיקון בתשלום
    if (cur.type !== 'script' && !s) return setToast({ id: cur.id, text: 'עוד רגע, הפרויקט נטען', bad: true });
    if (paid && !confirmPaid) return setConfirmPaid(true);
    setSending(true);
    try {
      approvals.cancel(cur.id);
      if (cur.type === 'script') await api.post(`/api/scripts/${cur.script.id}/improve`, { by: 'openai', note: note.trim() });
      else if (cur.type === 'shot') await api.post(`/api/shots/${cur.shot.id}/request-revision`, { note: note.trim() });
      else await api.post(`/api/media/${cur.media.id}/fix`, { feedback: note.trim() });
      setNotes((n) => ({ ...n, [cur.id]: '' }));
      setToast({ id: '', text: cur.type === 'script' ? 'התיקון נשלח ל-ChatGPT' : 'התיקון נשלח ורץ ברקע' });
      noteRef.current?.blur();
      mark(cur, 'sent');
      reloadAll();
    } catch (e) {
      setToast({ id: cur.id, text: `התיקון לא נשלח: ${e instanceof Error ? e.message : String(e)}`, bad: true });
    } finally {
      setSending(false);
      setConfirmPaid(false);
    }
  };

  const keys = useRef({ approve, undo, step, onExit, cur, idx, mark, prev: false });
  keys.current = { approve, undo, step, onExit, cur, idx, mark, prev: !!(cur && (cur.type === 'shot' || cur.type === 'media') && cur.prev) };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const k = keys.current;
      const t = e.target as HTMLElement;
      const typing = t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
      if (e.key === 'Escape') {
        if (document.querySelector('.cmdk')) return;
        if (typing) return t.blur();
        return setZoom((z) => (z ? false : (k.onExit(), false)));
      }
      if (typing || document.querySelector('.cmdk')) return;
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') return e.preventDefault(), k.undo();
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // לפי המקש הפיזי, כדי שיעבוד גם כשהמקלדת בעברית
      const run: Record<string, () => void> = {
        KeyA: () => !e.repeat && k.approve(),
        KeyR: () => noteRef.current?.focus(),
        KeyF: () => setZoom((z) => !z),
        KeyD: () => k.prev && setBefore(true),
        ArrowLeft: () => k.step(1),
        ArrowRight: () => k.step(-1),
        Space: () => !e.repeat && k.cur && k.mark(k.cur, 'skipped'),
      };
      const f = run[e.code];
      if (!f) return;
      e.preventDefault();
      f();
    };
    const up = (e: KeyboardEvent) => e.code === 'KeyD' && setBefore(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  const total = items.filter((i) => i.type !== 'open').length;
  const done = items.filter((i) => i.type !== 'open' && (marks[i.id] === 'approved' || marks[i.id] === 'sent' || (i.type !== 'script' && i.state === 'done' && !marks[i.id]))).length;
  const ar = (detail.data?.project.brief.aspectRatio || '9:16').replace(':', ' / ');
  const cover = coverSrc(summary?.cover);
  const thumbs = items.length > 1;

  return (
    <div className={`rq ${zoom ? 'rq-zoom' : ''}`} style={{ '--ar': ar, '--h1': hueOf(pid) } as React.CSSProperties}>
      <header className="rq-top">
        <button className="btn btn-ghost btn-sm" onClick={onExit} title="חזרה (Esc)"><Icon n="external" /> יציאה</button>
        <div className="rq-proj">
          <span className="rq-cover">{cover && <img src={thumbUrl(cover)} alt="" />}</span>
          <Link to={`/projects/${pid}`} className="rq-name">{detail.data?.project.name ?? summary?.name}</Link>
          {total > 0 && <span className="rq-count">{done}/{total}</span>}
        </div>
        <div className="rq-groups">
          {order.length > 1 && (
            <>
              <button className="btn btn-ghost btn-sm" disabled={at === 0} onClick={() => onGroup(at - 1)}><Icon n="arrowRight" /> הקודם</button>
              <span className="small muted">פרויקט {at + 1} מתוך {order.length}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => onGroup(at + 1)}>{at + 1 < order.length ? <>הפרויקט הבא <Icon n="arrowLeft" /></> : <>סיום <Icon n="arrowLeft" /></>}</button>
            </>
          )}
        </div>
        <i className="rq-bar" style={{ transform: `scaleX(${total ? done / total : 0})` }} />
      </header>

      {loading ? (
        <Loading />
      ) : failed ? (
        <div className="rq-empty"><p>{failed}</p><button className="btn" onClick={() => (void board.reload(), void scripts.reload(), void prod.reload())}>נסה שוב</button></div>
      ) : !cur ? (
        <div className="rq-empty">
          <div className="rq-empty-mark"><Icon n="check" holo size={44} /></div>
          <h1>אין כאן מה לאשר</h1>
          <p>{whole ? 'הסטורי בורד סגור או שעוד אין בו שוטים.' : 'הפרויקט הזה כבר טופל.'}</p>
          <button className="btn btn-primary" onClick={() => (at + 1 < order.length ? onGroup(at + 1) : onExit())}>{at + 1 < order.length ? 'לפרויקט הבא' : 'חזרה'}</button>
        </div>
      ) : (
        <div className="rq-body">
          <section className="rq-stage" aria-label={cur.title}>
            <button className="rq-nav is-prev" disabled={idx <= 0} onClick={() => step(-1)} aria-label="הקודם"><Icon n="arrowRight" /></button>
            <Stage item={cur} before={before} onZoom={() => setZoom((z) => !z)} pid={pid} />
            <button className="rq-nav is-next" disabled={idx >= items.length - 1} onClick={() => step(1)} aria-label="הבא"><Icon n="arrowLeft" /></button>
          </section>

          <aside className="rq-side">
            <Info item={cur} mark={marks[cur.id]} />
            {(cur.type === 'shot' || cur.type === 'media') && cur.qa && !marks[cur.id] && (
              <QaLine
                qa={cur.qa}
                onUse={(text) => {
                  setConfirmPaid(false);
                  setNotes((n) => ({ ...n, [cur.id]: n[cur.id]?.trim() ? `${n[cur.id].trim()}\n${text}` : text }));
                  noteRef.current?.focus();
                }}
              />
            )}
            {cur.type === 'open' ? (
              <Link className="btn btn-primary rq-approve" to={cur.to}>פתח את המסך <Icon n="arrowLeft" /></Link>
            ) : (
              <>
                <div className="rq-note">
                  <label htmlFor="rq-note">מה לתקן?</label>
                  <textarea
                    id="rq-note"
                    ref={noteRef}
                    rows={4}
                    value={note}
                    placeholder={cur.type === 'script' ? 'ההערה עוברת ל-ChatGPT, והוא כותב גרסה חדשה' : 'Enter שולח ועובר הלאה'}
                    onChange={(e) => {
                      setConfirmPaid(false);
                      setNotes((n) => ({ ...n, [cur.id]: e.target.value }));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (!e.repeat) void send();
                      }
                    }}
                  />
                  {confirmPaid && <div className="small warn-text">התיקון יפעיל יצירה בתשלום. לחיצה נוספת שולחת.</div>}
                  <button className={`btn ${note.trim() ? 'rq-send' : ''}`} disabled={!note.trim() || sending} onClick={() => void send()}>
                    {sending ? 'שולח…' : confirmPaid ? 'כן, שלח בתשלום' : 'שלח תיקון'}
                  </button>
                </div>
                <div className="rq-actions">
                  <button className="btn btn-ghost" onClick={() => mark(cur, 'skipped')}>דלג <kbd>רווח</kbd></button>
                  <button className="btn btn-primary rq-approve" onClick={approve} disabled={cur.type !== 'script' && cur.state === 'busy'}>
                    <Icon n="check" /> {cur.type !== 'script' && cur.state === 'done' ? 'מאושר, הלאה' : 'אשר'} <kbd>A</kbd>
                  </button>
                </div>
              </>
            )}
            <div className="rq-keys">
              <span><kbd>←</kbd><kbd>→</kbd> מעבר</span>
              <span><kbd>R</kbd> הערה</span>
              <span><kbd>F</kbd> הגדלה</span>
              {(cur.type === 'shot' || cur.type === 'media') && cur.prev && <span><kbd>D</kbd> להחזיק לגרסה הקודמת</span>}
            </div>
          </aside>
        </div>
      )}

      {thumbs && !loading && (
        <div className="rq-strip" ref={strip} aria-label="כל הפריטים">
          {items.map((i) => {
            const src = i.type === 'shot' ? i.src : i.type === 'media' && i.media.kind === 'frame' ? mediaUrl(i.media.id) : i.type === 'media' && i.shot ? board.data?.frames?.[i.shot.id] && mediaUrl(board.data.frames[i.shot.id].mediaId) : undefined;
            const failed = (i.type === 'shot' || i.type === 'media') && i.state === 'open' && typeof i.qa === 'object' && i.qa.verdict === 'fail';
            const st = marks[i.id] ?? (i.type === 'shot' || i.type === 'media' ? (i.state === 'done' ? 'approved' : i.state === 'busy' ? 'sent' : '') : '');
            return (
              <button key={i.id} className={`rq-thumb ${i.type === 'open' ? 'is-open' : ''} ${st ? `is-${st}` : failed ? 'is-failed' : ''}`} aria-current={i.id === cur?.id} onClick={() => setCurId(i.id)} title={i.title}>
                {src ? <img src={thumbUrl(src)} alt="" loading="lazy" /> : <span className="rq-thumb-txt">{i.type === 'open' ? <><Icon n="arrowLeft" /></> : i.title}</span>}
                <b>{i.type === 'shot' ? i.shot.number : i.type === 'media' && i.shot ? i.shot.number : ''}</b>
              </button>
            );
          })}
        </div>
      )}

      <div className={`rq-toast ${toast ? 'on' : ''} ${toast?.bad ? 'is-bad' : ''}`} role="status">
        {toast && (
          <>
            <span>{toast.text}</span>
            {!toast.bad && toast.id && <button className="btn-link" onClick={undo}>בטל <kbd>Ctrl Z</kbd></button>}
          </>
        )}
      </div>
    </div>
  );
}

function Stage({ item, before, onZoom, pid }: { item: Item; before: boolean; onZoom: () => void; pid: string }) {
  if (item.type === 'open')
    return (
      <div className="rq-openbox">
        <Icon n="external" holo size={34} />
        <h2>{item.title}</h2>
        <p>{item.what}</p>
      </div>
    );
  if (item.type === 'script')
    return (
      <div className="rq-script">
        <h2>{item.script.content.title}</h2>
        {item.script.content.logline && <p className="logline">{item.script.content.logline}</p>}
        <ol>
          {item.script.content.scenes.map((sc, i) => (
            <li key={i}>
              <div className="rq-vo">{sc.narration || <span className="muted">בלי קריינות</span>}</div>
              {sc.onScreenText && <div className="small muted">על המסך: {sc.onScreenText}</div>}
              {sc.visualAction && <div className="rq-visual">{sc.visualAction}</div>}
            </li>
          ))}
        </ol>
        <Link className="small" to={`/projects/${pid}/script`}>לתסריט המלא, כולל QA והשוואת גרסאות <Icon n="arrowLeft" /></Link>
      </div>
    );
  const kind = item.type === 'media' ? item.media.kind : 'frame';
  const src = item.type === 'shot' ? item.src : mediaUrl(item.media.id);
  const shown = before && item.prev ? item.prev : src;
  return (
    <div className={`rq-media ${before && item.prev ? 'is-before' : ''}`}>
      {!shown ? (
        <div className="rq-noimg">עוד אין תמונה לשוט הזה</div>
      ) : kind === 'voiceover' || kind === 'music' || kind === 'vo_segment' ? (
        <audio key={shown} src={shown} controls autoPlay />
      ) : kind === 'frame' ? (
        <button className="rq-img" onClick={onZoom} aria-label="הגדלה"><img key={shown} src={thumbUrl(shown, 1280)} alt={item.title} /></button>
      ) : (
        <video key={shown} src={shown} controls autoPlay loop muted={kind !== 'final'} playsInline />
      )}
      {before && item.prev && <span className="rq-flag">הגרסה הקודמת</span>}
    </div>
  );
}

const QA_HE = { pass: 'Claude בדק: עבר', fail: 'Claude בדק: נפסל', unsure: 'Claude בדק: לא ודאי' } as const;

/** מה Claude מצא בטייק. לחיצה אחת הופכת את הממצא להערת תיקון שאפשר לערוך */
function QaLine({ qa, onUse }: { qa: Qa | 'running'; onUse: (text: string) => void }) {
  if (qa === 'running') return <div className="rq-qa"><b>Claude בודק את הטייק…</b></div>;
  return (
    <div className={`rq-qa is-${qa.verdict}`}>
      <b>{QA_HE[qa.verdict]}</b>
      {qa.note && <p>{qa.note}</p>}
      {qa.verdict !== 'pass' && qa.note && <button className="btn-link" onClick={() => onUse(qa.note!)}>השתמש כהערת תיקון</button>}
    </div>
  );
}

function Info({ item, mark }: { item: Item; mark?: Mark }) {
  const shot = item.type === 'shot' || item.type === 'media' ? item.shot : undefined;
  const status = mark === 'approved' ? ['ok', 'אושר'] : mark === 'sent' ? ['violet', 'בתיקון'] : mark === 'skipped' ? ['muted', 'דילגת'] : item.type === 'script' ? ['warn', SCRIPT_STATUS_LABELS[item.script.status]] : item.type === 'open' ? null : item.state === 'busy' ? ['violet', 'בתיקון'] : item.state === 'done' ? ['ok', 'מאושר'] : ['warn', 'מחכה לך'];
  return (
    <div className="rq-info">
      <div className="row between gap-s">
        <h2>{item.title}</h2>
        {status && <span className={`rq-st is-${status[0]}`}>{status[1]}</span>}
      </div>
      {item.type === 'script' && item.script.changeNote && <p className="small muted">{item.script.changeNote}</p>}
      {shot && (
        <>
          {shot.narration?.trim() && <p className="rq-vo">{shot.narration.trim()}</p>}
          {shot.action && <p className="rq-visual">{shot.action}</p>}
          <p className="small muted">{[shot.shotType, shot.cameraAngle, shot.durationSec ? `${shot.durationSec} שנ׳` : ''].filter(Boolean).join(' · ')}</p>
          {shot.revisionNote?.trim() && <p className="rq-last"><b>ההערה האחרונה:</b> {shot.revisionNote.trim()}</p>}
        </>
      )}
      {item.type === 'media' && item.media.note && <p className="small muted clamp-2" title={item.media.note}>{item.media.note}</p>}
    </div>
  );
}
