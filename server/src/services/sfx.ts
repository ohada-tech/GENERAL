/**
 * סאונד דיזיין: אפקטים לרגעים שהסטורי בורד באמת דורש (ElevenLabs sound effects).
 * הטעם של הסטודיו: רק צליל שרואים את הסיבה שלו בתמונה (פולי עדין), בלי צפצופים, התראות, וושים ורייזרים, אלא אם נקבע אחרת.
 * כל אפקט משולם פעם אחת: הקובץ נשמר לדיסק לפני כל דבר אחר, והרצה חוזרת ממשיכה ממנו. אפקט שנכשל מסומן, וההפקה ממשיכה בלעדיו.
 */
import type { Shot, Storyboard } from '@apos/shared';
import path from 'node:path';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { getProject, getStoryboard, listScripts, listShots } from '../db/repo.js';
import type { JobHandler } from '../jobs/handlers.js';
import { MAYBE_CHARGED } from '../providers/elevenlabs.js';
import { ProviderError } from '../providers/types.js';
import { emit } from '../workflow/events.js';
import { enqueueJob } from '../workflow/queue.js';
import { activeRunPolicy } from './autopilot/active.js';
import { dnaEdit } from './dna.js';
import { paidFileReady, paymentUnclear, payOnce } from './paid-audio.js';
import { decisionsText, projectPolicy } from './preflight.js';

export interface SoundEffect {
  id: string;
  projectId: string;
  label: string;
  prompt: string;
  seconds: number;
  status: 'queued' | 'ready' | 'failed';
  assetId: string | null;
  error: string;
  /** שוט ומיקום בתוכו (שניות מתחילת השוט) */
  shotId: string | null;
  offsetSec: number;
  createdAt: string;
}

/** רגע אחד שצריך צליל, כפי שתוכנן לפני היצירה */
export interface SfxPick {
  label: string;
  prompt: string;
  seconds: number;
  shotId: string;
  offsetSec: number;
}

const BY = 'סאונד דיזיין';
const MAX_EFFECTS = 8;
const MAX_JOBS = 3;
const LLM_WAIT_MS = 120_000;
const MIN_SEC = 0.5;
const MAX_SEC = 6;

const ts = (ctx: Ctx) => ctx.now().toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/* ---------- הטעם ---------- */

export interface SfxTaste {
  transition: boolean;
  ui: boolean;
  music: boolean;
}

/** צלילים שהסטודיו לא רוצה כברירת מחדל: מעבר (ווש, רייזר, מכה), ממשק (צפצוף, התראה), מוזיקה */
const BANNED: Array<{ re: RegExp; key: keyof SfxTaste }> = [
  { re: /\b(?:whoosh\w*|swoosh\w*|swish\w*|riser\w*|rising\s+tension|stinger\w*|braam\w*|boom\s+hit|cinematic\s+(?:hit|impact|boom)|trailer\s+(?:hit|impact)|transition\s+(?:sound|sfx|effect)|sweep\s+(?:sound|fx))\b|ווש|וויפ|רייזר|סווש/i, key: 'transition' },
  { re: /\b(?:beep\w*|bleep\w*|ding\w*|chime\w*|notification\w*|alert\s+(?:sound|tone)|ping|ui\s+(?:click|sound)|interface\s+sound|pop[\s-]?up\s+sound|blip\w*|glitch\w*|ringtone)\b|צפצוף|התראה|צליל ממשק|דינג/i, key: 'ui' },
  { re: /\b(?:music\w*|melody|jingle|song|choir|singing)\b|מוזיקה|מנגינה|ג'ינגל/i, key: 'music' },
];

/** נשאל בחיוב, לא "בלי ווש" */
const askedFor = (text: string, words: string) => new RegExp(`(?<!(?:no|without|avoid|never|לא|בלי|ללא|אסור)[^\\n]{0,14})(?:${words})`, 'i').test(text);

/** מה מותר מעבר לברירת המחדל: מסמך העריכה של הסטודיו (edit.sfx: {transitions, ui, allow[]}) או החלטה מפורשת של הבעלים בפרויקט */
export function sfxTaste(ctx: Ctx, projectId: string): SfxTaste {
  const doc = dnaEdit(ctx).sfx;
  const o = doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
  const allow = Array.isArray(o.allow) ? o.allow.map((x) => String(x).toLowerCase()) : [];
  let decisions = '';
  try {
    decisions = decisionsText(ctx, projectId);
  } catch {
    decisions = '';
  }
  const has = (...w: string[]) => w.some((x) => allow.some((a) => a.includes(x)));
  return {
    transition: o.transitions === true || has('whoosh', 'riser', 'transition') || askedFor(decisions, 'whoosh|swoosh|riser|ווש|וויפ|רייזר|סאונד מעבר'),
    ui: o.ui === true || has('beep', 'ui', 'notification') || askedFor(decisions, 'beep|notification sound|ui sound|צפצוף|צליל ממשק|צליל התראה'),
    music: false,
  };
}

const NEGATED = /(?:\b(?:no|not|without|never|avoid)\b|בלי|ללא|לא|אסור)[^.;\n]{0,14}$/i;

/** סוג הצליל שהטעם לא מרשה; null = מותר. "no music" או "בלי ווש" אינם בקשה לצליל */
export function bannedBy(text: string, taste: SfxTaste): keyof SfxTaste | null {
  for (const b of BANNED) {
    if (taste[b.key]) continue;
    for (const m of text.matchAll(new RegExp(b.re.source, 'gi'))) if (!NEGATED.test(text.slice(Math.max(0, m.index! - 24), m.index!))) return b.key;
  }
  return null;
}

/* ---------- בחירת הרגעים ---------- */

/** הערת סאונד מפורשת בשוט או בסצנה ("sfx: door closes", "סאונד: דלת נסגרת") */
const SOUND_NOTE = /(?:^|[\n.;|(])\s*(?:sfx|sound(?:\s*fx)?|audio|foley|סאונד|אפקט(?:\s*קולי)?|פולי)\s*[:\-–]\s*([^\n;|)]{3,160}?)(?=\.(?:\s|$)|[\n;|)]|$)/gi;
export function soundNotes(text: string): string[] {
  return [...String(text ?? '').matchAll(SOUND_NOTE)]
    .map((m) => m[1]!.replace(/\s+/g, ' ').trim().replace(/[.,]+$/, ''))
    .filter((x) => /\p{L}/u.test(x));
}

/** הערות סאונד של התסריט לכל סצנה (שדה sfx / sound אם קיים בתוכן, או הערה מפורשת) */
function sceneSounds(ctx: Ctx, sb: Storyboard): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const script = listScripts(ctx.db, sb.projectId).find((s) => s.id === sb.scriptVersionId);
  script?.content.scenes.forEach((s, i) => {
    const raw = s as unknown as Record<string, unknown>;
    const field = [raw.sfx, raw.sound, raw.soundDesign].filter((x) => typeof x === 'string' && x.trim()).map((x) => String(x).trim());
    const list = [...field, ...soundNotes(s.notes), ...soundNotes(s.visualAction)];
    if (list.length) out.set(i, list);
  });
  return out;
}

const isLatin = (s: string) => (s.match(/[a-z]/gi)?.length ?? 0) >= Math.max(3, (s.match(/\p{L}/gu)?.length ?? 0) * 0.7);
const englishPrompt = (s: string) => `${s.replace(/\s+/g, ' ').trim().slice(0, 160)}, realistic natural foley, close and clean`;

/** בלי מודל: רק מה שנכתב במפורש, ורק כשהוא כבר באנגלית (אין מי שיתרגם) */
export function explicitPicks(shots: Shot[], scenes: Map<number, string[]>): { picks: SfxPick[]; skipped: string[] } {
  const picks: SfxPick[] = [];
  const skipped: string[] = [];
  const used = new Set<number>();
  for (const s of shots) {
    const own = [...soundNotes(s.animationPrompt), ...soundNotes(s.action)];
    // הערה של סצנה נכנסת לשוט הראשון שלה בלבד
    const scene = !used.has(s.sceneIndex) ? (scenes.get(s.sceneIndex) ?? []) : [];
    used.add(s.sceneIndex);
    for (const note of [...own, ...scene]) {
      if (!isLatin(note)) {
        skipped.push(`שוט ${s.number}: "${note}" (אין מודל שיתרגם לתיאור באנגלית)`);
        continue;
      }
      picks.push({ label: note.slice(0, 60), prompt: englishPrompt(note), seconds: 1.5, shotId: s.id, offsetSec: 0 });
    }
  }
  return { picks, skipped };
}

type Jsonish = { isConfigured(): boolean; json?: <T>(name: string, schema: object, system: string, user: string) => Promise<{ data: T }> };

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['effects'],
  properties: {
    effects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['shotNumber', 'label', 'prompt', 'seconds', 'offsetSec', 'why'],
        properties: {
          shotNumber: { type: 'number' },
          label: { type: 'string' },
          prompt: { type: 'string' },
          seconds: { type: 'number' },
          offsetSec: { type: 'number' },
          why: { type: 'string' },
        },
      },
    },
  },
} as const;

function systemPrompt(taste: SfxTaste): string {
  return [
    'You are the sound designer of a short cinematic commercial. Choose the few moments that really need a sound effect, and describe each effect for an AI sound-effect generator.',
    `Rules: at most ${MAX_EFFECTS} effects, fewer is better, an empty list is a valid answer.`,
    'Only diegetic, motivated sounds whose cause the viewer SEES in that shot: a physical action, contact or object (footsteps, a door, fabric, a cup set down, typing, a product being opened, a pour). Subtle and natural: heard clearly on a phone, never drawing attention.',
    taste.transition ? 'Transition sounds (soft whooshes) are allowed by the owner, but only on a real visual transition and very quiet.' : 'Never: whooshes, swooshes, risers, stingers, impacts, trailer hits or any transition sound.',
    taste.ui ? 'Interface sounds are allowed by the owner only when a real screen action is visible.' : 'Never: beeps, notifications, dings, chimes, interface clicks or any UI sound.',
    'Never music, never voices or words, never a sound for something that is not visible, never two effects for the same action, never ambience that the clip already carries.',
    'For each effect: shotNumber, label (short, Hebrew), prompt (English, concrete: the source, the material, the action, the space, the distance; under 25 words), seconds (0.5 to 6), offsetSec (seconds from the start of the shot where the sound starts), why (one short sentence: what the viewer sees that makes the sound).',
  ].join('\n');
}

function userPrompt(shots: Shot[], scenes: Map<number, string[]>, decisions: string): string {
  const cut = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);
  const lines = shots.map((s) =>
    [
      `Shot ${s.number} (${s.durationSec || '?'}s)`,
      s.action && `action: ${cut(s.action, 240)}`,
      s.animationPrompt && `motion: ${cut(s.animationPrompt, 300)}`,
      s.narration && `narration over it: ${cut(s.narration, 160)}`,
      (scenes.get(s.sceneIndex) ?? []).length ? `sound notes from the script: ${(scenes.get(s.sceneIndex) ?? []).map((n) => cut(n, 120)).join(' | ')}` : '',
    ]
      .filter(Boolean)
      .join(' · '),
  );
  return `${decisions ? `OWNER DECISIONS (binding):\n${decisions}\n\n` : ''}SHOTS:\n${lines.join('\n')}`;
}

/** null = אין מודל או שהתשובה לא שמישה */
async function askModel(ctx: Ctx, projectId: string, shots: Shot[], scenes: Map<number, string[]>, taste: SfxTaste): Promise<Array<Record<string, unknown>> | null> {
  const p = [ctx.providers.text.claude, ctx.providers.text.openai].find((x) => x?.isConfigured() && (x as unknown as Jsonish).json) as unknown as Jsonish | undefined;
  if (!p?.json) return null;
  let decisions = '';
  try {
    decisions = decisionsText(ctx, projectId);
  } catch {
    decisions = '';
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      p.json<{ effects?: unknown }>('sfx_plan', SCHEMA, systemPrompt(taste), userPrompt(shots, scenes, decisions)),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error('timeout')), LLM_WAIT_MS);
      }),
    ]);
    const list = r?.data?.effects;
    return Array.isArray(list) ? list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** ניקוי ההצעות: שוט קיים, אורך ומיקום בטווח, תיאור באנגלית, הטעם, בלי כפילויות, עד 8 */
export function cleanPicks(raw: Array<Record<string, unknown>>, shots: Shot[], taste: SfxTaste): { picks: SfxPick[]; dropped: string[] } {
  const byNumber = new Map(shots.map((s) => [s.number, s]));
  const picks: SfxPick[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  for (const e of raw) {
    const shot = byNumber.get(Math.round(Number(e.shotNumber)));
    const prompt = String(e.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const label = String(e.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || prompt.slice(0, 40);
    if (!shot || !prompt || !isLatin(prompt)) {
      dropped.push(label || 'אפקט בלי שוט או תיאור');
      continue;
    }
    const ban = bannedBy(`${prompt} ${label} ${String(e.why ?? '')}`, taste);
    if (ban) {
      dropped.push(`${label} (${ban === 'transition' ? 'צליל מעבר' : ban === 'ui' ? 'צליל ממשק' : 'מוזיקה'})`);
      continue;
    }
    const key = `${shot.id}|${prompt.toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').slice(0, 4).join(' ')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const room = Math.max(0, (shot.durationSec || 0) - 0.1);
    picks.push({ label, prompt, seconds: r2(clamp(Number(e.seconds) || 1.5, MIN_SEC, MAX_SEC)), shotId: shot.id, offsetSec: r2(clamp(Number(e.offsetSec) || 0, 0, room)) });
  }
  const order = new Map(shots.map((s) => [s.id, s.number]));
  picks.sort((a, b) => order.get(a.shotId)! - order.get(b.shotId)! || a.offsetSec - b.offsetSec);
  if (picks.length > MAX_EFFECTS) dropped.push(...picks.splice(MAX_EFFECTS).map((p) => `${p.label} (מעל ${MAX_EFFECTS})`));
  return { picks, dropped };
}

/* ---------- התוכנית של הפרויקט ---------- */

interface Plan {
  key: string;
  storyboardId: string;
  ids: string[];
  at: string;
  /** איך נבחרו הרגעים: מודל, הערות מפורשות, או שאין רגע כזה */
  how: 'model' | 'explicit' | 'none';
  dropped: string[];
}

const planKey = (sb: Storyboard) => `${sb.id}:v${sb.version}`;
const metaKey = (projectId: string) => `sfx_plan:${projectId}`;

function readPlan(ctx: Ctx, projectId: string): Plan | null {
  const row = ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey(projectId)) as { value: string } | undefined;
  const p = parse<Plan | null>(row?.value, null);
  return p && typeof p === 'object' && typeof p.key === 'string' && Array.isArray(p.ids) ? p : null;
}

function writePlan(ctx: Ctx, projectId: string, plan: Plan) {
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(metaKey(projectId), json(plan));
}

function approvedBoard(ctx: Ctx, projectId: string): Storyboard | null {
  const r = ctx.db.prepare("SELECT id FROM storyboards WHERE project_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1").get(projectId) as { id: string } | undefined;
  return r ? getStoryboard(ctx.db, r.id) : null;
}

const sfxFile = (ctx: Ctx, projectId: string, id: string) => path.join(ctx.config.dataDir, 'uploads', projectId, 'sfx', `${id}.mp3`);

interface Row {
  id: string;
  project_id: string;
  label: string;
  prompt: string;
  seconds: number;
  status: string;
  asset_id: string | null;
  shot_id: string | null;
  offset_sec: number;
  error: string;
  created_at: string;
}

const mapRow = (r: Row): SoundEffect => ({
  id: r.id,
  projectId: r.project_id,
  label: r.label,
  prompt: r.prompt,
  seconds: Number(r.seconds),
  status: r.status === 'ready' || r.status === 'failed' ? r.status : 'queued',
  assetId: r.asset_id,
  error: r.error,
  shotId: r.shot_id,
  offsetSec: Number(r.offset_sec),
  createdAt: r.created_at,
});

/** השורות לפי סדר התוכנית (סדר השוטים), לא לפי סדר השמירה */
function rowsOf(ctx: Ctx, ids: string[]): Row[] {
  if (!ids.length) return [];
  const rows = ctx.db.prepare(`SELECT * FROM sound_effects WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as unknown as Row[];
  const at = new Map(ids.map((id, i) => [id, i]));
  return rows.sort((a, b) => at.get(a.id)! - at.get(b.id)!);
}

/** האפקטים של התוכנית האחרונה, לפי סדר השוטים; בלי תוכנית — כל מה שנוצר לפרויקט */
export function soundEffects(ctx: Ctx, projectId: string): SoundEffect[] {
  const plan = readPlan(ctx, projectId);
  const rows = plan ? rowsOf(ctx, plan.ids) : (ctx.db.prepare('SELECT * FROM sound_effects WHERE project_id = ? ORDER BY created_at').all(projectId) as unknown as Row[]);
  const numbers = new Map<string, number>();
  for (const r of ctx.db.prepare('SELECT id, number FROM shots WHERE project_id = ?').all(projectId) as Array<{ id: string; number: number }>) numbers.set(r.id, Number(r.number));
  return rows
    .map(mapRow)
    .sort((a, b) => (numbers.get(a.shotId ?? '') ?? 1e9) - (numbers.get(b.shotId ?? '') ?? 1e9) || a.offsetSec - b.offsetSec || a.createdAt.localeCompare(b.createdAt));
}

/** אפקט שנכשל ומותר לנסות שוב: נכשל לפני ששולם, ולא באמצע תשלום */
const retryable = (ctx: Ctx, r: Row) => r.status === 'failed' && !paymentUnclear(sfxFile(ctx, r.project_id, r.id));

/**
 * אפקטים לסטורי בורד המאושר. אותו סטורי בורד (מזהה + גרסה) = אותה תוכנית; משימה פעילה מוחזרת, תוכנית גמורה לא נבנית שוב.
 * jobId null = אין מה לעשות (כבוי בהפקה, הכל כבר נוצר, או שנגמרו הניסיונות).
 */
export function requestSfx(ctx: Ctx, projectId: string): { jobId: string | null } {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const policy = activeRunPolicy(ctx, projectId) ?? projectPolicy(ctx, projectId);
  if (!policy.sfx) return { jobId: null };
  const sb = approvedBoard(ctx, projectId);
  if (!sb) throw new GateError('אין סטורי בורד מאושר — האפקטים נבחרים לפי השוטים המאושרים');
  const key = planKey(sb);
  const prefix = `sfx.generate:${key}:`;
  const jobs = ctx.db.prepare("SELECT id, status FROM jobs WHERE project_id = ? AND type = 'sfx.generate' AND idempotency_key LIKE ?").all(projectId, `${prefix}%`) as Array<{ id: string; status: string }>;
  const active = jobs.find((j) => j.status === 'queued' || j.status === 'running');
  if (active) return { jobId: active.id };
  const plan = readPlan(ctx, projectId);
  if (plan?.key === key && !rowsOf(ctx, plan.ids).some((r) => r.status === 'queued' || retryable(ctx, r))) return { jobId: null };
  if (jobs.length >= MAX_JOBS) return { jobId: null };
  const r = enqueueJob(ctx, {
    projectId,
    type: 'sfx.generate',
    payload: { projectId, storyboardId: sb.id, version: sb.version },
    idempotencyKey: `${prefix}${jobs.length + 1}`,
    actor: ctx.config.ownerName,
  });
  // משימת אפקטים אחרת (סטורי בורד קודם) עוד רצה: היא תיעצר כשתראה שהסטורי בורד השתנה
  return { jobId: r.created ? r.job.id : r.job.status === 'queued' || r.job.status === 'running' ? r.job.id : null };
}

/* ---------- המשימה ---------- */

type SfxOut = {
  planned: number;
  ready: number;
  failed: number;
  how: Plan['how'];
  dropped: string[];
};

/** תוכנית לסטורי בורד הזה: נבנית פעם אחת. הרצה כפולה או חוזרת מוצאת אותה ולא בוחרת מחדש */
async function ensurePlan(ctx: Ctx, projectId: string, sb: Storyboard): Promise<Plan> {
  const key = planKey(sb);
  const have = readPlan(ctx, projectId);
  if (have?.key === key) return have;
  const shots = listShots(ctx.db, sb.id);
  const scenes = sceneSounds(ctx, sb);
  const taste = sfxTaste(ctx, projectId);
  const raw = shots.length ? await askModel(ctx, projectId, shots, scenes, taste) : null;
  let picks: SfxPick[];
  let dropped: string[];
  let how: Plan['how'];
  if (raw) {
    ({ picks, dropped } = cleanPicks(raw, shots, taste));
    how = picks.length ? 'model' : 'none';
  } else {
    const ex = explicitPicks(shots, scenes);
    const number = new Map(shots.map((s) => [s.id, s.number]));
    const c = cleanPicks(
      ex.picks.map((p) => ({ shotNumber: number.get(p.shotId), label: p.label, prompt: p.prompt, seconds: p.seconds, offsetSec: p.offsetSec, why: '' })),
      shots,
      taste,
    );
    picks = c.picks;
    dropped = [...ex.skipped, ...c.dropped];
    how = picks.length ? 'explicit' : 'none';
  }
  return tx(ctx.db, () => {
    // משימה מקבילה כבר כתבה תוכנית לאותו סטורי בורד
    const again = readPlan(ctx, projectId);
    if (again?.key === key) return again;
    const ids: string[] = [];
    for (const p of picks) {
      const id = uid();
      ids.push(id);
      ctx.db
        .prepare("INSERT INTO sound_effects (id, project_id, label, prompt, seconds, status, shot_id, offset_sec, error, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, '', ?)")
        .run(id, projectId, p.label, p.prompt, p.seconds, p.shotId, p.offsetSec, ts(ctx));
    }
    const plan: Plan = { key, storyboardId: sb.id, ids, at: ts(ctx), how, dropped: dropped.slice(0, 20) };
    writePlan(ctx, projectId, plan);
    return plan;
  });
}

const failRow = (ctx: Ctx, id: string, error: string) => ctx.db.prepare("UPDATE sound_effects SET status = 'failed', error = ? WHERE id = ? AND status != 'ready'").run(error.slice(0, 300), id);

/** הקובץ בדיסק ← נכס ושורה מוכנה, פעם אחת */
function saveEffect(ctx: Ctx, r: Row, file: string, size: number) {
  tx(ctx.db, () => {
    const cur = ctx.db.prepare('SELECT status, asset_id FROM sound_effects WHERE id = ?').get(r.id) as { status: string; asset_id: string | null } | undefined;
    if (!cur || (cur.status === 'ready' && cur.asset_id)) return;
    const assetId = uid();
    const name = `sfx-${r.label.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || r.id}.mp3`;
    ctx.db.prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(assetId, r.project_id, name, file, 'audio/mpeg', size, 'sfx', ts(ctx));
    ctx.db.prepare("UPDATE sound_effects SET status = 'ready', asset_id = ?, error = '' WHERE id = ?").run(assetId, r.id);
  });
}

/** סירוב של החשבון כולו: אין טעם לנסות את שאר האפקטים */
const ACCOUNT = new Set(['quota', 'auth', 'missing_api_key']);

export const sfxHandler: JobHandler<SfxOut> = {
  async run(ctx, job) {
    const projectId = job.projectId;
    const sb = getStoryboard(ctx.db, String(job.payload.storyboardId ?? ''));
    const now = approvedBoard(ctx, projectId);
    if (!sb || !now || now.id !== sb.id || now.version !== Number(job.payload.version ?? sb.version)) throw new GateError('הסטורי בורד השתנה מאז הבקשה — צריך לבקש אפקטים מחדש');
    const plan = await ensurePlan(ctx, projectId, sb);
    // אפקט שנכשל בלי חיוב (מפתח, מכסה, עומס) מקבל ניסיון נוסף בבקשה חדשה; אפקט שאולי חויב — לא
    for (const r of rowsOf(ctx, plan.ids)) if (retryable(ctx, r)) ctx.db.prepare("UPDATE sound_effects SET status = 'queued', error = '' WHERE id = ? AND status = 'failed'").run(r.id);
    const todo = rowsOf(ctx, plan.ids).filter((r) => r.status === 'queued');
    const voice = ctx.providers.voice;
    let stop = todo.length && (!voice?.isConfigured() || typeof voice.soundEffect !== 'function') ? 'ElevenLabs לא מחובר, האפקט לא נוצר' : '';
    let later: ProviderError | null = null;
    for (const r of todo) {
      const file = sfxFile(ctx, projectId, r.id);
      if (stop && !paidFileReady(file)) {
        failRow(ctx, r.id, stop);
        continue;
      }
      try {
        const out = await payOnce(file, 'האפקט', () => voice!.soundEffect(r.prompt, Number(r.seconds), { promptInfluence: 0.6 }));
        saveEffect(ctx, r, out.file, out.size);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof ProviderError && e.retryable && e.code !== MAYBE_CHARGED) {
          // תקלה רגעית לפני חיוב: האפקט נשאר בתור, והמשימה תנסה שוב
          later = e;
          continue;
        }
        failRow(ctx, r.id, msg);
        if (e instanceof ProviderError && ACCOUNT.has(e.code)) stop = msg;
      }
    }
    if (later) throw later;
    const final = rowsOf(ctx, plan.ids);
    return {
      planned: plan.ids.length,
      ready: final.filter((r) => r.status === 'ready').length,
      failed: final.filter((r) => r.status === 'failed').length,
      how: plan.how,
      dropped: plan.dropped,
    };
  },
  persist(ctx, job, r) {
    const message =
      r.planned === 0
        ? `סאונד דיזיין: אין רגע שדורש אפקט${r.dropped.length ? ` (${r.dropped.length} הצעות נפסלו)` : ''}`
        : `סאונד דיזיין: ${r.ready} מתוך ${r.planned} אפקטים מוכנים${r.failed ? `, ${r.failed} נכשלו` : ''}`;
    emit(ctx, { projectId: job.projectId, type: 'sfx.ready', actor: BY, message, payload: { ...r } });
    return r;
  },
  onFinalFail(ctx, job, err) {
    const plan = readPlan(ctx, job.projectId);
    if (!plan) return;
    const why = `האפקט לא נוצר: ${err instanceof Error ? err.message : String(err)}`;
    for (const r of rowsOf(ctx, plan.ids)) if (r.status === 'queued') failRow(ctx, r.id, why);
  },
};

/** מה נבחר ולמה (למסך ולבדיקות) */
export function sfxPlanInfo(ctx: Ctx, projectId: string): { key: string; how: Plan['how']; dropped: string[] } | null {
  const p = readPlan(ctx, projectId);
  return p ? { key: p.key, how: p.how, dropped: p.dropped } : null;
}
