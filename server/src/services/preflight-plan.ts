/**
 * התוכנית לפני שלוחצים "הפק": מה יקרה בכל שלב, כמה זה יעלה, איפה עוצרים, מה צריך מחשב דלוק ומה חוסם.
 * הכול ממצב הפרויקט בפועל, בלי LLM ובלי רשת. בדיקת המחשב עצמו (flight) רצה בזמן ההפקה ולא חוסמת תוכנית.
 */
import {
  AUTOPILOT_STEPS,
  AUTOPILOT_STEP_LABELS,
  BRIEF_FIELD_LABELS,
  CREDIT_USD,
  hfCostLabel,
  policyStops,
  validateBrief,
  videoModel,
  type AutopilotPlan,
  type AutopilotPlanStep,
  type AutopilotPolicy,
  type AutopilotStep,
  type Brief,
  type WorkerBeat,
} from '@apos/shared';
import type { Ctx } from '../context.js';
import { parse } from '../db/db.js';
import { currentStoryboard } from '../db/repo.js';
import { workerBeats } from './worker-beats.js';
import { stopsOff } from './autopilot-stops.js';
import { PRESET_FROM, estimateCredits, expectedTakes, type Loaded } from './preflight-facts.js';
import { QUESTIONS, defaultOf, formatConflict, noPeople, type QuestionDef } from './preflight-questions.js';

const meta = (ctx: Ctx, key: string) => (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;

type Engine = 'ok' | 'waiting' | 'none';
/** מנוע הכתיבה: מחובר, מחכה לגשר שכבר היה מחובר פעם, או לא קיים */
function textEngine(ctx: Ctx, id: 'openai' | 'claude', beats: WorkerBeat[]): Engine {
  const t = ctx.providers.text[id];
  if (t && !t.isDemo && t.isConfigured()) return 'ok';
  const seen = beats.find((b) => b.name === (id === 'openai' ? 'gpt' : 'claude'))?.at;
  return seen && meta(ctx, id === 'openai' ? 'bridge_mode' : 'bridge_mode_claude') !== 'off' ? 'waiting' : 'none';
}

const fieldQuestion = (field: keyof Brief): QuestionDef | undefined => QUESTIONS.find((d) => d.field === field);
const label = (field: keyof Brief) => BRIEF_FIELD_LABELS[field] ?? String(field);
const nums = (list: number[]) => `${list.length === 1 ? 'שוט' : 'שוטים'} ${list.slice(0, 12).join(', ')}${list.length > 12 ? ` ועוד ${list.length - 12}` : ''}`;

/** שדות חובה שחסרים באפיון: מה ימולא בברירת מחדל, ומה רק אוהד יכול למלא */
export function briefGaps(f: Loaded): { fillable: Array<keyof Brief>; blocking: Array<keyof Brief> } {
  const missing = validateBrief(f.project.brief).missingRequired.map((m) => m.field);
  const blocking = missing.filter((field) => {
    const def = fieldQuestion(field);
    return !def || !defaultOf(def, f).value;
  });
  return { fillable: missing.filter((m) => !blocking.includes(m)), blocking };
}

/** הסיבה שבדיקת השאלות האחרונה לא הצליחה ('' = הצליחה או לא רצה) */
function gapsSkipped(ctx: Ctx, f: Loaded): string {
  const r = ctx.db.prepare("SELECT status, result, last_error, finished_at FROM jobs WHERE project_id = ? AND type = 'preflight.gaps' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1").get(f.project.id) as
    | { status: string; result: string | null; last_error: string | null; finished_at: string }
    | undefined;
  if (!r || (f.stored.gapsAt && f.stored.gapsAt >= r.finished_at)) return '';
  if (r.status === 'failed') return r.last_error ?? 'תקלה';
  const out = parse<{ skipped?: boolean; reason?: string } | null>(r.result ?? '', null);
  return out?.skipped ? out.reason || 'תקלה' : '';
}

export function planOf(ctx: Ctx, f: Loaded, policy: AutopilotPolicy): AutopilotPlan {
  const { project, work } = f;
  const brief = project.brief;
  const s = project.settings;
  const credits = policy.route === 'credits';
  const est = estimateCredits(work, policy, s);
  const beats = workerBeats(ctx);
  const stops = new Set<AutopilotStep>(policyStops(policy, stopsOff(ctx)).map((x) => (x === 'final' ? 'review' : x)));
  const gaps = project.briefCompletedAt ? { fillable: [], blocking: [] } : briefGaps(f);
  const sb = currentStoryboard(ctx.db, project.id);
  const vo = brief.voiceoverNeeded;
  const scriptDone = f.script === 'approved';
  const boardDone = sb?.status === 'approved';
  const exact = f.answers['existing_concept'] === 'exact';
  const writer = textEngine(ctx, 'openai', beats);
  const board = textEngine(ctx, 'claude', beats);
  const apiWriter = !!ctx.config.openai.apiKey;
  const apiBoard = !!ctx.config.anthropic.apiKey;
  const motion = work.shots.filter((x) => x.motion);
  const manual = work.shots.filter((x) => x.manual);
  const stillTakes = expectedTakes(0.3, policy.shotRetries);
  const clipTakes = expectedTakes(0.6, policy.shotRetries);

  const step = (key: AutopilotStep, what: string, o: { done?: boolean; credits?: number; minutes?: number; needsPc?: boolean } = {}): AutopilotPlanStep => ({
    key,
    label: AUTOPILOT_STEP_LABELS[key],
    what,
    credits: o.done ? 0 : Math.round(o.credits ?? 0),
    stop: !o.done && stops.has(key),
    needsPc: !o.done && !!o.needsPc,
    minutes: o.done ? 0 : Math.round(o.minutes ?? 0),
  });

  const cap = policy.capCredits > 0 ? ` התקרה שכתבת: ${hfCostLabel(policy.capCredits)}.` : '';
  const steps: Record<AutopilotStep, AutopilotPlanStep> = {
    brief: project.briefCompletedAt
      ? step('brief', 'האפיון מוכן', { done: true })
      : step('brief', gaps.fillable.length ? `ממלא לפי ברירות המחדל: ${gaps.fillable.map(label).join(', ')}` : 'האפיון מלא, נסגר', { minutes: 1 }),
    concept:
      brief.concept.trim() || f.script !== 'none' ? step('concept', 'הכיוון כבר נבחר', { done: true }) : step('concept', '3 כיוונים, ניקוד ובחירת החזק', { minutes: 8, needsPc: !apiWriter }),
    script: scriptDone
      ? step('script', 'התסריט מאושר', { done: true })
      : step('script', exact ? 'התסריט שהעלית, מילה במילה, ובדיקה בלבד' : `ChatGPT כותב, בדיקה עצמאית ועד ${policy.scriptRewrites} שכתובים${policy.clientApproval === 'wait' ? ', ואישור לקוח' : ''}`, {
          minutes: exact ? 4 : 10 + policy.scriptRewrites * 4,
          needsPc: !apiWriter,
        }),
    voice: !vo
      ? step('voice', 'בלי קריינות', { done: true })
      : f.voiceTake
        ? step('voice', 'הקריינות מאושרת', { done: true })
        : step('voice', `עד ${policy.voTakes} טייקים, בדיקת הגייה וקצב, ובחירת הטוב`, { minutes: policy.voTakes * 3 }),
    storyboard: boardDone
      ? step('storyboard', 'הסטורי בורד מאושר', { done: true })
      : step('storyboard', sb ? `בדיקה ותיקון של הסטורי בורד הקיים (${work.shots.length} שוטים)` : `כ-${work.shots.length} שוטים, בדיקה ועד ${policy.storyboardRounds} סבבי תיקון`, {
          minutes: (sb ? 4 : 12) + policy.storyboardRounds * 5,
          needsPc: !apiBoard,
        }),
    look:
      est.images.n === 0
        ? step('look', 'לא נדרש, אין תמונות ליצור', { done: true })
        : step('look', noPeople(f) ? 'נעילת מוצר, לוגו ולוק' : 'ליהוק, מאסטר לכל דמות, ונעילת מוצר ולוק', { minutes: noPeople(f) ? 12 : 30, needsPc: true }),
    images:
      est.images.n === 0
        ? step('images', 'אין תמונות ליצור', { done: true })
        : step('images', `${est.images.n} תמונות: קודם שוט ניסיון אחד ובדיקה, ואז השאר`, { credits: credits ? est.images.credits : 0, minutes: est.images.n * stillTakes * (credits ? 1 : 3) + 25, needsPc: true }),
    animation:
      est.clips.n === 0
        ? step('animation', 'אין שוטים להנפיש', { done: true })
        : step(
            'animation',
            credits
              ? `${est.clips.n} קליפים: קודם שוט ניסיון אחד ובדיקה, ואז השאר`
              : `${est.clips.n} קליפים באנלימיטד. הנפשה באנלימיטד עוד לא הוכחה, וייתכן שהמערכת תעצור ותשאל אם לעבור לקרדיטים.${cap}`,
            { credits: credits ? est.clips.credits : 0, minutes: est.clips.n * clipTakes * (credits ? 2 : 8) + 25, needsPc: true },
          ),
    lipsync: work.shots.some((x) => x.lipsyncLeft)
      ? step('lipsync', `${work.shots.filter((x) => x.lipsyncLeft).length} שוטי ליפסינק (Intone): קטע קריינות לכל שוט, שוט ניסיון ובדיקה, ואז השאר. המחיר לא ידוע מראש — שאלת תשלום לפני ההרצה`, { minutes: 20, needsPc: true })
      : step('lipsync', 'אין שוטי ליפסינק', { done: true }),
    motion: motion.length ? step('motion', `${motion.length} שוטי מושן גרפיק בקוד`, { minutes: 15 + motion.length * 6, needsPc: true }) : step('motion', 'אין שוטי מושן', { done: true }),
    sound:
      policy.music === 'none' && !policy.sfx
        ? step('sound', 'בלי מוזיקה ובלי אפקטים', { done: true })
        : step('sound', [policy.music === 'none' ? '' : 'מוזיקה עם פייד בסוף', policy.sfx ? 'אפקטים רק כשיש להם סיבה בתמונה' : ''].filter(Boolean).join(', '), { minutes: 5 }),
    edit: step('edit', `עריכה לפי הקריינות${policy.captions === 'on' ? ', עם כתוביות' : ''}${policy.versions.length ? `, ועוד גרסאות ${policy.versions.join(', ')}` : ''}`, { minutes: 12 + policy.versions.length * 4, needsPc: true }),
    qa: step('qa', `צפייה ובדיקה של הסרטון המלא, ועד ${policy.finalFixRounds} סבבי תיקון`, { minutes: 15 + policy.finalFixRounds * 10, needsPc: true }),
    review: step('review', 'הסרטון אצלך לאישור. השליחה ללקוח תמיד שלך'),
  };
  const list = AUTOPILOT_STEPS.map((k) => steps[k]);
  const total = list.reduce((sum, x) => sum + x.credits, 0);
  const overCap = credits && total > policy.capCredits;

  /* ---------- חוסמים ---------- */
  const blockers: string[] = [];
  if (project.pipelineState !== 'active') blockers.push(project.pipelineState === 'paused' ? 'הפרויקט מושהה. מפעילים אותו ואז מתחילים' : 'הפרויקט עצור. מפעילים אותו ואז מתחילים');
  if (s.generator !== 'higgsfield') blockers.push('מחולל התמונות והווידאו של הפרויקט הוא לא היגספילד. מחליפים בהגדרות הפרויקט');
  if (gaps.blocking.length) blockers.push(`חסר באפיון, ואין לזה ברירת מחדל: ${gaps.blocking.map(label).join(', ')}`);
  if (s.textProvider === 'demo') blockers.push('הפרויקט על תוכן הדגמה. בוחרים מנוע כתיבה בהגדרות');
  if (!scriptDone && !exact && writer === 'none') blockers.push('ChatGPT לא מחובר, אין מי שיכתוב את התסריט');
  if (!boardDone && board === 'none') blockers.push('Claude לא מחובר, אין מי שיבנה את הסטורי בורד');
  const needsVoice = vo && !f.voiceTake;
  const eleven = !!ctx.providers.voice?.isConfigured();
  if (needsVoice && !eleven) blockers.push('ElevenLabs לא מחובר, אין קריינות');
  if (needsVoice && !(policy.voiceId || f.voiceChosen)) blockers.push('לא נבחר קול לקריינות');
  if (exact && f.script === 'none') blockers.push('בחרת "יש תסריט, מילה במילה" ועוד אין תסריט בפרויקט. מעלים אותו בטאב התסריט');
  if (credits && policy.capCredits <= 0) blockers.push('מסלול קרדיטים בלי תקרה. כותבים עד כמה מותר להוציא');
  else if (credits && est.min > policy.capCredits) blockers.push(`גם בלי אף חזרה ההפקה תעלה ${hfCostLabel(Math.ceil(est.min))}, מעל התקרה ${hfCostLabel(policy.capCredits)}. מעלים את התקרה או עוברים לאנלימיטד`);

  /* ---------- אזהרות ---------- */
  const warnings: string[] = [];
  const offline = [
    ['agent', 'Claude Code', true],
    ['hf', 'היגספילד בקרדיטים', credits && est.images.n + est.clips.n > 0],
    ['edit', 'העריכה', true],
  ] as const;
  const off = offline.filter(([name, , needed]) => needed && !beats.find((b) => b.name === name)?.online).map(([, l]) => l);
  if (off.length) warnings.push(`לא מחוברים עכשיו במחשב: ${off.join(', ')}. השלבים שלהם יחכו עד שהמחשב יידלק`);
  if (!scriptDone && writer === 'waiting') warnings.push('הגשר של ChatGPT כבוי עכשיו. הכתיבה תחכה לו');
  if (!boardDone && board === 'waiting') warnings.push('הגשר של Claude כבוי עכשיו. הסטורי בורד יחכה לו');
  if (manual.length) warnings.push(`${nums(manual.map((x) => x.number))} ${manual.length === 1 ? 'צריך' : 'צריכים'} חומר ממך (צילום, הקלטת מסך או קובץ ידני)`);
  if (!credits && est.clips.n > 0) warnings.push('הנפשה באנלימיטד עוד לא הוכחה בהרצה אוטומטית. ייתכן שנעצור לשאול');
  if (overCap && policy.capCredits > 0 && est.min <= policy.capCredits) warnings.push(`עם החזרות הצפויות ההפקה תעלה ${hfCostLabel(total)}, מעל התקרה ${hfCostLabel(policy.capCredits)}. כשמגיעים לתקרה עוצרים ושואלים`);
  if (est.ownerOnly.length) {
    const what = { ask: 'המערכת תעצור ותשאל לפני שמריצים', replace: `יוחלפו ל-${videoModel(s.videoModel).label.split(' · ')[0]}`, allow: `ירוצו בהפקה הזאת, עד ${hfCostLabel(policy.modelCaps.seedance)} על Seedance` }[policy.ownerOnlyModels];
    warnings.push(`${nums(est.ownerOnly)} ב-Seedance, שרק אתה מריץ: ${what}`);
  }
  const unknown = work.shots.filter((x) => x.unknownModel);
  if (credits && unknown.length) warnings.push(`${nums(unknown.map((x) => x.number))}: לא ברור איזה מודל ("${unknown[0].unknownModel.slice(0, 40)}"). המערכת תעצור ותשאל`);
  if (credits && est.overJob.length) warnings.push(`${nums(est.overJob)}: קליפ אחד עולה יותר מ-${policy.maxJobCredits} קרדיטים. המערכת תשאל לפני`);
  if (credits && policy.dailyCredits > 0 && total > policy.dailyCredits) warnings.push(`תקרה יומית של ${hfCostLabel(policy.dailyCredits)}: ההפקה תתפרס על כ-${Math.ceil(total / policy.dailyCredits)} ימים`);
  if (credits) {
    const bal = /balance:\s*([\d.]+)/.exec(beats.find((b) => b.name === 'hf')?.info ?? '');
    const floor = Number(meta(ctx, 'hf_balance_floor') ?? 1000) || 0;
    if (bal && Number(bal[1]) - floor < total) warnings.push(`היתרה בהיגספילד ${Math.round(Number(bal[1]))} קרדיטים וקו העצירה ${floor}. זה לא מספיק להפקה המלאה, ונעצור באמצע`);
  }
  if (policy.trust === 3 && policy.clientApproval === 'wait' && !scriptDone) warnings.push('גם ברמת "עד הסוף" מחכים שהלקוח יאשר את התסריט');
  const conflict = formatConflict(brief.platforms, brief.aspectRatio);
  if (conflict) warnings.push(`פלטפורמה ויחס תמונה שלא מסתדרים: ${conflict}`);
  if (!brief.brandLogo.trim() && !brief.website.trim()) warnings.push('אין לוגו ואין אתר באפיון. כרטיס הסיום ייצא עם שם המותג בלבד');
  if (!eleven && !needsVoice && policy.music === 'auto') warnings.push('ElevenLabs לא מחובר. הסרטון ייצא בלי מוזיקה חדשה');
  if (brief.dueDate.trim() && brief.dueDate < ctx.now().toISOString().slice(0, 10)) warnings.push(`תאריך היעד עבר (${brief.dueDate})`);
  if (project.deliveredAt) warnings.push('הפרויקט כבר מסומן כנמסר');
  const skipped = gapsSkipped(ctx, f);
  if (skipped) warnings.push(`השאלות מהאפיון לא נבדקו: ${skipped}`);

  return {
    steps: list,
    shots: work.shots.length,
    credits: total,
    usd: Math.round(total * CREDIT_USD * 100) / 100,
    capCredits: policy.capCredits,
    overCap,
    capPreset: f.capPreset
      ? {
          ...f.capPreset,
          // התקרה שבתוקף היא זו של הסוג: לא נכתבה תקרה לפרויקט, וההפקה במסלול קרדיטים
          applied: credits && f.saved.capCredits === undefined && !!f.baseFrom.capCredits?.startsWith(PRESET_FROM),
        }
      : null,
    minutes: list.reduce((sum, x) => sum + x.minutes, 0),
    warnings,
    blockers,
  };
}

/** הכללים הקבועים שהבעלים מוותר עליהם בהרצה "עד הסוף". מוצגים לפני ההפעלה ונשמרים איתה */
export function ackOf(f: Pick<Loaded, 'project' | 'voiceTake' | 'script'>, policy: AutopilotPolicy): string[] {
  if (policy.trust !== 3) return [];
  const out: string[] = [];
  if (f.script !== 'approved') out.push('הרעיון והתסריט נבחרים לפי הבדיקה והציון, בלי שאישרת אותם');
  if (f.project.brief.voiceoverNeeded && !f.voiceTake) out.push('הקריינות נבחרת בבדיקה אוטומטית, בלי שהאזנת לה לפני העריכה');
  out.push('הסטורי בורד, הליהוק, הלוק והמוצר ננעלים בלי אישור שלך');
  out.push('ההנפשה מתחילה בלי שאישרת כל תמונה');
  out.push(
    policy.route === 'credits'
      ? `יוצאים עד ${hfCostLabel(policy.capCredits)} בלי לשאול לפני כל סבב. ג'וב מעל ${policy.maxJobCredits} קרדיטים עדיין עוצר`
      : 'סבבי הג׳נרציה באנלימיטד רצים בלי עדכון לפני כל סבב',
  );
  if (policy.ownerOnlyModels === 'allow') out.push(`מותר להריץ Seedance בהפקה הזאת בלי שאתה מריץ, עד ${hfCostLabel(policy.modelCaps.seedance)} על Seedance`);
  if (policy.clientApproval === 'skip') out.push('ממשיכים לקריינות ולתמונות בלי שהלקוח אישר את התסריט');
  return out;
}
