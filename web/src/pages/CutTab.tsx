/**
 * חדר עריכה (כמו החדר שנבנה לרול מרקט): כמה זמן כל שוט מופיע בסרט, ורק זה.
 * הנגן מריץ את הקליפים עצמם עם הקריינות והמוזיקה באותן עוצמות של ההרכבה. מושכים את הגבול בין שני שוטים,
 * אורך הסרט והקריינות לא זזים. "שמור ושלח לרינדור" מרכיב גרסה חדשה בשרת, בלי עלות.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { ErrorBox, InlineError, Loading } from '../components/ui';
import { api, thumbUrl, useAction, useApi } from '../lib/api';
import type { TabProps } from './ProjectPage';
import '../cut-room.css';

interface CutShot {
  id: string;
  number: number;
  narration: string;
  action: string;
  clipId: string | null;
  clipAsset: string | null;
  frameId: string | null;
  frames: number;
  min: number;
  max: number | null;
}
interface CutRoom {
  fps: number;
  missing: string[];
  shots: CutShot[];
  draft: Record<string, number> | null;
  sentAt: string | null;
  voice: { id: string; durationSec: number | null; words: Array<{ text: string; start: number; end: number }> } | null;
  music: { id: string } | null;
  final: { id: string; version: number; status: 'generating' | 'ready' | 'approved' | 'rejected' | 'failed'; error: string | null; own: boolean } | null;
}

const fileOf = (id: string) => `/api/media/${id}/file`;

export function CutTab({ detail }: TabProps) {
  const { project } = detail;
  const { data, error, reload } = useApi<CutRoom>(`/api/projects/${project.id}/cut`, { pollMs: 4000 });
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  if (data.missing.length || !data.shots.length)
    return (
      <section className="card stack">
        <h2>
          <Icon n="scissors" /> חדר עריכה
        </h2>
        <p>החדר נפתח כשלכל שוט בסטורי בורד יש קליפ מאושר. עכשיו חסר:</p>
        <ul className="cut-missing">
          {(data.missing.length ? data.missing : ['אין שוטים בסטורי בורד']).map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
        <div className="row">
          <Link className="btn" to={`/projects/${project.id}/animation`}>
            לעמוד ההנפשה
          </Link>
        </div>
      </section>
    );
  // הסרט השתנה (גרסה נשלחה, קליפ הוחלף): מתחילים מהאורכים החדשים
  const key = data.shots.map((s) => `${s.id}:${s.frames}:${s.clipAsset}:${s.max}`).join('|');
  return <Room key={key} room={data} projectId={project.id} wide={project.brief.aspectRatio === '16:9'} ratio={(project.brief.aspectRatio || '9:16').replace(':', ' / ')} reload={reload} />;
}

function Room({ room, projectId, ratio, wide, reload }: { room: CutRoom; projectId: string; ratio: string; wide: boolean; reload: () => Promise<void> }) {
  const S = room.shots;
  const N = S.length;
  const FPS = room.fps;
  const BASE = useMemo(() => bounds(S.map((s) => s.frames)), [S]);
  const END = BASE[N]!;
  // אחרי השוט האחרון הפריים האחרון מוחזק עד סוף הקריינות, כמו בהרכבה
  const TOTAL = Math.max(END, room.voice?.durationSec ? Math.round((room.voice.durationSec + 0.4) * FPS) : 0);

  const [q, setQ] = useState(() => (room.draft ? bounds(S.map((s) => room.draft![s.id] ?? s.frames)) : BASE));
  const [hist, setHist] = useState<number[][]>([]);
  const [sel, setSel] = useState(0);
  const [cur, setCur] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(1);
  const [edit, setEdit] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const [drag, setDrag] = useState<{ k: number; hit: boolean } | null>(null);
  const act = useAction();

  const qRef = useRef(q);
  const t = useRef(0);
  const curRef = useRef(0);
  const cutAt = useRef(Math.min(1, N - 1));
  const vids = useRef(new Map<number, HTMLVideoElement>());
  const head = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const scaleRef = useRef(1);

  const scale = fit * zoom;
  scaleRef.current = scale;
  const dur = (i: number, a = q) => a[i + 1]! - a[i]!;
  const sec = (f: number) => (f / FPS).toFixed(2);
  const maxOf = (i: number) => S[i]!.max ?? 99999;
  /** עד איפה אפשר להזיז את הגבול k (בין שוט k לשוט k+1) */
  const lim = (k: number, a: number[]): [number, number] => [
    Math.max(a[k - 1]! + S[k - 1]!.min, a[k + 1]! - maxOf(k)),
    Math.min(a[k + 1]! - S[k]!.min, a[k - 1]! + maxOf(k - 1)),
  ];

  /* ---------- קליפים: עותק קל של כל שוט נטען פעם אחת לזיכרון ---------- */
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(0);
  useEffect(() => {
    let live = true;
    const made: string[] = [];
    const jobs = [...S];
    const run = async () => {
      for (let s = jobs.shift(); s && live; s = jobs.shift()) {
        const id = s.clipId!;
        let url = fileOf(id);
        try {
          const r = await fetch(`/api/media/${id}/preview`);
          if (r.ok) {
            const b = URL.createObjectURL(await r.blob());
            made.push(b);
            url = b;
          }
        } catch {
          // בלי עותק קל מנגנים את הקליפ המקורי
        }
        if (!live) break;
        setUrls((u) => ({ ...u, [id]: url }));
        setLoaded((n) => n + 1);
      }
    };
    void Promise.all([run(), run(), run()]);
    return () => {
      live = false;
      made.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [S]);

  /* ---------- סאונד ---------- */
  const buf = useRef<{ voice: AudioBuffer | null; music: AudioBuffer | null }>({ voice: null, music: null });
  const [soundReady, setSoundReady] = useState(false);
  const [soundError, setSoundError] = useState(false);
  const voiceId = room.voice?.id;
  const musicId = room.music?.id;
  useEffect(() => {
    let live = true;
    const load = async (id?: string) => {
      if (!id) return null;
      const r = await fetch(fileOf(id));
      if (!r.ok) throw new Error(String(r.status));
      return new OfflineAudioContext(1, 1, 48000).decodeAudioData(await r.arrayBuffer());
    };
    Promise.all([load(voiceId), load(musicId)])
      .then(([voice, music]) => {
        if (!live) return;
        buf.current = { voice, music };
        setSoundReady(true);
      })
      .catch(() => live && setSoundError(true));
    return () => {
      live = false;
    };
  }, [voiceId, musicId]);

  /* ---------- ציור פריים ---------- */
  const paint = useCallback(
    (f: number, run = false) => {
      const a = qRef.current;
      f = Math.max(0, Math.min(TOTAL - 1, f));
      t.current = f;
      let i = 0;
      while (i < N - 1 && f >= a[i + 1]!) i++;
      if (i !== curRef.current) {
        vids.current.get(curRef.current)?.pause();
        curRef.current = i;
        setCur(i);
      }
      const v = vids.current.get(i);
      if (v && v.readyState >= 1) {
        const inClip = Math.min(f - a[i]!, (S[i]!.max ?? 99999) - 1);
        const at = (inClip + 0.5) / FPS;
        if (run && f < a[N]!) {
          if (v.paused) void v.play().catch(() => undefined);
          if (Math.abs(v.currentTime - at) > 0.12) v.currentTime = at;
        } else {
          if (!v.paused) v.pause();
          if (Math.abs(v.currentTime - at) > 0.4 / FPS) v.currentTime = at;
        }
      }
      if (head.current) head.current.style.left = `${f * scaleRef.current}px`;
      if (clock.current) clock.current.textContent = `${(f / FPS).toFixed(2)} / ${(TOTAL / FPS).toFixed(2)}`;
      const s = scroll.current;
      if (run && s && s.scrollWidth > s.clientWidth) {
        const x = f * scaleRef.current;
        if (x < s.scrollLeft + 10 || x > s.scrollLeft + s.clientWidth - 40) s.scrollLeft = x - 40;
      }
    },
    [FPS, N, S, TOTAL],
  );

  /* ---------- נגן: השעון הוא של הסאונד ---------- */
  const ctx = useRef<AudioContext | null>(null);
  const ply = useRef<{ stop: () => void; lock: boolean } | null>(null);
  const soon = useRef(0);
  const stop = useCallback(() => {
    window.clearTimeout(soon.current);
    ply.current?.stop();
    ply.current = null;
    vids.current.forEach((v) => v.pause());
    setPlaying(false);
  }, []);
  const play = useCallback(
    async (from: number, to = TOTAL, lock = false) => {
      stop();
      const C = (ctx.current ??= new AudioContext());
      const me = { stop: () => undefined as void, lock };
      ply.current = me;
      setPlaying(true);
      if (C.state !== 'running') await C.resume().catch(() => undefined);
      if (ply.current !== me) return;
      const s0 = from / FPS;
      const T0 = C.currentTime + 0.06;
      const len = TOTAL / FPS;
      const nodes: AudioBufferSourceNode[] = [];
      const add = (b: AudioBuffer | null, vol: number, fades: boolean) => {
        if (!b || s0 >= b.duration) return;
        const src = C.createBufferSource();
        const g = C.createGain();
        src.buffer = b;
        src.connect(g).connect(C.destination);
        const at = (x: number) => (fades ? vol * Math.min(1, x / 0.6) * Math.max(0, Math.min(1, (len - x) / 1.5)) : vol);
        g.gain.setValueAtTime(at(s0), T0);
        if (fades) {
          if (s0 < 0.6) g.gain.linearRampToValueAtTime(vol, T0 + 0.6 - s0);
          if (s0 < len - 1.5) g.gain.setValueAtTime(vol, T0 + len - 1.5 - s0);
          if (s0 < len) g.gain.linearRampToValueAtTime(0, T0 + len - s0);
        }
        src.start(T0, s0);
        nodes.push(src);
      };
      // אותן עוצמות כמו בהרכבה בשרת
      add(buf.current.voice, 1, false);
      add(buf.current.music, buf.current.voice ? 0.16 : 0.9, true);
      let raf = 0;
      me.stop = () => {
        cancelAnimationFrame(raf);
        nodes.forEach((n) => {
          try {
            n.stop();
          } catch {
            // כבר נגמר
          }
        });
      };
      const tick = () => {
        if (ply.current !== me) return;
        const f = from + Math.floor((C.currentTime - T0 - (C.outputLatency || 0)) * FPS + 0.02);
        if (f >= to) {
          stop();
          paint(to - 1);
          return;
        }
        paint(Math.max(from, f), f >= from);
        raf = requestAnimationFrame(tick);
      };
      tick();
    },
    [FPS, TOTAL, paint, stop],
  );
  useEffect(
    () => () => {
      stop();
      void ctx.current?.close();
    },
    [stop],
  );
  // השוט שמתנגן מסומן בטיימליין (לא כשבודקים חיתוך: שם השוט שעובדים עליו נשאר)
  useEffect(() => {
    if (ply.current && !ply.current.lock) {
      setSel(cur);
      cutAt.current = cur < N - 1 ? cur + 1 : cur;
    }
  }, [cur, N]);
  // קליפ שנטען עכשיו או שוט שהתחלף: לצייר את הפריים הנוכחי
  useLayoutEffect(() => {
    if (!ply.current) paint(t.current);
  }, [cur, urls, scale, paint]);

  /* ---------- שינוי אורך ---------- */
  const apply = (next: number[]) => {
    qRef.current = next;
    setQ(next);
  };
  const push = (old: number[]) => setHist((h) => [...h.slice(-199), old]);
  /** מזיז גבול בתוך הטווח. מחזיר true כשנעצר בקצה */
  const move = (k: number, f: number) => {
    const a = qRef.current;
    const [lo, hi] = lim(k, a);
    const n = Math.round(Math.max(lo, Math.min(hi, f)));
    if (n !== a[k]) apply(a.map((x, i) => (i === k ? n : x)));
    return f > hi || f < lo;
  };
  const around = () => {
    const x = qRef.current[cutAt.current] ?? 0;
    void play(Math.max(0, x - 42), Math.min(TOTAL, x + 42), true);
  };
  const hear = (ms: number) => {
    window.clearTimeout(soon.current);
    soon.current = window.setTimeout(around, ms);
  };
  const peek = (k: number, s: number) => (s === k ? qRef.current[k]! : qRef.current[k]! - 1);
  const pick = (i: number) => {
    setSel(i);
    setEdit(null);
    cutAt.current = i < N - 1 ? i + 1 : i;
  };
  /** אורך חדש לשוט הנבחר: השוט שאחריו נותן או מקבל את ההפרש (באחרון: השוט שלפניו) */
  const setLen = (n: number) => {
    if (N < 2) return;
    stop();
    const old = qRef.current;
    const k = sel < N - 1 ? sel + 1 : sel;
    move(k, sel < N - 1 ? old[sel]! + n : old[N]! - n);
    cutAt.current = k;
    if (old.join() !== qRef.current.join()) {
      push(old);
      hear(700);
    }
    paint(peek(k, sel));
  };
  const bump = (d: 1 | -1) => {
    const now = dur(sel, qRef.current);
    let n = Math.round(((Math.round((now / FPS) * 10) + d) / 10) * FPS);
    if ((n - now) * d <= 0) n = now + d;
    setLen(n);
  };
  const undo = () => {
    const last = hist[hist.length - 1];
    if (!last) return;
    stop();
    apply(last);
    setHist(hist.slice(0, -1));
    paint(t.current);
  };
  const reset = () => {
    stop();
    push(qRef.current);
    apply(BASE);
    paint(t.current);
  };
  const lengths = (a: number[]) => Object.fromEntries(S.map((s, i) => [s.id, dur(i, a)]));

  /* ---------- שמירה ---------- */
  const lastSaved = useRef(q.join());
  const sending = useRef(false);
  useEffect(() => {
    if (drag || q.join() === lastSaved.current) return;
    const timer = window.setTimeout(async () => {
      if (sending.current) return;
      try {
        await api.put(`/api/projects/${projectId}/cut`, { lengths: lengths(q) });
        lastSaved.current = q.join();
        setSaved('הטיוטה נשמרה');
      } catch (e) {
        setSaved(`לא נשמר: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, 800);
    return () => window.clearTimeout(timer);
  }, [q, drag]);
  const send = async () => {
    stop();
    sending.current = true;
    const r = await act.run(() => api.post(`/api/projects/${projectId}/cut/send`, { lengths: lengths(qRef.current) }));
    sending.current = false;
    if (r) await reload();
  };

  /* ---------- מקלדת ---------- */
  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keys.current = (e) => {
    const el = e.target as HTMLElement;
    if (el.closest?.('input, textarea, select, [contenteditable], [role="dialog"], [role="slider"]')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (ply.current) stop();
      else void play(t.current >= TOTAL - 2 ? 0 : t.current);
    } else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      undo();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      stop();
      paint(t.current + (e.key === 'ArrowRight' ? 1 : -1));
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  /* ---------- טיימליין ---------- */
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => setFit(Math.max(el.clientWidth / TOTAL, (N * 34) / TOTAL));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [TOTAL, N]);
  const wave = useRef<HTMLCanvasElement>(null);
  const width = Math.round(TOTAL * scale);
  useEffect(() => {
    const c = wave.current;
    const v = buf.current.voice;
    if (!c || !v) return;
    const w = Math.min(8000, width);
    c.width = w;
    c.height = 30;
    const g = c.getContext('2d')!;
    g.fillStyle = getComputedStyle(c).color;
    const d = v.getChannelData(0);
    const per = ((TOTAL / FPS) * v.sampleRate) / w;
    for (let x = 0; x < w; x += 3) {
      let m = 0;
      for (let j = Math.floor(x * per), z = Math.min(d.length, Math.floor((x + 3) * per)); j < z; j += 12) m = Math.max(m, Math.abs(d[j]!));
      const y = Math.max(1, m * 28);
      g.fillRect(x, 15 - y / 2, 2, y);
    }
  }, [soundReady, width, TOTAL, FPS]);
  const scrub = (e: React.PointerEvent<HTMLDivElement>) => {
    stop();
    const el = e.currentTarget;
    const go = (x: number) => paint(Math.round((x - el.getBoundingClientRect().left) / scaleRef.current));
    el.setPointerCapture(e.pointerId);
    go(e.clientX);
    el.onpointermove = (v) => go(v.clientX);
    el.onpointerup = el.onpointercancel = () => {
      el.onpointermove = el.onpointerup = el.onpointercancel = null;
      pick(curRef.current);
    };
  };
  const grab = (k: number) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    stop();
    const el = e.currentTarget;
    const old = qRef.current;
    const x0 = e.clientX;
    const s = sel === k ? k : k - 1;
    pick(s);
    cutAt.current = k;
    setDrag({ k, hit: false });
    el.setPointerCapture(e.pointerId);
    el.onpointermove = (v) => {
      const hit = move(k, old[k]! + (v.clientX - x0) / scaleRef.current);
      setDrag((d) => (d && d.hit === hit ? d : { k, hit }));
      paint(peek(k, s));
    };
    el.onpointerup = el.onpointercancel = () => {
      el.onpointermove = el.onpointerup = el.onpointercancel = null;
      setDrag(null);
      if (old[k] !== qRef.current[k]) {
        push(old);
        hear(120);
      }
    };
  };
  const nudge = (k: number) => (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    stop();
    const old = qRef.current;
    pick(k - 1);
    cutAt.current = k;
    move(k, old[k]! + d);
    if (old[k] !== qRef.current[k]) {
      push(old);
      hear(700);
    }
    paint(peek(k, k - 1));
  };

  /* ---------- מה מוצג ---------- */
  const shot = S[sel]!;
  const changes = S.map((s, i) => ({ s, was: s.frames, now: dur(i) })).filter((c) => c.was !== c.now);
  const f = room.final;
  const rendering = f?.status === 'generating';
  const failed = f?.status === 'failed';
  const nb = sel < N - 1 ? sel + 1 : sel - 1;
  let limText = '';
  let canPlus = false;
  let canMinus = false;
  if (N > 1) {
    const k = sel < N - 1 ? sel + 1 : sel;
    const [lo, hi] = lim(k, q);
    const mx = sel < N - 1 ? hi - q[sel]! : q[N]! - lo;
    const mn = sel < N - 1 ? lo - q[sel]! : q[N]! - hi;
    canPlus = dur(sel) < mx;
    canMinus = dur(sel) > mn;
    limText = !canPlus
      ? mx >= maxOf(sel)
        ? 'זה המקסימום: אין יותר חומר בקליפ הזה.'
        : `זה המקסימום: שוט ${S[nb]!.number} כבר הכי קצר שאפשר.`
      : `אפשר עד ${sec(mx)} שניות. מה שמוסיפים כאן יורד משוט ${S[nb]!.number}, ומה שמקצרים עובר אליו.`;
  }
  const commitEdit = () => {
    if (edit === null) return;
    const n = parseFloat(edit.replace(',', '.'));
    setEdit(null);
    if (n > 0 && Math.round(n * FPS) !== dur(sel)) setLen(Math.round(n * FPS));
  };

  return (
    <div className="cut-room">
      <div className="row between wrap gap-s">
        <h2>
          <Icon n="scissors" /> חדר עריכה
        </h2>
        <span className="small muted" role="status">
          {loaded < N ? `טוען שוטים ${loaded}/${N}` : soundError ? 'הסאונד לא נטען. רענן את הדף' : saved}
        </span>
      </div>
      {f && !f.own && !rendering && (
        <div className="cut-note small">
          <Icon n="info" /> הסרט האחרון נערך מחוץ למערכת. הגרסה מכאן תורכב מהקליפים, הקריינות והמוזיקה, בלי הכתוביות והאפקטים שלו.
        </div>
      )}
      <div className={`cut-main${wide ? ' wide' : ''}`}>
        <section className="cut-side">
          <h3>שוט {shot.number}</h3>
          <p className="cut-words">{shot.narration ? `"${shot.narration}"` : shot.action}</p>
          <div className="cut-dur">
            <button className="btn" aria-label="לקצר את השוט" disabled={!canMinus} onClick={() => bump(-1)}>
              −
            </button>
            <input
              inputMode="decimal"
              aria-label="אורך השוט בשניות"
              value={edit ?? sec(dur(sel))}
              onFocus={(e) => {
                stop();
                e.currentTarget.select();
              }}
              onChange={(e) => setEdit(e.target.value)}
              onBlur={commitEdit}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
            <button className="btn" aria-label="להאריך את השוט" disabled={!canPlus} onClick={() => bump(1)}>
              +
            </button>
          </div>
          <p className={`small ${canPlus ? 'muted' : 'cut-warn'}`}>{limText}</p>
        </section>

        <div className="cut-screen" style={{ aspectRatio: ratio }} onClick={() => (playing ? stop() : void play(t.current >= TOTAL - 2 ? 0 : t.current))}>
          {S.map((s, i) => {
            if (Math.abs(i - cur) > 1) return null;
            const url = urls[s.clipId!];
            return (
              <div key={s.id} className="cut-layer" style={{ visibility: i === cur ? 'visible' : 'hidden' }}>
                {s.frameId && <img src={thumbUrl(fileOf(s.frameId))} alt="" />}
                {url && (
                  <video
                    ref={(v) => {
                      if (v) vids.current.set(i, v);
                      else vids.current.delete(i);
                    }}
                    src={url}
                    muted
                    playsInline
                    preload="auto"
                    onLoadedMetadata={() => i === curRef.current && !ply.current && paint(t.current)}
                  />
                )}
              </div>
            );
          })}
        </div>

        <section className="cut-changes">
          {changes.length > 0 && (
            <ul>
              {changes.map((c) => (
                <li key={c.s.id}>
                  <span>שוט {c.s.number}</span>
                  <span dir="ltr">
                    {sec(c.was)} <Icon n="arrowRight" /> <b>{sec(c.now)}</b>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="row gap-s wrap">
            <button className="btn btn-primary" disabled={act.busy || rendering || (!changes.length && !failed)} onClick={() => void send()}>
              <Icon n="send" /> שמור ושלח לרינדור
            </button>
            <button className="btn" disabled={!hist.length} onClick={undo}>
              <Icon n="undo" /> בטל צעד
            </button>
            <button className="btn" disabled={!changes.length} onClick={reset}>
              אפס הכל
            </button>
          </div>
          <InlineError error={act.error} onClose={act.clearError} />
          <p className="small muted">
            {rendering ? (
              <>
                <span className="spinner" /> גרסה {f!.version} ברינדור.
              </>
            ) : failed ? (
              `הרינדור נכשל: ${f!.error ?? ''}. אפשר לשלוח שוב.`
            ) : changes.length ? (
              'עוד לא נשלח לרינדור.'
            ) : room.sentAt && f ? (
              <>
                גרסה {f.version} מוכנה לפי האורכים שקבעת. <Link to={`/projects/${projectId}/delivery?at=editing`}>לסרטון הסופי</Link>
              </>
            ) : (
              'אורך הסרט והקריינות קבועים. מושכים את הגבול בין שני שוטים בטיימליין, או משנים את המספר.'
            )}
          </p>
        </section>
      </div>

      <div className="cut-ctl">
        <button className="btn" onClick={around}>
          נגן את החיתוך
        </button>
        <button className="btn btn-primary cut-play" onClick={() => (playing ? stop() : void play(t.current >= TOTAL - 2 ? 0 : t.current))}>
          <Icon n={playing ? 'pause' : 'play'} /> {playing ? 'עצור' : 'נגן'}
        </button>
        <span ref={clock} className="cut-clock" dir="ltr" />
        <button className="btn" aria-label="הקטנת הטיימליין" disabled={zoom <= 1} onClick={() => setZoom((z) => Math.max(1, z / 1.6))}>
          זום −
        </button>
        <button className="btn" aria-label="הגדלת הטיימליין" disabled={zoom >= 8} onClick={() => setZoom((z) => Math.min(8, z * 1.6))}>
          זום +
        </button>
      </div>

      <div className="cut-scroll" ref={scroll} dir="ltr">
        <div className="cut-tl" style={{ width }}>
          <div className="cut-voice" onPointerDown={scrub}>
            <canvas ref={wave} />
            {scale * FPS > 55 && room.voice?.words.map((w, i) => (
              <span key={i} style={{ left: w.start * FPS * scale, width: Math.max(8, (w.end - w.start) * FPS * scale) }}>
                {w.text}
              </span>
            ))}
          </div>
          {S.map((s, i) => (
            <button
              key={s.id}
              className={`cut-block${i === sel ? ' on' : ''}${dur(i) !== s.frames ? ' ch' : ''}`}
              style={{ left: q[i]! * scale, width: dur(i) * scale }}
              title={s.narration || s.action}
              aria-label={`שוט ${s.number}, ${sec(dur(i))} שניות`}
              onClick={() => {
                stop();
                pick(i);
                paint(q[i]!);
              }}
            >
              {s.frameId && <img src={thumbUrl(fileOf(s.frameId))} alt="" loading="lazy" draggable={false} />}
              <s>{s.number}</s>
              <em>{dur(i) * scale > 36 ? sec(dur(i)) : (dur(i) / FPS).toFixed(1)}</em>
            </button>
          ))}
          {S.slice(1).map((s, j) => {
            const k = j + 1;
            return (
              <div
                key={s.id}
                className={`cut-handle${drag?.k === k ? ' on' : ''}${drag?.k === k && drag.hit ? ' max' : ''}`}
                style={{ left: q[k]! * scale }}
                role="slider"
                tabIndex={0}
                aria-label={`הגבול בין שוט ${S[j]!.number} לשוט ${s.number}`}
                aria-valuemin={lim(k, q)[0]}
                aria-valuemax={lim(k, q)[1]}
                aria-valuenow={q[k]}
                aria-valuetext={`${sec(q[k]!)} שניות`}
                onPointerDown={grab(k)}
                onKeyDown={nudge(k)}
              />
            );
          })}
          <div className="cut-head" ref={head} />
        </div>
      </div>
    </div>
  );
}

/** אורכים → גבולות: [0, אורך 1, אורך 1+2, …] */
function bounds(lens: number[]) {
  const out = [0];
  for (const n of lens) out.push(out[out.length - 1]! + n);
  return out;
}
