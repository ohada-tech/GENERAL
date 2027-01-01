/**
 * פרומפטי הנפשה בשני מסלולים: הסרט המלא בהרצה אחת, ושוט-שוט.
 * לכל אחד תקציר בעברית ופרומפט באנגלית. אוהד מתקן את התקציר, ו-Claude מעדכן בפרומפט רק את מה שהשתנה.
 * שום דבר כאן לא מפעיל הנפשה: הבחירה מה רץ קודם נשמרת, וההרצה עצמה נשארת באישור נפרד.
 */
import { shotFieldsSchema, type Shot } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { currentStoryboard, getProject, getShot, listShots } from '../db/repo.js';
import { ProviderError } from '../providers/types.js';
import { emit } from '../workflow/events.js';
import { latestMedia } from '../workflow/production.js';

export const FILM = 'film';
/** Happy Wan חוסם פרומפט מעל 20,000 תווים */
export const FILM_PROMPT_MAX = 19500;
/** עדכון שלא חזר אחרי הזמן הזה נחשב שנפל (השרת עלה מחדש באמצע) */
const STUCK_MS = 12 * 60_000;
/** Claude במחשב לא מחובר (גם מיד אחרי פריסה): מחכים וממשיכים לבד, עד 8 דקות */
const OFFLINE_TRIES = 32;
const wait = { ms: 15_000 };
export const setMotionWait = (ms: number) => void (wait.ms = ms);

interface Row {
  shot_id: string;
  summary: string;
  base_summary: string;
  prompt: string;
  engine: string;
  seconds: number;
  credits: number;
  status: 'ready' | 'updating' | 'failed';
  error: string;
  changed: string;
  run: string;
  first_run: string;
  fixed_at: string;
  synced_at: string;
  /** לאיזו תמונה נכתב הפרומפט: בשוט מזהה הקובץ, בסרט המלא JSON של שוט ← קובץ. ריק = נכתב לפני שנשמר */
  image_key: string;
  updated_at: string;
}
type JsonProvider = { isConfigured(): boolean; json?: <T>(n: string, s: object, sys: string, user: string) => Promise<{ data: T }> };

const rowKey = (key: string) => (key === FILM ? '' : key);
const getRow = (ctx: Ctx, projectId: string, key: string) =>
  ctx.db.prepare('SELECT * FROM motion_plans WHERE project_id = ? AND shot_id = ?').get(projectId, rowKey(key)) as unknown as Row | undefined;

function put(ctx: Ctx, projectId: string, key: string, patch: Partial<Omit<Row, 'shot_id' | 'updated_at'>>) {
  ctx.db.prepare('INSERT OR IGNORE INTO motion_plans (project_id, shot_id, updated_at) VALUES (?, ?, ?)').run(projectId, rowKey(key), ctx.now().toISOString());
  const names = Object.keys(patch) as Array<keyof typeof patch>;
  ctx.db
    .prepare(`UPDATE motion_plans SET ${[...names.map((n) => `${n} = ?`), 'updated_at = ?'].join(', ')} WHERE project_id = ? AND shot_id = ?`)
    .run(...names.map((n) => patch[n] as string | number), ctx.now().toISOString(), projectId, rowKey(key));
}

function boardShots(ctx: Ctx, projectId: string): Shot[] {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const sb = currentStoryboard(ctx.db, projectId);
  return sb ? listShots(ctx.db, sb.id).filter((s) => !s.hidden) : [];
}

function mustShot(ctx: Ctx, projectId: string, key: string): Shot {
  const s = boardShots(ctx, projectId).find((x) => x.id === key);
  if (!s) throw new NotFoundError('שוט');
  return s;
}

const summaryOf = (row: Row | undefined, shot?: Shot) => row?.summary || shot?.action || '';

function view(ctx: Ctx, row: Row | undefined, shot?: Shot) {
  const stuck = row?.status === 'updating' && ctx.now().getTime() - Date.parse(row.updated_at) > STUCK_MS;
  return {
    summary: summaryOf(row, shot),
    prompt: shot ? shot.animationPrompt : row?.prompt ?? '',
    engine: row?.engine || shot?.animationModel || '',
    seconds: row?.seconds ?? 0,
    credits: row?.credits ?? 0,
    status: stuck ? ('failed' as const) : row?.status ?? ('ready' as const),
    error: stuck ? 'העדכון לא הסתיים. לחץ "נסה שוב"' : row?.error ?? '',
    changed: parse<string[]>(row?.changed ?? null, []),
  };
}

export function motionPlans(ctx: Ctx, projectId: string) {
  const shots = boardShots(ctx, projectId);
  const { latest } = latestMedia(ctx, projectId);
  const film = getRow(ctx, projectId, FILM);
  const pics = pictures(ctx, projectId, shots, latest);
  return {
    first: film?.first_run ?? '',
    film: film?.prompt ? { ...view(ctx, film), stale: staleShots(ctx, projectId, shots, film).map((s) => s.number), imageChanged: filmImageChanged(shots, pics, film).map((s) => s.number) } : null,
    shots: shots.map((s) => {
      const frame = latest.get(`frame:${s.id}`);
      const row = getRow(ctx, projectId, s.id);
      return {
        id: s.id,
        number: s.number,
        narration: s.narration,
        durationSec: s.durationSec,
        image: frame?.assetId ? `/api/media/${frame.id}/file` : s.previewAssetId ? `/api/assets/${s.previewAssetId}/file` : null,
        imageChanged: !!s.animationPrompt.trim() && imageChanged(pics.get(s.id), row?.image_key, row?.fixed_at ?? ''),
        ...view(ctx, row, s),
      };
    }),
  };
}

/** התמונה שהשוט מציג עכשיו, ומתי היא נבחרה */
type Pictures = Map<string, { key: string; at: string }>;
function pictures(ctx: Ctx, projectId: string, shots: Shot[], latest = latestMedia(ctx, projectId).latest): Pictures {
  const out: Pictures = new Map();
  const made = (id: string) => (ctx.db.prepare('SELECT created_at AS at FROM assets WHERE id = ?').get(id) as { at: string } | undefined)?.at ?? '';
  for (const s of shots) {
    const frame = latest.get(`frame:${s.id}`);
    const key = frame?.assetId ?? s.previewAssetId;
    if (!key) continue;
    const picked = frame?.assetId ? ((frame.params as { pickedAt?: string }).pickedAt ?? '') : '';
    out.set(s.id, { key, at: [made(key), picked].sort().at(-1)! });
  }
  return out;
}
const filmKeys = (pics: Pictures) => json(Object.fromEntries([...pics].map(([id, p]) => [id, p.key])));

/** התמונה של השוט הוחלפה אחרי שהפרומפט נכתב. פרומפט ישן בלי רישום: לפי זמן הכתיבה */
function imageChanged(pic: { key: string; at: string } | undefined, key: string | undefined, writtenAt: string): boolean {
  if (!pic) return false;
  return key ? key !== pic.key : !!writtenAt && pic.at > writtenAt;
}
function filmImageChanged(shots: Shot[], pics: Pictures, film: Row): Shot[] {
  const keys = parse<Record<string, string>>(film.image_key || null, {});
  return shots.filter((s) => imageChanged(pics.get(s.id), keys[s.id], film.synced_at));
}

/** אוהד בדק: הפרומפט מתאים גם לתמונה החדשה */
export function confirmImage(ctx: Ctx, projectId: string, key: string) {
  const pics = pictures(ctx, projectId, boardShots(ctx, projectId));
  if (key === FILM) put(ctx, projectId, FILM, { image_key: filmKeys(pics) });
  else put(ctx, projectId, mustShot(ctx, projectId, key).id, { image_key: pics.get(key)?.key ?? '' });
  return { confirmed: true };
}

/** שוטים שתוקנו אחרי הפעם האחרונה שהפרומפט של הסרט המלא עודכן */
function staleShots(ctx: Ctx, projectId: string, shots: Shot[], film: Row): Shot[] {
  return shots.filter((s) => {
    const r = getRow(ctx, projectId, s.id);
    return !!r?.fixed_at && r.fixed_at > film.synced_at;
  });
}

function writeShotPrompt(ctx: Ctx, shotId: string, prompt: string) {
  // הפרומפט להנפשה לא משנה את התמונה: השוט נשאר מאושר
  const shot = getShot(ctx.db, shotId);
  if (!shot) return;
  ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(json(shotFieldsSchema.parse({ ...shot, animationPrompt: prompt })), ctx.now().toISOString(), shotId);
}

/** כתיבה ישירה של תקציר ופרומפט יחד (סשן שכתב את שניהם) */
export function setMotion(ctx: Ctx, projectId: string, key: string, input: Record<string, unknown>) {
  const text = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  const num = (k: string) => (typeof input[k] === 'number' && Number.isFinite(input[k]) && (input[k] as number) >= 0 ? (input[k] as number) : 0);
  const summary = text('summary');
  const prompt = text('prompt');
  if (!summary || !prompt) throw new GateError('צריך גם תקציר וגם פרומפט', 400);
  if (key === FILM) {
    boardShots(ctx, projectId);
    if (prompt.length > FILM_PROMPT_MAX) throw new GateError(`הפרומפט ארוך מ-${FILM_PROMPT_MAX} תווים`, 400);
  } else mustShot(ctx, projectId, key);
  const now = ctx.now().toISOString();
  const pics = pictures(ctx, projectId, boardShots(ctx, projectId));
  return tx(ctx.db, () => {
    put(ctx, projectId, key, {
      summary, base_summary: summary, engine: text('engine'), seconds: num('seconds'), credits: num('credits'), status: 'ready', error: '', changed: '[]', run: '',
      image_key: key === FILM ? filmKeys(pics) : (pics.get(key)?.key ?? ''),
      ...(key === FILM ? { prompt, synced_at: now } : { fixed_at: now }),
    });
    if (key !== FILM) writeShotPrompt(ctx, key, prompt);
    return { saved: true };
  });
}

/** אוהד בחר מה רץ קודם. נשמר בלבד, לא מפעיל כלום */
export function chooseFirst(ctx: Ctx, projectId: string, first: unknown) {
  if (first !== 'film' && first !== 'shots' && first !== 'both' && first !== '') throw new GateError('בחירה לא מוכרת', 400);
  boardShots(ctx, projectId);
  put(ctx, projectId, FILM, { first_run: first });
  if (first)
    emit(ctx, {
      projectId, type: 'project.progress', actor: ctx.config.ownerName, payload: { motionFirst: first },
      message: `הנפשה: ${first === 'film' ? 'הסרט המלא רץ קודם' : first === 'shots' ? 'שוט-שוט רץ קודם' : 'שני המסלולים רצים במקביל'} (בחירה בלבד, עוד לא הופעל)`,
    });
  return { first };
}

const RULES = [
  'You edit prompts for an AI video model. The director corrected the Hebrew summary. Change the English prompt so it matches the new summary.',
  'Change only what the correction changes. Every other word stays exactly as it is. Write the prompt in English only.',
  'Describe behaviour the camera sees (eyes, jaw, shoulders, hands), not names of feelings. One camera move per shot, with a clear end. Real-time speed.',
  'Do not write about breathing, handheld or shaky camera, slow motion or closing the eyes, unless the new summary asks for it.',
  'Keep the facts about faces, clothes, the place, signs and letters.',
  'changed: 1 to 3 short bullets in Hebrew, up to 10 words each, saying what changed in the prompt.',
];
const list = { type: 'array', items: { type: 'string' } } as const;
const SHOT_SCHEMA = { type: 'object', additionalProperties: false, required: ['prompt', 'changed'], properties: { prompt: { type: 'string' }, changed: list } } as const;
const FILM_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['edits', 'changed'],
  properties: {
    edits: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['find', 'replace'], properties: { find: { type: 'string' }, replace: { type: 'string' } } } },
    changed: list,
  },
} as const;

/** מחליף קטעים בפרומפט הארוך. כל קטע חייב להופיע פעם אחת בדיוק, אחרת לא משנים כלום */
export function applyEdits(prompt: string, edits: Array<{ find: string; replace: string }>): string {
  if (!edits.length) throw new ProviderError('Claude לא מצא מה לשנות בפרומפט', true, 'bad_output');
  let out = prompt;
  for (const e of edits) {
    const at = e.find ? out.indexOf(e.find) : -1;
    if (at < 0 || out.indexOf(e.find, at + 1) >= 0) throw new ProviderError('העדכון לא התאים לפרומפט הקיים', true, 'bad_output');
    out = out.slice(0, at) + e.replace + out.slice(at + e.find.length);
  }
  if (out.length > FILM_PROMPT_MAX) throw new ProviderError('הפרומפט יצא ארוך מדי למנוע', true, 'bad_output');
  return out;
}

async function rewrite(ctx: Ctx, prompt: string, film: boolean, ask: string): Promise<{ prompt: string; changed: string[] }> {
  const claude = ctx.providers.text.claude as unknown as JsonProvider | undefined;
  if (!claude?.isConfigured() || !claude.json) throw new ProviderError('Claude לא מחובר, ולכן הפרומפט לא עודכן', false, 'not_configured');
  const sys = [...RULES, film ? 'The prompt is long. Return edits only: find = an exact piece of the current prompt that appears once in it, replace = the new text. Keep shot numbers, image numbers and times.' : 'Return the full updated prompt.'].join('\n');
  const user = `CURRENT PROMPT:\n${prompt}\n\n${ask}`;
  if (film) {
    const { data } = await claude.json<{ edits: Array<{ find: string; replace: string }>; changed: string[] }>('motion_film_fix', FILM_SCHEMA, sys, user);
    return { prompt: applyEdits(prompt, data.edits ?? []), changed: data.changed ?? [] };
  }
  const { data } = await claude.json<{ prompt: string; changed: string[] }>('motion_shot_fix', SHOT_SCHEMA, sys, user);
  if (!data.prompt?.trim()) throw new ProviderError('Claude החזיר פרומפט ריק', true, 'bad_output');
  return { prompt: data.prompt.trim(), changed: data.changed ?? [] };
}

/** רץ ברקע: הדף רואה "מעדכן" ומתרענן לבד. תיקון חדש בזמן הריצה מבטל את הקודם */
async function update(ctx: Ctx, projectId: string, key: string, run: string, ask: string, done: Partial<Pick<Row, 'synced_at' | 'image_key'>> = {}) {
  const film = key === FILM;
  const mine = () => getRow(ctx, projectId, key)?.run === run;
  let error = '';
  let offline = 0;
  for (let i = 0; i < 2 && mine(); i++) {
    try {
      const prompt = film ? getRow(ctx, projectId, key)!.prompt : getShot(ctx.db, key)?.animationPrompt;
      if (prompt === undefined) return; // השוט נמחק
      const r = await rewrite(ctx, prompt, film, ask);
      if (!mine()) return;
      tx(ctx.db, () => {
        const now = ctx.now().toISOString();
        const row = getRow(ctx, projectId, key)!;
        put(ctx, projectId, key, {
          base_summary: row.summary, status: 'ready', error: '', changed: json(r.changed.map(String).slice(0, 3)), run: '',
          ...(film ? { prompt: r.prompt } : { fixed_at: now }),
          ...done,
        });
        if (!film) writeShotPrompt(ctx, key, r.prompt);
      });
      return;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      if (e instanceof ProviderError && e.code === 'bridge_offline' && offline++ < OFFLINE_TRIES) {
        i--;
        await new Promise((r) => setTimeout(r, wait.ms).unref());
        continue;
      }
      if (!(e instanceof ProviderError) || !e.retryable) break;
    }
  }
  if (mine()) put(ctx, projectId, key, { status: 'failed', error, run: '' });
}

const start = (ctx: Ctx, projectId: string, key: string, run: string, ask: string, done?: Partial<Pick<Row, 'synced_at' | 'image_key'>>) =>
  void update(ctx, projectId, key, run, ask, done).catch((e) => {
    console.error('[motion]', e instanceof Error ? e.message : e);
  });

/** אוהד תיקן את התקציר בעברית: התקציר נשמר מיד, והפרומפט מתעדכן ברקע */
export function fixMotion(ctx: Ctx, projectId: string, key: string, value: unknown) {
  const summary = typeof value === 'string' ? value.trim() : '';
  if (!summary) throw new GateError('התקציר ריק', 400);
  if (summary.length > 6000) throw new GateError('התקציר ארוך מדי', 400);
  const shot = key === FILM ? undefined : mustShot(ctx, projectId, key);
  if (key === FILM) boardShots(ctx, projectId);
  const row = getRow(ctx, projectId, key);
  if (!(shot ? shot.animationPrompt : row?.prompt)?.trim()) throw new GateError('עוד לא נכתב פרומפט');
  const before = row?.base_summary || summaryOf(row, shot);
  if (summary === before) {
    // חזר לנוסח שהפרומפט כבר תואם לו: אין מה לעדכן
    put(ctx, projectId, key, { summary, base_summary: before, status: 'ready', error: '', run: '' });
    return { updating: false };
  }
  // אוהד תיקן מול התמונה שמוצגת עכשיו בשוט: הפרומפט החדש שייך אליה
  const picture = shot ? pictures(ctx, projectId, [shot]).get(shot.id)?.key : undefined;
  const run = uid();
  put(ctx, projectId, key, { summary, base_summary: before, status: 'updating', error: '', changed: '[]', run });
  start(ctx, projectId, key, run, `SUMMARY THE PROMPT MATCHES NOW:\n${before}\n\nTHE DIRECTOR'S NEW SUMMARY:\n${summary}`, picture ? { image_key: picture } : {});
  return { updating: true };
}

/** מעביר לפרומפט של הסרט המלא את השוטים שתוקנו אחריו */
export function syncFilm(ctx: Ctx, projectId: string) {
  const shots = boardShots(ctx, projectId);
  const film = getRow(ctx, projectId, FILM);
  if (!film?.prompt) throw new GateError('עוד לא נכתב פרומפט לסרט המלא');
  if (view(ctx, film).status === 'updating') throw new GateError('הפרומפט של הסרט מתעדכן עכשיו', 409);
  const stale = staleShots(ctx, projectId, shots, film);
  if (!stale.length) throw new GateError('הסרט המלא כבר מעודכן', 409);
  if (film.summary !== film.base_summary) throw new GateError('קודם צריך לסיים את עדכון התקציר של הסרט', 409);
  // השוטים שמועברים עכשיו תואמים לתמונה שלפיה תוקנו. שאר השוטים נשארים כמו שהיו רשומים
  const keys = parse<Record<string, string>>(film.image_key || null, {});
  for (const s of stale) {
    const k = getRow(ctx, projectId, s.id)?.image_key;
    if (k) keys[s.id] = k;
  }
  const run = uid();
  const now = ctx.now().toISOString();
  put(ctx, projectId, FILM, { status: 'updating', error: '', changed: '[]', run });
  start(ctx, projectId, FILM, run, `These shots were corrected in the shot by shot version. Update only their lines in the film prompt, keep each line short:\n${stale.map((s) => `SHOT ${s.number}\nSummary: ${summaryOf(getRow(ctx, projectId, s.id), s)}\nPrompt: ${s.animationPrompt}`).join('\n\n')}`, { synced_at: now, image_key: json(keys) });
  return { updating: true, shots: stale.map((s) => s.number) };
}
