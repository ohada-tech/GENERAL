/**
 * בדיקת קריינות אוטומטית: הטייק מתומלל, מושווה לתסריט מילה במילה, ונמדד הקובץ עצמו (סוף חתוך, שקטים).
 * התוצאה נשמרת ב-media.params.voiceQa, והתזמון לכל מילה בתסריט ב-media.params.words. בלי ראיה אין "עובר".
 */
import type { Media, QualityIssue, QualityVerdict, ScriptVersion } from '@apos/shared';
import fs from 'node:fs';
import path from 'node:path';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json } from '../db/db.js';
import { getAssetRow, getMedia, getProject, listScripts } from '../db/repo.js';
import type { JobHandler } from '../jobs/handlers.js';
import type { ScribeResult } from '../providers/elevenlabs.js';
import { ProviderError } from '../providers/types.js';
import { emit } from '../workflow/events.js';
import { setMediaQa } from '../workflow/production.js';
import { enqueueJob } from '../workflow/queue.js';
import { narrationOf, narrationSource, readsText, voiceoverTakes } from '../workflow/voiceover.js';
import { dnaEdit } from './dna.js';
import { artifactOf, saveQualityReport } from './quality.js';
import { dictionary, respellKey, respellSpans, type Respell } from './speech-text.js';
import { alignScript, cleanHeard, scriptWords, timeWords, withoutTags, type HeardWord, type ScriptLine, type ScriptWord, type TimedScriptWord } from './voice-align.js';
import { analyzeVoice, type AudioFacts } from './voice-audio.js';
import { proposeRespell } from './voice-respell.js';

export interface VoiceQaResult {
  passed: boolean;
  score: number;
  /** מילים שהושמטו / נאמרו אחרת */
  problems: Array<{ word: string; heard: string; atSec: number | null; kind: 'missing' | 'wrong' | 'extra' }>;
  /** הצעות כתיב לטייק הבא; כמה הצעות לאותה מילה — הראשונה קודמת */
  respell: Array<{ word: string; say: string }>;
  durationSec: number | null;
  summary: string;
  /** unsure = אין ראיה (לא תומלל, לא נמדד). לעולם לא נחשב עובר */
  verdict?: QualityVerdict;
  issues?: QualityIssue[];
  /** מילים לשנייה */
  wps?: number | null;
  /** חלק התסריט שנשמע נכון (0–1) */
  matched?: number;
  /** מילים ש-2 כתיבים כבר לא פתרו */
  stuck?: string[];
  artifact?: string;
  qaAt?: string;
}

const BY = 'בדיקת קריינות אוטומטית';
const MAX_RUNS = 5;
const RETRY_UNSURE_MS = 10 * 60_000;
const PASS_MATCH = 0.95;
/** מותג / מונח: מתחת לזה נאמר משהו אחר, ומעל השני זה תקין */
const LOOSE_FAIL = 0.4;
const LOOSE_OK = 0.62;

const ts = (ctx: Ctx) => ctx.now().toISOString();
const bare = (s: string) => s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const r2 = (x: number) => Math.round(x * 100) / 100;
/** ערך מדידה מתוך מסמך העריכה של הסטודיו, כשהוא מספר הגיוני */
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
const pairOf = (v: unknown, d: [number, number]): [number, number] => (Array.isArray(v) && v.length === 2 ? [num(v[0], d[0]), num(v[1], d[1])] : d);

/* ---------- מה היה צריך להיאמר ---------- */

/** הטקסט שהטייק אמור להקריא. קובץ שהועלה ביד: התסריט הנוכחי של ההפקה */
export function expectedText(ctx: Ctx, m: Media): string {
  if (m.provider !== 'manual' && m.prompt.trim()) return m.prompt.trim();
  return narrationSource(ctx, m.projectId)?.text ?? '';
}

const artifactFor = (ctx: Ctx, m: Media) => artifactOf('voice', m.id, m.assetId, expectedText(ctx, m));

const scriptFor = (ctx: Ctx, m: Media, text: string): ScriptVersion | null => {
  const all = listScripts(ctx.db, m.projectId).filter((s) => narrationOf(s) === text);
  return all.find((s) => s.id === m.params.scriptId) ?? all[0] ?? null;
};

/** שורות התסריט, עם סימון הקריאה לפעולה (סצנת ה-CTA; אם אין — המשפט האחרון) */
export function voiceLines(text: string, script: ScriptVersion | null): ScriptLine[] {
  let lines: ScriptLine[] = script
    ? script.content.scenes.map((s) => ({ text: s.narration.trim(), cta: /cta/i.test(String(s.storyRole ?? '')) })).filter((l) => /[\p{L}\p{N}]/u.test(l.text))
    : [];
  if (!lines.length) lines = text.split('\n').map((t) => ({ text: t.trim() }));
  lines = lines.filter((l) => /[\p{L}\p{N}]/u.test(l.text));
  if (lines.length && !lines.some((l) => l.cta)) {
    const last = lines.pop()!;
    const sentences = last.text.match(/[^.!?…]+[.!?…]*["'״”)]*/g)?.filter((s) => /[\p{L}\p{N}]/u.test(s)) ?? [last.text];
    // סוף שהוא מילה בודדת ("בואו.") — הקריאה לפעולה היא גם המשפט שלפניו
    const tail = sentences.length > 1 && (sentences.at(-1)!.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 2 ? 2 : 1;
    const head = sentences.slice(0, -tail).join('').trim();
    if (head) lines.push({ text: head });
    lines.push({ text: sentences.slice(-tail).join('').trim(), cta: true });
  }
  return lines;
}

/** שמות שהתמלול לא חייב לאיית: המותג, שמות הדמויות, ומונחים לועזיים או במירכאות */
function terms(ctx: Ctx, projectId: string): string[] {
  const p = getProject(ctx.db, projectId);
  if (!p) return [];
  const product = p.brief.productOrService ?? '';
  return [
    p.clientName,
    ...(p.brief.characters ?? []).map((c) => c.name),
    ...(product.match(/[A-Za-z][A-Za-z0-9+&.'-]*/g) ?? []),
    ...[...product.matchAll(/["״“](.{2,40}?)["״”]/g)].map((m) => m[1]!),
  ]
    .map((t) => String(t ?? '').trim())
    .filter((t) => t.length > 1);
}

interface Expected {
  lines: ScriptLine[];
  words: ScriptWord[];
  loose: boolean[];
  alts: Array<{ from: number; to: number; say: string }>;
  hebrew: boolean;
}

export function expectedWords(ctx: Ctx, m: Media, text: string): Expected {
  const lines = voiceLines(text, scriptFor(ctx, m, text));
  const words = scriptWords(lines);
  const hebrew = (text.match(/[א-ת]/g)?.length ?? 0) > (text.match(/[a-z]/gi)?.length ?? 0);
  const loose = words.map((w) => hebrew && /[a-z]{2}/i.test(w.text));
  const alts: Expected['alts'] = [];
  const own = Array.isArray(m.params.respell) ? (m.params.respell as Respell[]) : [];
  const names = terms(ctx, m.projectId).map((t) => ({ word: t, say: t }));
  lines.forEach((line, li) => {
    const t = withoutTags(line.text);
    const inLine = words.map((w, i) => ({ w, i })).filter((x) => x.w.line === li);
    const hit = (s: { start: number; end: number }) => inLine.filter((x) => x.w.from < s.end && x.w.to > s.start).map((x) => x.i);
    for (const s of respellSpans(t, [own, dictionary(ctx)])) {
      const ids = hit(s);
      if (!ids.length) continue;
      for (const i of ids) loose[i] = true;
      const first = words[ids[0]!]!;
      // אותיות השימוש שלפני המילה נשארות ("ל" + הכתיב)
      const prefix = t.slice(first.from, Math.max(first.from, s.start)).replace(/[^\p{L}\p{N}]/gu, '');
      alts.push({ from: ids[0]!, to: ids.at(-1)!, say: prefix + s.say });
    }
    for (const s of respellSpans(t, [names])) for (const i of hit(s)) loose[i] = true;
  });
  return { lines, words, loose, alts, hebrew };
}

/* ---------- השיפוט (טהור) ---------- */

export interface JudgeInput {
  expected: Expected;
  heard: HeardWord[];
  audio: AudioFacts | null;
  durationSec: number | null;
  plannedSec: number | null;
  /** מסמך העריכה של הסטודיו, קטע voice */
  limits?: Record<string, unknown>;
}

export interface Judged {
  verdict: QualityVerdict;
  score: number;
  matched: number;
  problems: VoiceQaResult['problems'];
  issues: QualityIssue[];
  bad: Array<{ word: string; heard: string }>;
  words: TimedScriptWord[];
  wps: number | null;
  summary: string;
}

export function judgeVoice(input: JudgeInput): Judged {
  const { expected, heard, audio } = input;
  const { words: script, loose, alts, hebrew } = expected;
  const duration = audio?.durationSec ?? input.durationSec;
  const al = alignScript(script, heard, { loose, alts });
  const timed = timeWords(script, al.words, duration);
  const problems: Judged['problems'] = [];
  const issues: QualityIssue[] = [];
  const bad: Judged['bad'] = [];
  const add = (severity: 'fail' | 'warn', ruleId: string, issue: string, fix: string, atSec: number | null = null, level: QualityIssue['level'] = 'voice') =>
    issues.push({ severity, ruleId, issue, fix, source: 'audio', atSec: atSec === null ? null : r2(atSec), level });
  const n = script.length;

  /* מילים */
  // צירוף מותג נשפט כיחידה: מילה אחת שנשמעה אחרת בתוכו לא פוסלת אם הצירוף נשמע
  for (const w of al.words) {
    const s = script[w.i]!;
    const word = bare(s.text);
    const at = timed[w.i]?.start ?? null;
    if (w.status === 'missing') {
      const edge = w.i === 0 || w.i === n - 1;
      const fail = edge || s.cta || !w.light;
      problems.push({ word, heard: '', atSec: at, kind: 'missing' });
      add(fail ? 'fail' : 'warn', w.i === n - 1 ? 'voice.end' : w.i === 0 ? 'voice.start' : 'voice.missing', w.i === n - 1 ? `המילה האחרונה לא נשמעת: "${word}"` : w.i === 0 ? `המילה הראשונה לא נשמעת: "${word}"` : `מילה נבלעה: "${word}"`, 'טייק חדש', at);
      if (!w.light) bad.push({ word, heard: '' });
      continue;
    }
    if (w.status === 'ok') continue;
    if (w.loose) {
      if (w.sim >= LOOSE_OK) continue;
      const fail = w.sim < LOOSE_FAIL;
      problems.push({ word, heard: w.heard, atSec: at, kind: 'wrong' });
      add(fail ? 'fail' : 'warn', 'voice.name', `${fail ? 'שם או מונח נאמר אחרת' : 'כדאי להאזין לשם'}: "${word}" נשמע "${w.heard}"`, fail ? 'טייק חדש בכתיב אחר' : 'להאזין', at);
      if (fail) bad.push({ word, heard: w.heard });
      continue;
    }
    const fail = w.status === 'wrong' && (!w.light || s.cta);
    if (w.status === 'wrong' || !w.light) {
      problems.push({ word, heard: w.heard, atSec: at, kind: 'wrong' });
      add(fail ? 'fail' : 'warn', s.cta && fail ? 'voice.cta' : 'voice.wrong', `"${word}" נשמע "${w.heard}"${s.cta && fail ? ' (בקריאה לפעולה)' : ''}`, fail ? 'טייק חדש בכתיב אחר' : 'להאזין', at);
      if (fail && !w.light) bad.push({ word, heard: w.heard });
    }
  }
  for (const x of al.extras) {
    const tail = x.after === n - 1;
    const fail = x.repeat || tail || (!x.light && x.count >= 2);
    problems.push({ word: '', heard: x.heard, atSec: x.start, kind: 'extra' });
    add(fail ? 'fail' : 'warn', x.repeat ? 'voice.repeat' : 'voice.extra', x.repeat ? `חזרה על מילים: "${x.heard}"` : `נאמר משהו שלא בתסריט: "${x.heard}"`, 'טייק חדש', x.start);
  }
  // אותו שם נשמע שונה בכל פעם
  const names = new Map<string, Array<{ ok: boolean; heard: string }>>();
  for (const w of al.words) if (w.loose && w.status !== 'missing') names.set(respellKey(bare(script[w.i]!.text)), [...(names.get(respellKey(bare(script[w.i]!.text))) ?? []), { ok: w.sim >= LOOSE_OK, heard: w.heard }]);
  for (const [k, list] of names) if (k && list.some((x) => x.ok) && list.some((x) => !x.ok)) add('warn', 'voice.name', `"${k}" לא נאמר באותה צורה לאורך הקריינות (${[...new Set(list.map((x) => bare(x.heard)))].join(', ')})`, 'להאזין', null);

  if (al.matched < PASS_MATCH) add('fail', 'voice.match', `רק ${Math.round(al.matched * 100)}% מהתסריט נשמע נכון`, 'טייק חדש');

  /* סוף חתוך */
  const lastEnd = heard.at(-1)?.end ?? 0;
  let tailKnown = true;
  if (audio?.tail === 'cut') add('fail', 'voice.end', 'הקובץ נגמר באמצע צליל, הסוף נחתך', 'טייק חדש', duration);
  else if (audio?.tail === 'warn') add('warn', 'voice.end', 'הסוף צמוד מאוד, כדאי להאזין למילה האחרונה', 'להאזין', duration);
  else if (!audio || audio.tail === 'unknown') tailKnown = duration !== null && duration - lastEnd >= 0.15;

  /* שקטים */
  const lim = input.limits ?? {};
  const gaps = (lim.gaps && typeof lim.gaps === 'object' ? lim.gaps : {}) as Record<string, unknown>;
  const LIMIT: Record<string, [number, number]> = { none: pairOf(gaps.none, [0.4, 0.8]), comma: pairOf(gaps.comma, [0.7, 1.1]), stop: pairOf(gaps.stop, [1, 1.6]), cta: pairOf(gaps.cta, [0.25, 0.5]) };
  for (let i = 0; i + 1 < n; i++) {
    const a = timed[i]!;
    const b = timed[i + 1]!;
    if (a.p === 0 || b.p === 0) continue;
    const from = (a.start + a.end) / 2;
    const to = (b.start + b.end) / 2;
    const gap = audio
      ? Math.max(0, ...audio.silences.filter((s) => (s.start + s.end) / 2 > from && (s.start + s.end) / 2 < to).map((s) => s.end - s.start))
      : b.start - a.end;
    const s = script[i]!;
    const [warn, fail] = LIMIT[s.cta && script[i + 1]!.cta && s.after === 'none' ? 'cta' : s.after]!;
    const name = s.after === 'none' && loose[i] && loose[i + 1] && gap > 0.25;
    if (gap <= warn && !name) continue;
    // בלי מדידה של הקובץ הזמנים של התמלול לא מספיק מדויקים כדי לפסול
    const isFail = gap > fail && !!audio;
    add(isFail ? 'fail' : 'warn', 'voice.gap', `שקט לא טבעי של ${r2(gap)} שניות בין "${bare(s.text)}" ל"${bare(script[i + 1]!.text)}"`, isFail ? 'טייק חדש' : 'להאזין', a.end);
  }

  /* קצב */
  const known = timed.filter((w) => w.p !== 0);
  const span = known.length > 1 ? known.at(-1)!.end - known[0]!.start : 0;
  const wps = span > 0.5 ? r2(n / span) : null;
  if (wps !== null && n >= 6) {
    const [okLo, okHi] = pairOf(lim.wps, hebrew ? [1.35, 2.9] : [1.8, 3.4]);
    const [lo, hi] = hebrew ? [Math.min(1, okLo), Math.max(3.6, okHi)] : [Math.min(1.3, okLo), Math.max(4.3, okHi)];
    if (wps < okLo || wps > okHi) {
      const fail = wps < lo || wps > hi;
      add(fail ? 'fail' : 'warn', 'voice.pace', `קצב ${wps < okLo ? 'איטי' : 'מהיר'}: ${wps} מילים בשנייה`, fail ? 'טייק חדש' : 'להאזין');
    }
  }

  /* דוברים, אורך */
  const bySpeaker = new Map<string, number>();
  for (const h of heard) if (h.speaker) bySpeaker.set(h.speaker, (bySpeaker.get(h.speaker) ?? 0) + 1);
  if ([...bySpeaker.values()].filter((c) => c / heard.length >= 0.15).length > 1) add('warn', 'voice.speaker', 'נשמעים 2 קולות שונים', 'להאזין');
  if (duration && input.plannedSec && duration > input.plannedSec + 0.5) add('warn', 'voice.length', `הקריינות ${r2(duration)} שניות, והסרטון תוכנן ל-${input.plannedSec}`, 'לקצר את התסריט', null, 'script');

  const fails = issues.filter((x) => x.severity === 'fail').length;
  const warns = issues.length - fails;
  const verdict: QualityVerdict = fails ? 'fail' : tailKnown ? 'pass' : 'unsure';
  if (verdict === 'unsure') add('warn', 'voice.end', 'אי אפשר היה לוודא שהסוף לא נחתך', 'להאזין לסוף');
  let score = Math.round(al.matched * 100 - fails * 8 - warns * 2);
  if (verdict !== 'pass') score = Math.min(score, verdict === 'unsure' ? 70 : 84);
  score = Math.max(0, Math.min(100, score));
  const head = issues.filter((x) => x.severity === 'fail').slice(0, 3).map((x) => x.issue);
  const summary =
    verdict === 'pass'
      ? `הטייק עבר: ${Math.round(al.matched * 100)}% מהמילים, הסוף שלם${warns ? `, ${warns} נקודות להאזנה` : ''}`
      : verdict === 'unsure'
        ? 'המילים תקינות, אבל לא היה אפשר לבדוק שהסוף שלם'
        : `הטייק לא עבר: ${head.join('. ')}${fails > 3 ? ` ועוד ${fails - 3}` : ''}`;
  return { verdict, score, matched: al.matched, problems: problems.slice(0, 60), issues: issues.sort((a, b) => Number(a.severity === 'warn') - Number(b.severity === 'warn')).slice(0, 60), bad, words: timed, wps, summary };
}

/* ---------- בקשה וקריאה ---------- */

/** בדיקה אחת לכל טייק. טייק שכבר נבדק (עבר / לא עבר) לא נבדק שוב כל עוד הקובץ והתסריט לא השתנו */
export function requestVoiceQa(ctx: Ctx, mediaId: string): { jobId: string | null } {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  if (m.kind !== 'voiceover') throw new GateError('הבדיקה הזאת היא לקריינות בלבד', 400);
  if (!m.assetId || m.status === 'generating') return { jobId: null };
  const jobs = ctx.db
    .prepare("SELECT id, status FROM jobs WHERE project_id = ? AND type = 'voice.qa' AND json_extract(payload, '$.mediaId') = ?")
    .all(m.projectId, mediaId) as Array<{ id: string; status: string }>;
  const active = jobs.find((j) => j.status === 'queued' || j.status === 'running');
  if (active) return { jobId: active.id };
  const done = voiceQaOf(ctx, mediaId);
  if (done && done.verdict !== 'unsure') return { jobId: null };
  if (done?.qaAt && ctx.auto && ctx.now().getTime() - Date.parse(done.qaAt) < RETRY_UNSURE_MS) return { jobId: null };
  // טקסט שהשתנה (קובץ שהועלה ביד) הוא בדיקה חדשה, ולכן הוא חלק מהמפתח
  const art = artifactFor(ctx, m);
  const prefix = `voice.qa:media:${mediaId}:${art}:`;
  const tried = (ctx.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE idempotency_key LIKE ?').get(`${prefix}%`) as { n: number }).n;
  if (Number(tried) >= MAX_RUNS) return { jobId: null };
  const { job } = enqueueJob(ctx, { projectId: m.projectId, type: 'voice.qa', payload: { mediaId }, idempotencyKey: `${prefix}${Number(tried) + 1}`, actor: ctx.config.ownerName });
  return { jobId: job.id };
}

/** תוצאת הבדיקה של הקובץ והטקסט הנוכחיים; null = עוד לא נבדק, או שהם השתנו מאז */
export function voiceQaOf(ctx: Ctx, mediaId: string): VoiceQaResult | null {
  const m = getMedia(ctx.db, mediaId);
  const q = m?.params.voiceQa as VoiceQaResult | undefined;
  if (!m || !q || typeof q !== 'object' || !Array.isArray(q.problems)) return null;
  return q.artifact === artifactFor(ctx, m) ? q : null;
}

/** הכתיב לטייק הבא: מה שעבד בטייקים הקודמים נשאר, ומה שנכשל מוחלף בהצעה הבאה */
export function nextRespell(ctx: Ctx, projectId: string): Respell[] {
  const text = narrationSource(ctx, projectId)?.text ?? '';
  const out = new Map<string, Respell>();
  for (const m of voiceoverTakes(ctx, projectId).reverse()) {
    if (!text || !readsText(m, text)) continue;
    const q = voiceQaOf(ctx, m.id);
    if (!q || q.verdict === 'unsure') continue;
    const failed = new Set(q.problems.filter((p) => p.kind !== 'extra').map((p) => respellKey(p.word)));
    for (const r of Array.isArray(m.params.respell) ? (m.params.respell as Respell[]) : []) if (!failed.has(respellKey(r.word))) out.set(respellKey(r.word), r);
    const first = new Set<string>();
    for (const r of q.respell) {
      const k = respellKey(r.word);
      if (first.has(k)) continue;
      first.add(k);
      out.set(k, { word: r.word, say: r.say });
    }
  }
  return [...out.values()];
}

/** הטייק הטוב ביותר לתסריט הנוכחי: טייק מאושר, ואחריו טייק שעבר בדיקה לפי ציון, אורך וקצב. אין כזה — null */
export function pickVoiceTake(ctx: Ctx, projectId: string): { mediaId: string; score: number; reasons: string[] } | null {
  const project = getProject(ctx.db, projectId);
  const text = narrationSource(ctx, projectId)?.text ?? '';
  if (!project || !text) return null;
  const planned = project.brief.durationSec ?? null;
  const voice = dnaEdit(ctx).voice as Record<string, unknown> | undefined;
  const he = /[א-ת]/.test(text);
  const [lo, hi] = pairOf(voice?.wps, he ? [1.5, 2.2] : [2.2, 3]);
  const takes = voiceoverTakes(ctx, projectId).filter((m) => (m.status === 'ready' || m.status === 'approved') && m.assetId && fs.existsSync(getAssetRow(ctx.db, m.assetId)?.stored_path ?? '') && readsText(m, text));
  const list = takes
    .map((m) => ({ m, q: voiceQaOf(ctx, m.id) }))
    .filter((x) => x.m.status === 'approved' || x.q?.verdict === 'pass')
    .map((x) => {
      const dur = x.m.durationSec ?? x.q?.durationSec ?? null;
      const wps = x.q?.wps ?? null;
      return {
        ...x,
        dur,
        wps,
        // בתוך האורך שתוכנן אין הבדל בין קצר לארוך קצת; מעבר לו כל שנייה נחשבת
        off: planned && dur ? Math.max(0, dur - planned) * 2 + Math.max(0, planned - dur) : 0,
        pace: wps === null ? 1 : wps < lo ? lo - wps : wps > hi ? wps - hi : 0,
      };
    })
    .sort(
      (a, b) =>
        Number(b.m.status === 'approved') - Number(a.m.status === 'approved') ||
        Number(b.q?.verdict === 'pass') - Number(a.q?.verdict === 'pass') ||
        (b.q?.score ?? 0) - (a.q?.score ?? 0) ||
        a.off - b.off ||
        a.pace - b.pace ||
        b.m.version - a.m.version,
    );
  const best = list[0];
  if (!best) return null;
  const reasons = [
    best.m.status === 'approved' ? 'טייק מאושר' : '',
    best.q ? best.q.summary : 'לא נבדק אוטומטית',
    best.dur ? `${best.dur} שניות${planned ? ` מתוך ${planned} שתוכננו` : ''}` : '',
    best.wps ? `${best.wps} מילים בשנייה` : '',
  ].filter(Boolean);
  return { mediaId: best.m.id, score: best.q?.score ?? 0, reasons };
}

/* ---------- המשימה ---------- */

interface QaOut {
  mediaId: string;
  assetId: string | null;
  result: VoiceQaResult;
  words: TimedScriptWord[] | null;
}

const asrLanguage = (language: string, hebrew: boolean) => (/^(he|iw|עבר)/i.test(language.trim()) || hebrew ? 'he' : /^(en|אנג)/i.test(language.trim()) ? 'en' : undefined);

/** התמלול נשמר ליד הקובץ: בדיקה חוזרת של אותו טייק לא משלמת שוב */
async function transcript(ctx: Ctx, m: Media, file: string, lang: string | undefined): Promise<ScribeResult> {
  const cache = path.join(ctx.config.dataDir, 'uploads', m.projectId, 'media', `${m.id}.scribe.json`);
  try {
    const c = JSON.parse(fs.readFileSync(cache, 'utf8')) as { assetId?: string; lang?: string; result?: ScribeResult };
    if (c.assetId === m.assetId && c.lang === (lang ?? '') && c.result && Array.isArray(c.result.words) && c.result.words.length) return c.result;
  } catch {
    /* אין מטמון */
  }
  const r = await ctx.providers.voice!.transcribe(fs.readFileSync(file), path.basename(file), lang);
  if (r && Array.isArray(r.words) && r.words.length) {
    try {
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(cache, JSON.stringify({ assetId: m.assetId, lang: lang ?? '', result: r }));
    } catch {
      /* בלי מטמון */
    }
  }
  return r;
}

const unsure = (m: Media, artifact: string, why: string): QaOut => ({
  mediaId: m.id,
  assetId: m.assetId,
  words: null,
  result: {
    passed: false,
    verdict: 'unsure',
    score: 0,
    problems: [],
    respell: [],
    durationSec: m.durationSec,
    summary: why,
    issues: [{ severity: 'warn', ruleId: 'voice.evidence', issue: why, fix: 'להאזין לטייק', source: 'audio', level: 'voice' }],
    artifact,
  },
});

function saveResult(ctx: Ctx, out: QaOut) {
  const m = getMedia(ctx.db, out.mediaId);
  if (!m || m.assetId !== out.assetId) return { skipped: true };
  const r: VoiceQaResult = { ...out.result, qaAt: ts(ctx) };
  const params: Record<string, unknown> = { ...m.params, voiceQa: r };
  if (out.words) params.words = out.words;
  ctx.db.prepare('UPDATE media SET params = ?, updated_at = ? WHERE id = ?').run(json(params), ts(ctx), m.id);
  // פסילה של אדם לא מתבטלת בגלל בדיקה אוטומטית
  const prev = (m.params as { qa?: { verdict?: string; note?: string } }).qa;
  const byPerson = !!prev && prev.verdict === 'fail' && !String(prev.note ?? '').startsWith(BY);
  if (!byPerson) setMediaQa(ctx, m.id, { verdict: r.verdict, note: `${BY}: ${r.summary}`, rules: ['voice.words', 'voice.end', 'voice.gap', 'voice.pace'] });
  saveQualityReport(ctx, {
    projectId: m.projectId,
    subject: 'voice',
    subjectId: m.id,
    passed: r.passed,
    verdict: r.verdict,
    artifact: r.artifact,
    rulesChecked: r.verdict === 'unsure' && !out.words ? [] : ['voice.words', 'voice.cta', 'voice.start', 'voice.end', 'voice.extra', 'voice.gap', 'voice.pace', 'voice.name'],
    score: out.words ? r.score : null,
    issues: (r.issues ?? []).map((x) => ({ ...x, mediaId: m.id })),
    summary: r.summary,
    by: BY,
  });
  emit(ctx, { projectId: m.projectId, type: 'voice.qa', actor: BY, message: `קריינות טייק ${m.version}: ${r.summary}`, payload: { mediaId: m.id, verdict: r.verdict, score: r.score } });
  return { mediaId: m.id, verdict: r.verdict, score: r.score };
}

export const voiceQaHandler: JobHandler<QaOut> = {
  async run(ctx, job) {
    const m = getMedia(ctx.db, String(job.payload.mediaId ?? ''));
    if (!m || m.kind !== 'voiceover') throw new GateError('הטייק נמחק');
    const artifact = artifactFor(ctx, m);
    const text = expectedText(ctx, m);
    const project = getProject(ctx.db, m.projectId)!;
    const file = m.assetId ? getAssetRow(ctx.db, m.assetId)?.stored_path : null;
    if (!text) return unsure(m, artifact, 'אין תסריט להשוות אליו');
    if (!file || !fs.existsSync(file)) return unsure(m, artifact, 'קובץ הקריינות לא נמצא בשרת');
    const voice = ctx.providers.voice;
    if (!voice?.isConfigured() || typeof voice.transcribe !== 'function') return unsure(m, artifact, 'התמלול לא מחובר, אי אפשר לבדוק את הטייק');
    const expected = expectedWords(ctx, m, text);
    if (!expected.words.length) return unsure(m, artifact, 'אין מילים להשוות אליהן');
    let heard: HeardWord[];
    let scribe: ScribeResult;
    try {
      scribe = await transcript(ctx, m, file, asrLanguage(project.brief.language ?? '', expected.hebrew));
      heard = cleanHeard(scribe?.words);
    } catch (e) {
      // תקלה זמנית: התור ינסה שוב. סירוב: אין ראיה
      if (!(e instanceof ProviderError) || e.retryable) throw e;
      return unsure(m, artifact, `התמלול נכשל: ${e.message}`);
    }
    if (!heard.length) return unsure(m, artifact, 'התמלול חזר ריק');
    if (!heard.some((h) => h.end > h.start)) return unsure(m, artifact, 'התמלול חזר בלי זמנים');
    const heardText = heard.map((h) => h.text).join(' ');
    if (expected.hebrew && (heardText.match(/[א-ת]/g)?.length ?? 0) < (heardText.match(/\p{L}/gu)?.length ?? 0) * 0.4) return unsure(m, artifact, 'התמלול חזר בשפה אחרת, אי אפשר להשוות');
    const audio = await analyzeVoice(file);
    const edit = dnaEdit(ctx).voice;
    const j = judgeVoice({
      expected,
      heard,
      audio,
      durationSec: m.durationSec,
      plannedSec: project.brief.durationSec ?? null,
      limits: edit && typeof edit === 'object' && !Array.isArray(edit) ? (edit as Record<string, unknown>) : undefined,
    });
    // טייק אחר לגמרי (תסריט אחר) לא מתקנים בכתיב
    const earlier = voiceoverTakes(ctx, m.projectId).map((t) => (Array.isArray(t.params.respell) ? (t.params.respell as Respell[]) : []));
    const fix = j.verdict === 'fail' && j.matched >= 0.5 ? await proposeRespell(ctx, j.bad, earlier) : { respell: [], stuck: [] };
    return {
      mediaId: m.id,
      assetId: m.assetId,
      words: j.words,
      result: {
        passed: j.verdict === 'pass',
        verdict: j.verdict,
        score: j.score,
        problems: j.problems,
        respell: fix.respell,
        durationSec: audio ? r2(audio.durationSec) : m.durationSec,
        summary: j.summary,
        issues: j.issues,
        wps: j.wps,
        matched: r2(j.matched),
        stuck: fix.stuck,
        artifact,
      },
    };
  },
  persist: (ctx, _job, r) => saveResult(ctx, r),
  onFinalFail(ctx, job, err) {
    const m = getMedia(ctx.db, String(job.payload.mediaId ?? ''));
    if (m?.kind !== 'voiceover' || !m.assetId) return;
    saveResult(ctx, unsure(m, artifactFor(ctx, m), `הבדיקה לא הושלמה: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300)));
  },
};
