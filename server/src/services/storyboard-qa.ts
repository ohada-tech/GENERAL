/**
 * QA לסטורי בורד: בדיקות קוד + שופט שקורא את הלוח כסרט (הוק, היגיון, גיוון, מצלמה עם סיבה, רצף, היתכנות),
 * מול ה-DNA של הבעלים. כל ממצא עם מזהה כלל ומשפט תיקון בעברית שנשלח כמו שהוא כהערה לשוט.
 * הדוח קשור לטביעת האצבע של הלוח: שינוי בשוט = דוח ישן לא תקף.
 */
import { aspectFor, shotFieldsSchema, type Job, type QualityIssue, type QualityReport, type Shot, type Storyboard } from '@apos/shared';
import { AUTOPILOT_ACTOR, NotFoundError, type Ctx } from '../context.js';
import { currentStoryboard, getProject, getScript, getStoryboard, listMedia, listRefsForStoryboard, listShots } from '../db/repo.js';
import type { JobHandler } from '../jobs/handlers.js';
import type { JsonCapableProvider } from '../providers/collab.js';
import { ProviderError } from '../providers/types.js';
import { enqueueJob } from '../workflow/queue.js';
import * as dna from './dna.js';
import { decisionsText, projectPolicy } from './preflight.js';
import { voiceFollowsBoard } from '../workflow/production.js';
import { reportsOf } from './quality-lookup.js';
import { artifactOf, saveQualityReport } from './quality.js';
import { metaGet, quotedIn, tuneIssues } from './script-gate.js';
import { SB_CODE_RULES, boardIssues, type BoardInput } from './storyboard-checks.js';

export { SB_CODE_RULES, boardIssues } from './storyboard-checks.js';

/* ---------- מה נבדק ---------- */

const FIELDS = Object.keys(shotFieldsSchema.shape) as Array<keyof typeof shotFieldsSchema.shape>;

interface Loaded {
  board: Storyboard;
  shots: Shot[];
  input: BoardInput;
  /** הקריינות המאושרת שנכנסה לבדיקה ('' = אין) */
  voiceKey: string;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn() ?? fallback;
  } catch {
    return fallback;
  }
}

/** הקריינות שנבחרה (מאושרת). האורך שלה נבדק מול הלוח */
function approvedVoice(ctx: Ctx, projectId: string): { id: string; sec: number | null } | null {
  const v = listMedia(ctx.db, projectId, 'voiceover')
    .filter((m) => m.status === 'approved')
    .sort((a, b) => b.version - a.version)[0];
  return v ? { id: v.id, sec: v.durationSec && v.durationSec > 0 ? v.durationSec : null } : null;
}

function load(ctx: Ctx, projectId: string, storyboardId?: string): Loaded | null {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const board = storyboardId ? getStoryboard(ctx.db, storyboardId) : currentStoryboard(ctx.db, projectId);
  if (!board || board.projectId !== projectId) return null;
  const shots = listShots(ctx.db, board.id);
  const script = getScript(ctx.db, board.scriptVersionId);
  const ownWords = voiceFollowsBoard(ctx, projectId, board.id);
  const voice = approvedVoice(ctx, projectId);
  const refs = new Map<string, number>();
  for (const r of safe(() => listRefsForStoryboard(ctx.db, board.id), [])) if (r.status === 'approved') refs.set(r.shotId, (refs.get(r.shotId) ?? 0) + 1);
  const input: BoardInput = {
    shots,
    // קריינות שאוהד ערך בסטורי בורד היא הנוסח הקובע: לא נבדקת מול הנוסח הישן של התסריט
    scenes: (script?.content.scenes ?? []).map((s, i) => ({
      narration: ownWords ? shots.filter((x) => x.sceneIndex === i).map((x) => x.narration.trim()).filter(Boolean).join(' ') : (s.narration ?? ''),
      onScreenText: s.onScreenText ?? '',
    })),
    durationSec: p.brief.durationSec ?? null,
    voiceSec: voice?.sec ?? null,
    voiced: p.brief.voiceoverNeeded !== false,
    aspect: aspectFor(p.brief.aspectRatio).video,
    defaultAnimationModel: p.settings.defaultAnimationModel ?? '',
    ownerOnlyModels: safe(() => projectPolicy(ctx, projectId).ownerOnlyModels, 'ask' as const),
    refs,
  };
  return { board, shots, input, voiceKey: voice ? `${voice.id}:${voice.sec ?? ''}` : '' };
}

/** טביעת האצבע של הלוח: כל השדות הוויזואליים של כל שוט, הסדר, והקריינות המאושרת שמולה נבדק */
export const boardArtifact = (boardId: string, shots: Shot[], voiceKey = ''): string =>
  artifactOf(
    boardId,
    voiceKey,
    shots.length,
    ...[...shots].sort((a, b) => a.number - b.number).flatMap((s) => [s.id, s.number, ...FIELDS.map((k) => String(s[k] ?? ''))]),
  );

/** הלוח הנוכחי, טביעת האצבע שלו והדוח שתקף לה (report null = עוד לא נבדק בגרסה הזאת). null = אין לוח */
export function storyboardQaState(ctx: Ctx, projectId: string): { storyboardId: string; artifact: string; report: QualityReport | null } | null {
  const l = load(ctx, projectId);
  if (!l) return null;
  const artifact = boardArtifact(l.board.id, l.shots, l.voiceKey);
  return { storyboardId: l.board.id, artifact, report: reportsOf(ctx, projectId, 'storyboard', artifact, l.board.id)[0] ?? null };
}
export const storyboardArtifact = (ctx: Ctx, projectId: string): string => storyboardQaState(ctx, projectId)?.artifact ?? '';

/** בדיקות שהקוד יודע לבדוק בוודאות (בלי מודל) על הלוח הנוכחי */
export function storyboardCodeIssues(ctx: Ctx, projectId: string): QualityIssue[] {
  const l = load(ctx, projectId);
  return l ? tuneIssues(ctx, boardIssues(l.input)) : [];
}

/* ---------- הבקשה ---------- */

const MAX_JOBS_PER_ARTIFACT = 4;

/**
 * מבקש בדיקה ללוח הנוכחי. יש כבר דוח חד משמעי לאותו תוכן ← הוא מוחזר בלי לבדוק שוב.
 * דוח "לא ודאי" נבדק שוב (עד 4 בדיקות לאותו תוכן); בדיקה שרצה ← המשימה שלה.
 */
export function requestStoryboardQa(ctx: Ctx, projectId: string): { jobId: string | null; report: QualityReport | null } {
  const l = load(ctx, projectId);
  if (!l) return { jobId: null, report: null };
  const artifact = boardArtifact(l.board.id, l.shots, l.voiceKey);
  const report = reportsOf(ctx, projectId, 'storyboard', artifact, l.board.id)[0] ?? null;
  if (report && report.verdict !== 'unsure') return { jobId: null, report };
  const prefix = `storyboard.qa:${l.board.id}:${artifact}:`;
  const past = ctx.db.prepare('SELECT id, status FROM jobs WHERE project_id = ? AND substr(idempotency_key, 1, ?) = ? ORDER BY created_at DESC').all(projectId, prefix.length, prefix) as Array<{ id: string; status: string }>;
  const open = past.find((j) => j.status === 'queued' || j.status === 'running');
  if (open) return { jobId: open.id, report: null };
  // בדיקה של גרסה אחרת של הלוח עוד רצה: מחכים לה (משימה אחת מכל סוג לפרויקט)
  const other = ctx.db.prepare("SELECT id FROM jobs WHERE project_id = ? AND type = 'storyboard.qa' AND status IN ('queued','running') LIMIT 1").get(projectId) as { id: string } | undefined;
  if (other) return { jobId: other.id, report: null };
  if (past.length >= MAX_JOBS_PER_ARTIFACT) return { jobId: null, report };
  const r = enqueueJob(ctx, {
    projectId,
    type: 'storyboard.qa',
    payload: { storyboardId: l.board.id, artifact, round: past.length + 1 },
    idempotencyKey: `${prefix}${past.length}`,
    actor: ctx.auto ? AUTOPILOT_ACTOR : ctx.config.ownerName,
  });
  return { jobId: r.job.id, report: null };
}

/* ---------- השופט ---------- */

/** הלוח כסרט. המזהה הוא ה-ruleId של ממצא שאינו כלל DNA */
export const FILM_CRITERIA = {
  'sb.hook': 'hook: the first 2 seconds stop the scroll with a specific, surprising image of this story (not a logo, not a generic establishing shot).',
  'sb.illustrate': 'illustrate: every shot shows what its own narration line says, so a viewer with the sound off still understands the claim; every shot has a job.',
  'sb.story': 'story logic: shots follow cause and effect, one main character, nothing that could be cut without loss, the end lands on the product and the call to action.',
  'sb.generic': 'specific, not generic AI: the people, actions, places and props of THIS brief, never stock moments (smiling family on a sofa, the light-blue shirt, an empty modern office).',
  'sb.camera': 'camera: shot size, height and direction change between neighbours; lens by role (24-28mm for space, 35mm for action, 50-85mm for faces); every move motivated by the action; push-in at most once in the film; no static talking shot.',
  'sb.continuity': 'continuity: same person, age, wardrobe, product and room across shots; eye-lines and screen direction hold; one light logic.',
  'sb.producible': 'producible: one main action per shot that the chosen model can render inside the shot length; flag hands on small objects, readable text, real screens, crowds, fast motion and faces far from camera (under 150px), each with a safer alternative.',
  'sb.realism': 'real and dignified: modern, clean, well-kept people and places, populated backgrounds, reactions only with a visible cause.',
} as const;
type FilmId = keyof typeof FILM_CRITERIA;
const FILM_IDS = Object.keys(FILM_CRITERIA) as FilmId[];

const s0 = { type: 'string' } as const;
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['score', 'summary', 'criteria', 'issues'],
  properties: {
    score: { type: 'number' },
    summary: s0,
    criteria: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'score', 'note'], properties: { id: { type: 'string', enum: FILM_IDS }, score: { type: 'number' }, note: s0 } },
    },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['shot', 'severity', 'ruleId', 'issue', 'quote', 'fix'],
        properties: { shot: { type: ['integer', 'null'] }, severity: { type: 'string', enum: ['fail', 'warn'] }, ruleId: s0, issue: s0, quote: s0, fix: s0 },
      },
    },
  },
} as const;

const SYSTEM_HEAD = [
  "You are the storyboard supervisor of a small studio that makes cinematic Hebrew AI commercials. Another model drew this storyboard; you did not. Judge it as a FILM, before a single image is generated: every flaw you miss here is paid for later in generations and in the owner's time.",
  'Read the brief, the script and the owner decisions, then the board shot by shot, then the board as a whole. Be strict and concrete. Praise is useless.',
  'FILM CRITERIA (score each 0-10 with one short Hebrew note):',
];
const SYSTEM_TAIL = [
  'OUTPUT',
  'issues: only real problems, most important first, at most 25. shot = the shot number, or null for a problem of the whole film.',
  'severity "fail" = must be fixed before generating: a broken IRON rule, a shot that does not show its line, a continuity break, something the model cannot produce, a repeated shot, a weak or generic hook, a story that does not hold. "warn" = would make it better.',
  'ruleId = the id of the broken owner rule exactly as written in the checklist (without brackets); otherwise one of the criteria ids above.',
  "quote = the exact words copied from that shot's fields that show the problem; for a shot that fails to show its line, quote the narration line. Empty only for a problem of the whole film.",
  'fix = ONE concrete Hebrew sentence written as an instruction to the person who will rewrite that shot: what to show instead, which shot size, angle, move or action. Never "improve", never a question, never two options.',
  'The problems already measured by code are listed in the user message: do not repeat them.',
  'score = 0-100 for the board as a film; 80 means ready to generate. summary = 2 short Hebrew sentences: the strongest and the weakest point.',
];

/** גרסת השופט (ניסוח + סכמה) */
export const storyboardJudgeHash = (): string => artifactOf(JSON.stringify(SCHEMA), SYSTEM_HEAD.join('\n'), SYSTEM_TAIL.join('\n'), ...Object.values(FILM_CRITERIA));

export interface StoryboardJudge {
  score: number;
  summary: string;
  criteria: Array<{ id: string; score: number; note: string }>;
  issues: QualityIssue[];
  by: string;
}
type Answer = {
  score?: unknown;
  summary?: unknown;
  criteria?: Array<{ id?: unknown; score?: unknown; note?: unknown }>;
  issues?: Array<{ shot?: unknown; severity?: unknown; ruleId?: unknown; issue?: unknown; quote?: unknown; fix?: unknown }>;
};

const clip = (s: unknown, n: number) => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, n);
const shotText = (s: Shot) => FIELDS.map((k) => String(s[k] ?? '')).join(' \n ');

/** ההנחיה לשופט: אישיות הבעלים, הקריטריונים, רשימת ה-DNA (כולל כללי הברזל של העריכה) וההחלטות */
function judgePrompt(ctx: Ctx, projectId: string, l: Loaded, code: QualityIssue[]): { system: string; user: string; ruleIds: string[] } {
  const p = getProject(ctx.db, projectId)!;
  const persona = clip(safe(() => dna.getDoc(ctx, 'persona'), '') ?? '', 1500);
  const checklist = safe(() => dna.dnaChecklist(ctx, projectId, ['storyboard', 'image', 'motion']), '');
  const editIron = safe(() => dna.dnaChecks(ctx, projectId, ['edit']).filter((r) => r.strength === 'iron'), []).slice(0, 12);
  const editLines = editIron.length ? ['EDIT RULES THE BOARD MUST ALREADY RESPECT:', ...editIron.map((r) => `[${r.id}] (IRON) ${clip(r.rule, 220)}`)].join('\n') : '';
  const decisions = safe(() => decisionsText(ctx, projectId), '');
  const system = [
    ...SYSTEM_HEAD,
    ...FILM_IDS.map((id) => `- ${id}: ${FILM_CRITERIA[id]}`),
    persona ? `THE OWNER (his voice, for taste):\n${persona}` : '',
    checklist,
    editLines,
    decisions ? 'OWNER DECISIONS for this film are binding: a shot that contradicts one is a fail.' : '',
    ...SYSTEM_TAIL,
  ]
    .filter(Boolean)
    .join('\n\n');
  const b = p.brief;
  const per = Math.max(180, Math.floor(36_000 / Math.max(1, l.shots.length)));
  const board = l.shots.map((s) => ({
    shot: s.number,
    sec: s.durationSec,
    scene: s.sceneIndex + 1,
    narration: s.narration,
    action: clip(s.action, Math.floor(per / 3)),
    shotType: s.shotType,
    angle: s.cameraAngle,
    lens: s.lens,
    composition: clip(s.composition, 160),
    movement: clip(s.movement, 160),
    lighting: clip(s.lighting, 120),
    character: s.character,
    wardrobe: clip(s.wardrobe, 160),
    consistency: clip(s.consistencyNotes, 200),
    imagePrompt: clip(s.imagePrompt, per),
    animationPrompt: clip(s.animationPrompt, Math.floor(per * 0.6)),
    imageModel: s.imageModel,
    animationModel: s.animationModel || l.input.defaultAnimationModel,
  }));
  const total = Math.round(l.shots.reduce((a, s) => a + (Number(s.durationSec) || 0), 0) * 10) / 10;
  const user = [
    `BRIEF: ${JSON.stringify({ project: p.name, client: p.clientName, videoType: b.videoType, goal: b.goal, product: b.productOrService, audience: b.targetAudience, market: b.targetMarket, keyMessage: b.keyMessage, cta: b.cta, platforms: b.platforms, aspect: l.input.aspect, durationSec: b.durationSec, style: clip(b.visualStyle, 300), tone: b.tone, concept: clip(b.concept, 600), characters: b.characters })}`,
    decisions ? `OWNER DECISIONS:\n${decisions}` : '',
    `SCRIPT (narration by scene):\n${l.input.scenes.map((s, i) => `${i + 1}. ${s.narration}${s.onScreenText ? `  [on screen: ${s.onScreenText}]` : ''}`).join('\n')}`,
    l.input.voiceSec ? `APPROVED VOICE-OVER LENGTH: ${l.input.voiceSec}s` : '',
    `STORYBOARD (${l.shots.length} shots, ${total}s):\n${JSON.stringify(board)}`,
    code.length ? `ALREADY FOUND BY CODE (do not repeat):\n${code.slice(0, 30).map((i) => `- [${i.ruleId}] ${i.issue}`).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const ruleIds = [...`${checklist}\n${editLines}`.matchAll(/^\[([^\]\s]{1,80})\]/gm)].map((m) => m[1]);
  return { system, user, ruleIds };
}

/** תשובת השופט ← ממצאים מאומתים. null = תשובה פגומה (אין ציון תקין או רשימת ממצאים) */
export function parseJudge(answer: unknown, l: Pick<Loaded, 'shots' | 'input'>, ruleIds: string[], fixOf: Map<string, string>, by: string): StoryboardJudge | null {
  const a = (answer && typeof answer === 'object' && !Array.isArray(answer) ? answer : null) as Answer | null;
  const score = typeof a?.score === 'number' ? a.score : Number.NaN;
  if (!a || !Number.isFinite(score) || score < 0 || score > 100 || !Array.isArray(a.issues)) return null;
  const byNumber = new Map(l.shots.map((s) => [s.number, s]));
  const known = new Set<string>([...ruleIds, ...FILM_IDS]);
  const boardText = [...l.shots.map(shotText), ...l.input.scenes.map((s) => `${s.narration} ${s.onScreenText}`)];
  const issues: QualityIssue[] = [];
  for (const raw of a.issues.slice(0, 40)) {
    if (!raw || typeof raw !== 'object') continue;
    const text = clip(raw.issue, 400).replace(/^שוט \d+\s*:\s*/, '');
    if (!text) continue;
    const n = typeof raw.shot === 'number' ? raw.shot : Number.NaN;
    const shot = Number.isFinite(n) ? (byNumber.get(Math.round(n)) ?? null) : null;
    const rid = clip(raw.ruleId, 80).replace(/^\[|\]$/g, '');
    const ruleId = known.has(rid) ? rid : 'sb.judge';
    const quote = clip(raw.quote, 300);
    // ציטוט שלא נמצא בשוט (או בלוח) הוא טענה בלי ראיה: נשאר כהערה, לא פוסל
    const proven = !quote || quotedIn(shot ? [shotText(shot), ...l.input.scenes.map((s) => s.narration)] : boardText, quote);
    const severity: QualityIssue['severity'] = raw.severity === 'warn' || !proven ? 'warn' : 'fail';
    let fix = clip(raw.fix, 400);
    if (fix.length < 8) fix = fixOf.get(ruleId) ?? (shot ? `לבנות את שוט ${shot.number} מחדש בלי הבעיה: ${text}` : `לבנות את הסטורי בורד מחדש בלי הבעיה: ${text}`);
    issues.push({ shotId: shot?.id ?? null, shotNumber: shot?.number ?? null, ruleId, severity, issue: `${shot ? `שוט ${shot.number}: ` : ''}${text}${proven ? '' : ' (הציטוט לא נמצא בשוט)'}`, fix, source: 'llm', level: 'shot' });
  }
  const criteria = (Array.isArray(a.criteria) ? a.criteria : [])
    .filter((c) => !!c && FILM_IDS.includes(String(c.id) as FilmId))
    .map((c) => ({ id: String(c.id), score: Math.max(0, Math.min(10, Number(c.score) || 0)), note: clip(c.note, 240) }));
  return { score: Math.round(score), summary: clip(a.summary, 600), criteria, issues, by };
}

const malformed = (e: unknown) => e instanceof SyntaxError || (e instanceof ProviderError && /json|output|parse|schema|empty|invalid/i.test(e.code));

/** השופט: ChatGPT (את הלוח צייר Claude), ואם אינו זמין Claude. אף אחד = null עם הסיבה */
async function judgeBoard(ctx: Ctx, projectId: string, l: Loaded, code: QualityIssue[]): Promise<{ judge: StoryboardJudge | null; note: string; ruleIds: string[] }> {
  const { system, user, ruleIds } = judgePrompt(ctx, projectId, l, code);
  const fixOf = new Map(
    safe(() => dna.dnaChecks(ctx, projectId, ['storyboard', 'image', 'motion', 'edit']), [])
      .map((r) => [r.id, clip(r.fix, 300)] as [string, string])
      .filter(([, f]) => f.length >= 8),
  );
  let note = 'אין מודל זמין לשיפוט';
  for (const key of ['openai', 'claude']) {
    const p = ctx.providers.text[key] as unknown as (JsonCapableProvider & { isDemo?: boolean }) | undefined;
    if (!p?.isConfigured?.() || typeof p.json !== 'function' || p.isDemo) continue;
    const name = key === 'openai' ? 'ChatGPT' : 'Claude';
    try {
      const r = await p.json<Answer>('storyboard_qa', SCHEMA, system, user);
      const judge = parseJudge(r.data, l, ruleIds, fixOf, `${name}${r.model ? ` (${r.model})` : ''}`);
      if (judge) return { judge, note: '', ruleIds };
      note = `${name} החזיר תשובה לא שלמה`;
    } catch (e) {
      // תקלה זמנית (גשר, רשת) ← המשימה תנסה שוב; תשובה פגומה או ספק שלא מחובר ← השופט הבא
      if (e instanceof ProviderError && e.retryable && !malformed(e)) throw e;
      note = `${name}: ${(e as Error).message.slice(0, 160)}`;
    }
  }
  return { judge: null, note, ruleIds };
}

/* ---------- ההכרעה ---------- */

export const META_SB_MIN_QA = 'storyboard_min_qa';
export const SB_DEFAULT_MIN_QA = 80;
export function storyboardThreshold(ctx: Ctx): number {
  const v = Number(safe(() => metaGet(ctx, META_SB_MIN_QA), null) ?? Number.NaN);
  return Number.isFinite(v) && v >= 60 && v <= 95 ? v : SB_DEFAULT_MIN_QA;
}

export interface BoardVerdict {
  verdict: 'pass' | 'fail' | 'unsure';
  passed: boolean;
  issues: QualityIssue[];
  summary: string;
}

/** הסדר: כשל של קוד או של שופט פוסל; בלי שופט = לא ודאי (לעולם לא עובר); ציון מתחת לרף פוסל עם מה לחזק */
export function decideBoard(code: QualityIssue[], judge: StoryboardJudge | null, threshold: number, why = ''): BoardVerdict {
  const seen = new Set(code.map((i) => `${i.shotId ?? ''}:${i.ruleId}`));
  const issues = [...code, ...(judge?.issues ?? []).filter((i) => i.ruleId === 'sb.judge' || !seen.has(`${i.shotId ?? ''}:${i.ruleId}`))];
  const fails = issues.filter((i) => i.severity === 'fail');
  const order = (list: QualityIssue[]) => [...list.filter((i) => i.severity === 'fail'), ...list.filter((i) => i.severity !== 'fail')].slice(0, 80);
  const head = judge ? `ציון ${judge.score}, הרף ${threshold}` : `בדיקת קוד בלבד (${why || 'אין שופט'})`;
  const tail = judge?.summary ? ` ${judge.summary}` : '';
  if (fails.length) return { verdict: 'fail', passed: false, issues: order(issues), summary: `${fails.length} ממצאים פוסלים. ${head}.${tail}` };
  if (!judge) return { verdict: 'unsure', passed: false, issues: order(issues), summary: `${head}. הלוח לא נבדק כסרט, ולכן לא מאושר לבד` };
  if (judge.score < threshold) {
    const weak = [...judge.criteria].sort((a, b) => a.score - b.score).filter((c) => c.score < 8 && c.note).slice(0, 3);
    const tips = [...weak.map((c) => c.note), ...issues.filter((i) => i.fix).map((i) => i.fix)].slice(0, 4);
    const low: QualityIssue = {
      shotId: null,
      shotNumber: null,
      ruleId: 'sb.score',
      severity: 'fail',
      issue: `הלוח כסרט קיבל ${judge.score}, הרף ${threshold}${weak.length ? `. החלש: ${weak.map((c) => c.id.replace('sb.', '')).join(', ')}` : ''}`,
      fix: tips.join(' · ').slice(0, 480) || 'לחזק את ההוק ואת הקשר בין כל שוט לשורה שלו',
      source: 'llm',
      level: 'shot',
    };
    return { verdict: 'fail', passed: false, issues: order([low, ...issues]), summary: `${head}.${tail}` };
  }
  return { verdict: 'pass', passed: true, issues: order(issues), summary: `${head}.${tail}` };
}

/* ---------- המשימה ---------- */

interface QaRun {
  storyboardId: string;
  artifact: string;
  code: QualityIssue[];
  judge: StoryboardJudge | null;
  note: string;
  ruleIds: string[];
  skipped?: string;
}

async function runQa(ctx: Ctx, job: Job): Promise<QaRun> {
  const id = String(job.payload.storyboardId ?? '');
  const l = load(ctx, job.projectId, id || undefined);
  const empty = (skipped: string): QaRun => ({ storyboardId: id, artifact: '', code: [], judge: null, note: '', ruleIds: [], skipped });
  if (!l) return empty('הסטורי בורד לא נמצא');
  if (l.board.status === 'superseded') return empty('הסטורי בורד הוחלף בגרסה חדשה');
  const artifact = boardArtifact(l.board.id, l.shots, l.voiceKey);
  const code = tuneIssues(ctx, boardIssues(l.input));
  const { judge, note, ruleIds } = await judgeBoard(ctx, job.projectId, l, code);
  return { storyboardId: l.board.id, artifact, code, judge: judge ? { ...judge, issues: tuneIssues(ctx, judge.issues) } : null, note, ruleIds };
}

function persistQa(ctx: Ctx, job: Job, r: QaRun): Record<string, unknown> {
  if (r.skipped) return { skipped: true, reason: r.skipped };
  const l = load(ctx, job.projectId, r.storyboardId);
  // הלוח השתנה בזמן הבדיקה: הדוח לא אומר עליו כלום, והבדיקה הבאה תהיה על הגרסה החדשה
  if (!l || boardArtifact(l.board.id, l.shots, l.voiceKey) !== r.artifact) return { skipped: true, reason: 'הסטורי בורד השתנה בזמן הבדיקה' };
  const v = decideBoard(r.code, r.judge, storyboardThreshold(ctx), r.note);
  const rep = saveQualityReport(ctx, {
    projectId: job.projectId,
    subject: 'storyboard',
    subjectId: r.storyboardId,
    passed: v.passed,
    verdict: v.verdict,
    artifact: r.artifact,
    rulesChecked: [...new Set([...SB_CODE_RULES, ...(r.judge ? [...r.ruleIds, ...FILM_IDS] : [])])],
    score: r.judge?.score ?? null,
    issues: v.issues,
    summary: v.summary,
    by: r.judge ? `${r.judge.by} + קוד` : 'קוד',
  });
  return { storyboardId: r.storyboardId, verdict: rep.verdict, score: rep.score, reportId: rep.id, fails: v.issues.filter((i) => i.severity === 'fail').length };
}

export const storyboardQaHandler: JobHandler<QaRun> = { run: runQa, persist: persistQa };
