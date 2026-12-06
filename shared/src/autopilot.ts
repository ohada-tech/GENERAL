/**
 * הטייס האוטומטי: מאפיון לסרטון גמור. כאן רק הטיפוסים, התוויות והגבולות המשותפים לשרת ולממשק.
 * השלבים נגזרים ממצב הפרויקט בפועל — הטייס לא מחזיק "אמת" משלו.
 */
import { z } from 'zod';
import type { Brief } from './brief.js';

export const AUTOPILOT_STEPS = ['brief', 'concept', 'script', 'voice', 'storyboard', 'look', 'images', 'animation', 'lipsync', 'motion', 'sound', 'edit', 'qa', 'review'] as const;
export type AutopilotStep = (typeof AUTOPILOT_STEPS)[number];
export const AUTOPILOT_STEP_LABELS: Record<AutopilotStep, string> = {
  brief: 'אפיון',
  concept: 'רעיון',
  script: 'תסריט',
  voice: 'קריינות',
  storyboard: 'סטורי בורד',
  look: 'דמויות ולוק',
  images: 'תמונות',
  animation: 'הנפשה',
  lipsync: 'ליפסינק',
  motion: 'מושן גרפיק',
  sound: 'מוזיקה וסאונד',
  edit: 'עריכה',
  qa: 'בדיקה סופית',
  review: 'אצלך לאישור',
};

/** נקודות שבהן הטייס עוצר ושואל — לפי רמת האמון שנבחרה מראש */
export const AUTOPILOT_STOPS = {
  concept: 'בחירת הרעיון',
  script: 'אישור התסריט',
  voice: 'אישור הקריינות',
  storyboard: 'אישור הסטורי בורד',
  look: 'אישור הדמויות והלוק',
  images: 'אישור התמונות לפני הנפשה',
  final: 'אישור הסרטון לפני שהוא יוצא ללקוח',
} as const;
export type AutopilotStop = keyof typeof AUTOPILOT_STOPS;

export const TRUST_LEVELS = [1, 2, 3] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];
export const TRUST_LABELS: Record<TrustLevel, { label: string; what: string }> = {
  1: { label: 'ליווי צמוד', what: 'עוצר בכל צומת יצירתי ומחכה לאישור שלך' },
  2: { label: '3 תחנות', what: 'עוצר בתסריט, בתמונות לפני ההנפשה ובסרטון הסופי' },
  3: { label: 'עד הסוף', what: 'רץ לבד בתוך התקרה ועוצר רק בסרטון הסופי או בהחלטה שאין לה תשובה' },
};
export const TRUST_STOPS: Record<TrustLevel, AutopilotStop[]> = {
  1: ['concept', 'script', 'voice', 'storyboard', 'look', 'images', 'final'],
  2: ['script', 'images', 'final'],
  3: ['final'],
};
/** תחנות שרק הבעלים עונה עליהן (לא סשן עם הטוקן) */
export const PROTECTED_STOPS: readonly AutopilotStop[] = ['images', 'final'];
/** תחנות שאף פעם לא ממשיכים מהן לבד, גם כשההמשך חינם */
export const ALWAYS_WAIT_STOPS: readonly AutopilotStop[] = ['final'];
/**
 * תחנות מוגנות שמותר להמשיך מהן לבד אחרי שעה בלי תשובה, רק כשמה שבא אחריהן לא מוציא קרדיט
 * (אנלימיטד, ובלי עבודה בקרדיטים בתור). אם ההמשך עולה כסף — מחכים.
 */
export const FREE_TIMEOUT_STOPS: readonly AutopilotStop[] = ['images', 'look'];
/** הבעלים יכול להוריד מהסטודיו רק תחנות שאינן הסרטון הסופי */
export const REMOVABLE_STOPS: readonly AutopilotStop[] = ['concept', 'script', 'voice', 'storyboard', 'look', 'images'];
/** מצב צל: כמה תשובות אחרונות נבדקות, וכמה מהן צריכות להסכים עם ההמלצה כדי להציע להוריד תחנה */
export const SHADOW_WINDOW = 20;
export const SHADOW_AGREE = 18;
/** שוט יחיד שעולה יותר מזה (קרדיטים) תמיד עוצר ושואל — גם כשהתקרה גבוהה */
export const CREDIT_USD = 0.04;

/* ---------- משפחות מודלים: תקרה נפרדת לכל משפחה ---------- */

export const MODEL_FAMILIES = ['seedance', 'kling', 'image', 'other'] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];
/** המשפחות שיש להן תקרה משלהן בהפקה (לשאר — רק התקרה הכוללת) */
export const CAPPED_FAMILIES = ['seedance', 'kling', 'image'] as const;
export type CappedFamily = (typeof CAPPED_FAMILIES)[number];
export const MODEL_FAMILY_LABELS: Record<ModelFamily, string> = { seedance: 'Seedance', kling: 'Kling', image: 'מודלי תמונה', other: 'מודלים אחרים' };
export const DEFAULT_MODEL_CAPS: Record<CappedFamily, number> = { seedance: 500, kling: 200, image: 150 };

const IMAGE_MODEL_RE = /nano[\s_-]*banana|gpt[\s_-]*image|\bsoul\b|flux|seedream|imagen|midjourney|recraft|ideogram|dall[\s_-]*e|\bimage\b|תמונה/i;
/**
 * המשפחה של מודל לפי השם או המזהה שלו. kind=frame (תמונה) הוא תמיד מודל תמונה.
 * שם שלא מזוהה = other (נספר רק בתקרה הכוללת).
 */
export function modelFamily(model: string | null | undefined, kind?: 'frame' | 'clip' | string): ModelFamily {
  const t = String(model ?? '').trim();
  if (/seedance/i.test(t)) return 'seedance';
  if (/kling/i.test(t)) return 'kling';
  if (kind === 'frame' || IMAGE_MODEL_RE.test(t)) return 'image';
  return 'other';
}
export const isCappedFamily = (f: ModelFamily): f is CappedFamily => (CAPPED_FAMILIES as readonly string[]).includes(f);

/* ---------- תקרה לפי סוג הסרטון ---------- */

export const CAP_PRESETS = {
  ad_kling: { credits: 400, label: 'מודעה ב-Kling' },
  ad_seedance: { credits: 750, label: 'מודעה עם Seedance' },
  lipsync_seedance: { credits: 800, label: 'ליפסינק עם Seedance' },
  app_cinematic: { credits: 1000, label: 'אפליקציה וקולנוע' },
  product_character: { credits: 1500, label: 'מוצר עם דמות' },
} as const;
export type CapPresetId = keyof typeof CAP_PRESETS;

/** מדיניות ההפקה: מה שאוהד קבע בשאלות המקדימות. ברירות המחדל שמרניות — שום הוצאה בלי תקרה שהוא כתב */
export const autopilotPolicySchema = z.object({
  trust: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  /** unlimited = חינם ואיטי בדפדפן; credits = CLI בקרדיטים, רק עד התקרה */
  route: z.enum(['unlimited', 'credits']).default('unlimited'),
  /** תקרת קרדיטים של היגספילד לכל ההפקה. 0 = לא מוציאים קרדיט */
  capCredits: z.number().min(0).max(20_000).default(0),
  /** ג'וב בודד שעולה יותר מזה תמיד עוצר ושואל */
  maxJobCredits: z.number().min(0).max(2_000).default(100),
  /** wait = מחכים שהלקוח יאשר את התסריט; skip = ממשיכים על אישור פנימי בלבד */
  clientApproval: z.enum(['wait', 'skip']).default('wait'),
  /** רף ה-QA של התסריט (מכויל מול תסריטים שאושרו), וכמה נמוך מותר לרדת בלי לשאול אחרי שנגמרו סבבי הכתיבה (0 = לא ממשיכים מתחת לרף) */
  scriptMinQa: z.number().min(0).max(100).default(72),
  scriptAcceptQa: z.number().min(0).max(100).default(0),
  scriptRewrites: z.number().int().min(0).max(4).default(2),
  storyboardRounds: z.number().int().min(0).max(4).default(2),
  shotRetries: z.number().int().min(1).max(5).default(3),
  voTakes: z.number().int().min(1).max(5).default(3),
  finalFixRounds: z.number().int().min(0).max(4).default(2),
  captions: z.enum(['auto', 'on', 'off']).default('auto'),
  sfx: z.boolean().default(true),
  music: z.enum(['auto', 'none']).default('auto'),
  musicBrief: z.string().max(400).default(''),
  grade: z.enum(['none', 'subtle']).default('subtle'),
  /**
   * שוטים במודלים שרק אוהד מריץ (Seedance): allow = הטייס מריץ אותם בתוך התקרה של המשפחה (החלטת הבעלים, 6.12.2026);
   * ask = עוצרים ושואלים; replace = מחליפים במודל ברירת המחדל
   */
  ownerOnlyModels: z.enum(['ask', 'replace', 'allow']).default('allow'),
  /** תקרה לכל משפחת מודלים בהפקה (קרדיטים, נטו אחרי החזרים). מעבר לה — שאלת תשלום */
  modelCaps: z
    .object({
      seedance: z.number().min(0).max(20_000).default(DEFAULT_MODEL_CAPS.seedance),
      kling: z.number().min(0).max(20_000).default(DEFAULT_MODEL_CAPS.kling),
      image: z.number().min(0).max(20_000).default(DEFAULT_MODEL_CAPS.image),
    })
    .default({}),
  /** כמה דקות מחכים לתשובה לפני שממשיכים עם ההמלצה (0 = מחכים תמיד). לא חל על הוצאה, שליחה, התחברות והסרטון הסופי; תחנת התמונות והלוק ממשיכות לבד רק כשמה שאחריהן לא עולה קרדיט */
  answerTimeoutMin: z.number().int().min(0).max(1440).default(60),
  /** בלי התראות בין 00:00 ל-08:00 — השאלה מחכה לבוקר */
  quietHours: z.boolean().default(true),
  /** קרדיטים ביום לכל היותר (0 = רק התקרה הכוללת) */
  dailyCredits: z.number().min(0).max(20_000).default(0),
  /** קול הקריינות (ElevenLabs voice id) ומודל; ריק = מהגדרות הפרויקט */
  voiceId: z.string().max(80).default(''),
  voiceModel: z.string().max(60).default(''),
  /** זום בעריכה: ברירת מחדל — רק תנועת מצלמה שבתוך השוט */
  editZoom: z.boolean().default(false),
  /** יחסי תמונה נוספים מעבר ליחס הראשי (למשל 16:9, 4:5) */
  versions: z.array(z.string().max(8)).max(4).default([]),
  /** מי מאשר אצל הלקוח (לתצוגה בלבד; שום דבר לא נשלח) */
  approver: z.string().max(120).default(''),
  /**
   * מעבר ריאליזם על תמונות שכבר אושרו: סוכן בודק כל פריים ב-100% מול רשימת הריאליזם ומציע keep/upgrade/redo,
   * ואוהד בוחר לכל שוט. רק הבעלים מדליק (שדרוג = ג'נרציה חדשה). כשדלוק — תחנת התמונות מחכה תמיד.
   */
  realismPass: z.boolean().default(false),
  /**
   * תקרה לשוט ליפסינק (Intone) בקרדיטים. אין מחיר ידוע מראש, ולכן 0 = שואלים את הבעלים לפני כל הרצה.
   * רק הבעלים מעלה. המחיר בפועל נבדק ב-worker מול התקרה הזו לפני כל יצירה.
   */
  lipsyncCredits: z.number().min(0).max(2_000).default(0),
});
export type AutopilotPolicy = z.infer<typeof autopilotPolicySchema>;
export const defaultPolicy = (): AutopilotPolicy => autopilotPolicySchema.parse({});

/**
 * הגדרות שרק הבעלים מרחיב (כסף, תחנות, מסלול, מודל של הבעלים, ויתור על הלקוח): המפתחות שהשינוי מ-before ל-after מרחיב.
 * החמרה (תקרה נמוכה יותר, יותר תחנות) מותרת גם לסשן עם הטוקן.
 */
export function policyLoosened(before: AutopilotPolicy, after: AutopilotPolicy): string[] {
  const out: string[] = [];
  if (after.capCredits > before.capCredits) out.push('capCredits');
  if (before.dailyCredits > 0 && (after.dailyCredits === 0 || after.dailyCredits > before.dailyCredits)) out.push('dailyCredits');
  if (after.maxJobCredits > before.maxJobCredits) out.push('maxJobCredits');
  if (CAPPED_FAMILIES.some((f) => after.modelCaps[f] > before.modelCaps[f])) out.push('modelCaps');
  if (after.trust > before.trust) out.push('trust');
  if (after.route === 'credits' && before.route !== 'credits') out.push('route');
  if (after.ownerOnlyModels === 'allow' && before.ownerOnlyModels !== 'allow') out.push('ownerOnlyModels');
  if (after.clientApproval === 'skip' && before.clientApproval !== 'skip') out.push('clientApproval');
  if (after.realismPass && !before.realismPass) out.push('realismPass');
  if (after.lipsyncCredits > before.lipsyncCredits) out.push('lipsyncCredits');
  return out;
}
/** התחנות בפועל: לפי רמת האמון, בלי תחנות שהבעלים הוריד מברירת המחדל של הסטודיו (הסרטון הסופי תמיד נשאר) */
export const policyStops = (p: Pick<AutopilotPolicy, 'trust'>, off: readonly AutopilotStop[] = []): AutopilotStop[] =>
  TRUST_STOPS[p.trust].filter((s) => ALWAYS_WAIT_STOPS.includes(s) || !off.includes(s));

/** מצב צל לתחנה: כמה מתוך 20 התשובות האחרונות של הבעלים (בכל הפרויקטים) הסכימו עם ההמלצה */
export interface StopAgreement {
  stop: AutopilotStop;
  label: string;
  /** כמה תשובות נבדקו (עד 20) וכמה מהן הסכימו */
  total: number;
  agreed: number;
  /** 18 מתוך 20 ומעלה: מציעים להוריד את התחנה מברירת המחדל של הסטודיו (רק בלחיצה של הבעלים) */
  suggest: boolean;
  /** התחנה כבר הורדה מברירת המחדל של הסטודיו */
  off: boolean;
}

export type AutopilotStatus = 'running' | 'waiting' | 'paused' | 'done' | 'stopped';
export const AUTOPILOT_STATUS_LABELS: Record<AutopilotStatus, string> = {
  running: 'עובד',
  waiting: 'מחכה',
  paused: 'מושהה',
  done: 'הושלם',
  stopped: 'נעצר',
};
/** למי / למה הטייס מחכה */
export type AutopilotWait = '' | 'owner' | 'client' | 'job' | 'worker';

/** gate = תחנת אישור · choice = בחירה · info = מידע חסר · payment = הוצאה · ops = תקלה טכנית שצריך אותך */
export const QUESTION_TYPES = ['gate', 'choice', 'info', 'payment', 'ops'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/** סיבות קצרות לבקשת תיקון — לחיצה במקום כתיבה, ומקור ללמידה */
export const REASON_CHIPS = ['לא דומה', 'המוצר', 'טקסט', 'אנטומיה', 'גנרי', 'מצלמה', 'קצב', 'הגייה', 'לא מה שביקשתי'] as const;

export interface AutopilotQuestion {
  /** מזהה יציב של ההחלטה (למשל script:<id>) — תשובה אחת לכל החלטה */
  key: string;
  type: QuestionType;
  step: AutopilotStep;
  /** התחנה, אם זו תחנת אישור */
  stop: AutopilotStop | null;
  title: string;
  text: string;
  options: Array<{ id: string; label: string; primary?: boolean; danger?: boolean }>;
  /** ההמלצה של המערכת (מזהה אפשרות) ולמה — "מה אוהד היה עונה" */
  recommended: string;
  why: string;
  /** מתי ממשיכים לבד עם ההמלצה; null = מחכים */
  deadline: string | null;
  /** כמה תעלה האפשרות המומלצת */
  cost: { credits: number; usd: number } | null;
  /** מותר לצרף הערה חופשית (נשלחת לסבב התיקון) */
  allowNote: boolean;
  chips: string[];
  /** מה לראות לפני שעונים */
  items: Array<{ label: string; link: string }>;
  link: string;
  /** השוטים שאפשר לכתוב לכל אחד מהם הערה ("לתקן" שנוגע לשוטים מסוימים) */
  shots?: Array<{ shotId: string; number: number; pick?: ShotPick; detail?: string }>;
  /** בחירה לכל שוט (למשל במעבר ריאליזם): האפשרויות, וברירת המחדל לכל שוט ב-shots[].pick */
  shotPicks?: Array<{ id: ShotPick; label: string }>;
}

/**
 * שאלות שמשחררות ג'נרציות בתשלום בלי להיות שאלת תשלום: הפיילוט של הליפסינק ("להמשיך לשאר") והשוטים התקועים ("עוד ניסיונות").
 * כמו כסף ותחנה מוגנת — עונה רק הבעלים, באישור מפורש.
 */
export const OWNER_ONLY_QUESTION_PREFIXES = ['lipsync:pilot:', 'lipsync:stuck:'] as const;
/** החלטה נעולה: כסף, תחנה מוגנת או שחרור של ג'נרציות בתשלום — השרת דורש את הבעלים ואישור מפורש */
export const isLockedQuestion = (q: Pick<AutopilotQuestion, 'type' | 'stop' | 'key'>) =>
  q.type === 'payment' || (q.stop !== null && PROTECTED_STOPS.includes(q.stop)) || OWNER_ONLY_QUESTION_PREFIXES.some((p) => q.key.startsWith(p));

/** בחירה לשוט בודד בשאלה עם בחירה לכל שוט */
export const SHOT_PICKS = ['upgrade', 'redo', 'keep'] as const;
export type ShotPick = (typeof SHOT_PICKS)[number];
export const SHOT_PICK_LABELS: Record<ShotPick, string> = { upgrade: 'לשדרג', redo: 'מחדש', keep: 'להשאיר' };
export const isShotPick = (v: unknown): v is ShotPick => typeof v === 'string' && (SHOT_PICKS as readonly string[]).includes(v);

/** כל החלטה שנשאלה: מה המליצה המערכת, מה נבחר — מצב צל לכיול התחנות */
export interface AutopilotDecision {
  id: string;
  runId: string;
  projectId: string;
  key: string;
  gate: string;
  type: QuestionType;
  recommended: string;
  why: string;
  chosen: string;
  /** owner = בממשק · operator = סשן שהעביר את התשובה של הבעלים · timeout = עבר הזמן והמשיך עם ההמלצה */
  by: 'owner' | 'operator' | 'timeout' | '';
  chips: string[];
  note: string;
  agreed: boolean | null;
  critical: boolean;
  askedAt: string;
  answeredAt: string | null;
}

export type AutopilotStepStatus = 'done' | 'active' | 'waiting' | 'todo' | 'skipped';
export interface AutopilotStepView {
  key: AutopilotStep;
  label: string;
  status: AutopilotStepStatus;
  detail: string;
}

export interface AutopilotLogEntry {
  id: string;
  at: string;
  step: AutopilotStep;
  kind: 'action' | 'qa' | 'fix' | 'wait' | 'owner' | 'done' | 'error' | 'info';
  message: string;
  data?: Record<string, unknown> | null;
}

export interface WorkerBeat {
  name: string;
  at: string;
  online: boolean;
  info: string;
}

export interface AutopilotRunView {
  id: string;
  projectId: string;
  status: AutopilotStatus;
  step: AutopilotStep;
  waitingFor: AutopilotWait;
  reason: string;
  policy: AutopilotPolicy;
  question: AutopilotQuestion | null;
  steps: AutopilotStepView[];
  spentCredits: number;
  log: AutopilotLogEntry[];
  workers: WorkerBeat[];
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/* ---------- שאלות מקדימות ---------- */

export type PreflightSource = 'brief' | 'policy' | 'dna' | 'ai';
export const PREFLIGHT_STAGES = ['brief', 'production', 'creative', 'voice', 'visual', 'music', 'edit', 'gap'] as const;
export type PreflightStage = (typeof PREFLIGHT_STAGES)[number];
export const PREFLIGHT_STAGE_LABELS: Record<PreflightStage, string> = {
  brief: 'מה חסר באפיון',
  production: 'איך להפיק',
  creative: 'רעיון וטון',
  voice: 'קריינות',
  visual: 'דמויות, מוצר ולוק',
  music: 'מוזיקה',
  edit: 'עריכה וסיום',
  gap: 'שאלות שעלו מהאפיון',
};

export interface PreflightQuestion {
  id: string;
  stage: PreflightStage;
  q: string;
  why: string;
  format: 'text' | 'choice' | 'multi' | 'number' | 'bool' | 'voice' | 'link';
  options: Array<{ id: string; label: string }>;
  /** מה יקרה אם לא עונים, ומאיפה ברירת המחדל (למשל "כמו בסרטון הקודם של הלקוח") */
  default: string;
  defaultFrom: string;
  answer: string;
  /** שאלת חובה: בלי תשובה (או ברירת מחדל) לא יוצאים להפקה */
  required: boolean;
  source: PreflightSource;
  /** התשובה נכתבת לשדה באפיון */
  field?: keyof Brief;
  /** התשובה נכתבת למדיניות ההפקה */
  policyKey?: keyof AutopilotPolicy;
}

export interface AutopilotPlanStep {
  key: AutopilotStep;
  label: string;
  what: string;
  credits: number;
  stop: boolean;
  needsPc: boolean;
  minutes: number;
}
export interface AutopilotPlan {
  steps: AutopilotPlanStep[];
  shots: number;
  credits: number;
  usd: number;
  capCredits: number;
  overCap: boolean;
  /** התקרה לפי סוג הסרטון (ברירת המחדל של התקרה); applied = זו התקרה שבתוקף */
  /** studioCap = תקרת ברירת המחדל של הסטודיו, אם נקבעה (התקרה בפועל = הנמוכה מבין השתיים) */
  capPreset: { id: CapPresetId; credits: number; label: string; why: string; studioCap: number | null; applied: boolean } | null;
  minutes: number;
  warnings: string[];
  /** בלי לפתור אותם אי אפשר להתחיל */
  blockers: string[];
}

export interface PreflightView {
  projectId: string;
  questions: PreflightQuestion[];
  policy: AutopilotPolicy;
  requiredLeft: number;
  answered: number;
  gapsAt: string | null;
  gapsRunning: boolean;
  plan: AutopilotPlan;
  ready: boolean;
}

/* ---------- דוחות איכות ---------- */

export const QUALITY_SUBJECTS = ['script', 'voice', 'storyboard', 'images', 'animation', 'final'] as const;
export type QualitySubject = (typeof QUALITY_SUBJECTS)[number];
export interface QualityIssue {
  shotId?: string | null;
  shotNumber?: number | null;
  ruleId?: string;
  severity: 'fail' | 'warn';
  issue: string;
  fix: string;
  source: 'code' | 'llm' | 'vision' | 'audio';
  atSec?: number | null;
  /** מי מתקן: עריכה, שוט, קריינות או מוזיקה */
  level?: 'edit' | 'shot' | 'voice' | 'music' | 'script';
  mediaId?: string | null;
}
export type QualityVerdict = 'pass' | 'fail' | 'unsure';
export interface QualityReport {
  id: string;
  projectId: string;
  subject: QualitySubject;
  subjectId: string;
  round: number;
  passed: boolean;
  /** unsure = לא נבדק עד הסוף / סתירה בין בודקים: לעולם לא נחשב עובר */
  verdict: QualityVerdict;
  /** טביעת אצבע של מה שנבדק — דוח ישן לא מאשר תוכן חדש */
  artifact: string;
  /** מזהי כללי ה-DNA שנבדקו */
  rulesChecked: string[];
  score: number | null;
  issues: QualityIssue[];
  summary: string;
  by: string;
  createdAt: string;
}

/* ---------- מדדים ---------- */

export interface AutonomyMetrics {
  /** פעולות שאוהד עשה ידנית בפרויקט (אישורים, תיקונים, העלאות) */
  interventions: number;
  byKind: Array<{ kind: string; label: string; count: number }>;
  /** הערות תיקון של אוהד / הלקוח */
  corrections: number;
  clientCorrections: number;
  /** תיקונים שהמערכת עשתה לבד לפני שמישהו ביקש */
  selfFixes: number;
  /** שעות מהאפיון לתוצר הסופי (לוח שנה), ושעות עבודה מתועדות */
  leadHours: number | null;
  workHours: number;
  credits: number;
  usd: number;
  firstPass: Array<{ area: string; label: string; total: number; firstPass: number }>;
  qualityScore: number | null;
  autopilot: { runs: number; waits: number; ownerQuestions: number } | null;
  /** עצירות שחיכו לבעלים (כל הודעת "מחכה לך" ושאלה של הטייס), שעות חסומות, וכמה מהן בלילה */
  stops: number;
  blockedHours: number;
  nightStops: number;
  /** הערות שחוזרות על כלל שכבר היה ידוע — מה שהבדיקות היו אמורות לתפוס */
  repeatCorrections: number;
  /** מצב צל: כמה פעמים ההמלצה של המערכת הייתה מה שאוהד בחר */
  gates: GateAgreement[];
  trend: Array<{ week: string; interventions: number; corrections: number; stops: number; delivered: number }>;
  /** מי פעל: אוהד בדפדפן, סשן עם מפתח מפעיל, או לא ידוע (נרשם בשם הבעלים לפני שהיה יומן פעולות) */
  by?: { interventions: AutonomyWhoCount; corrections: AutonomyWhoCount };
}

export interface AutonomyWhoCount {
  owner: number;
  operator: number;
  unknown: number;
}

export interface GateAgreement {
  gate: string;
  label: string;
  total: number;
  agreed: number;
  critical: number;
  /** הסכמה ב-20 האחרונות (0–1); null = אין מספיק */
  last20: number | null;
  /** מותר להפוך את התחנה לאוטומטית: 90% הסכמה ב-20 האחרונות ובלי טעות קריטית */
  canAutomate: boolean;
}

/** היעדים שלפיהם נמדדת כל גרסה של הטייס */
export const AUTONOMY_TARGETS = {
  stopsPerVideo: { base: 22, next: 10, goal: 5 },
  ownerMessages: { base: 94, next: 50, goal: 20 },
  firstPass: { base: 0.3, next: 0.6, goal: 0.9 },
  repeatCorrections: { base: 62, next: 20, goal: 0 },
  blockedHoursMonth: { base: 500, next: 150, goal: 40 },
} as const;
