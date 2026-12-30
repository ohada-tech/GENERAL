/**
 * הגדרת שלבי ה-Pipeline. מקור אמת יחיד לשרת ולממשק.
 * availability מבדיל בין שלב שנבנה במערכת לבין שלב שעדיין מתוכנן —
 * כדי שהממשק לא יציג יכולת שלא קיימת בפועל.
 */
export const STAGE_KEYS = [
  'brief',
  'script',
  'storyboard',
  'references',
  'images',
  'animation',
  'audio',
  'editing',
  'delivery',
] as const;

export type StageKey = (typeof STAGE_KEYS)[number];

export type StageAvailability = 'available' | 'planned';

export interface StageDefinition {
  key: StageKey;
  number: string;
  label: string;
  labelEn: string;
  description: string;
  availability: StageAvailability;
  /** באיזה Phase השלב מתוכנן להיבנות */
  phase: number;
  /** אילו אישורים נדרשים לפני מעבר לשלב הבא */
  gates: Array<'internal' | 'client' | 'qc'>;
}

/** כל השלבים שהמנוע עובד לפיהם. הממשק מציג רק את STAGES */
export const ALL_STAGES: StageDefinition[] = [
  {
    key: 'brief',
    number: '01',
    label: 'אפיון ובריף',
    labelEn: 'Project Setup & Brief',
    description: 'מילוי האפיון. סימון "אפיון הושלם" מפעיל את כתיבת התסריט.',
    availability: 'available',
    phase: 1,
    gates: ['internal'],
  },
  {
    key: 'script',
    number: '02',
    label: 'תסריט',
    labelEn: 'Script Writing',
    description: 'ChatGPT כותב, Claude מבקר ומשפר · אישור פנימי ואישור לקוח.',
    availability: 'available',
    phase: 1,
    gates: ['internal', 'client'],
  },
  {
    key: 'storyboard',
    number: '03',
    label: 'סטורי בורד',
    labelEn: 'Storyboard Development',
    description: 'שוטים מפורטים, תמונה לכל שוט ואישור לפני ההנפשה.',
    availability: 'available',
    phase: 1,
    gates: ['internal'],
  },
  {
    key: 'references',
    number: '04',
    label: 'רפרנסים',
    labelEn: 'Reference Research',
    description: 'רפרנסים לכל שוט (לא חובה) — מה שמאושר משמש כתמונת ייחוס.',
    availability: 'available',
    phase: 3,
    gates: ['internal'],
  },
  {
    key: 'images',
    number: '05',
    label: 'יצירת תמונות',
    labelEn: 'Image Generation',
    description: 'תמונה לכל שוט אוטומטית (KIE · Nano Banana), עם רפרנסים מאושרים כתמונות ייחוס.',
    availability: 'available',
    phase: 3,
    gates: ['internal'],
  },
  {
    key: 'animation',
    number: '06',
    label: 'הנפשה',
    labelEn: 'Animation Production',
    description: 'הנפשת כל תמונה מאושרת לקליפ (Kling 3.0 / Seedance 2.0 לפי השוט).',
    availability: 'available',
    phase: 4,
    gates: ['internal'],
  },
  {
    key: 'audio',
    number: '07',
    label: 'קריינות',
    labelEn: 'Audio & Sound Design',
    description: 'קריינות מהתסריט (ElevenLabs) ומוזיקת רקע (Suno).',
    availability: 'available',
    phase: 4,
    gates: ['internal'],
  },
  {
    key: 'editing',
    number: '08',
    label: 'עריכה',
    labelEn: 'Editing & Post-Production',
    description: 'חיבור הקליפים, הקריינות והמוזיקה לסרטון אחד (ffmpeg בשרת).',
    availability: 'available',
    phase: 4,
    gates: ['internal'],
  },
  {
    key: 'delivery',
    number: '09',
    label: 'מסירה',
    labelEn: 'Final Delivery',
    description: 'הסרטון הסופי, שליחה ללקוח והאישור שלו.',
    availability: 'available',
    phase: 5,
    gates: ['qc', 'client'],
  },
];

/**
 * אוהד 30.12: השלבים הם אפיון, תסריט, סטורי בורד, הנפשה, קריינות ומסירה — "זהו".
 * רפרנסים, תמונות ועריכה נשארים במנוע (אישורים, קבצים, היסטוריה), אבל מוצגים בתוך השלב שהם שייכים אליו.
 */
const FOLDED: Partial<Record<StageKey, StageKey>> = { references: 'storyboard', images: 'storyboard', editing: 'delivery' };

/** השלב שהמשתמש רואה: תמונות ← סטורי בורד, עריכה ← מסירה */
export const stageHome = (key: StageKey): StageKey => FOLDED[key] ?? key;

/** ששת השלבים המוצגים, ממוספרים 01–06 */
export const STAGES: StageDefinition[] = ALL_STAGES.filter((s) => !FOLDED[s.key]).map((s, i) => ({ ...s, number: `0${i + 1}` }));

/** גם מפתח של שלב מקופל (זמן עבודה ישן, חסם, הודעה בצ'אט) מקבל את השם והמספר של השלב שמוצג */
export const STAGE_BY_KEY: Record<StageKey, StageDefinition> = Object.fromEntries(
  ALL_STAGES.map((s) => [s.key, { ...STAGES.find((v) => v.key === stageHome(s.key))!, key: s.key }]),
) as Record<StageKey, StageDefinition>;

export const STATUSES = [
  'not_started',
  'in_progress',
  'waiting_internal',
  'waiting_client',
  'needs_revision',
  'blocked',
  'completed',
] as const;

export type Status = (typeof STATUSES)[number];

export const STATUS_LABELS: Record<Status, { he: string; en: string }> = {
  not_started: { he: 'טרם התחיל', en: 'Not Started' },
  in_progress: { he: 'בתהליך', en: 'In Progress' },
  waiting_internal: { he: 'ממתין לאישור שלי', en: 'Waiting for Internal Approval' },
  waiting_client: { he: 'ממתין לאישור לקוח', en: 'Waiting for Client Approval' },
  needs_revision: { he: 'נדרש תיקון', en: 'Needs Revision' },
  blocked: { he: 'חסום', en: 'Blocked' },
  completed: { he: 'הושלם', en: 'Completed' },
};

export type PipelineState = 'active' | 'paused' | 'stopped';

/**
 * השלב שבו הפרויקט "עומד" בפועל — לאן לפתוח אותו בלחיצה.
 * לא השלב הראשון שלא הושלם (שלב ישן פתוח, למשל תסריט שמחכה לאישור, היה מחזיר אחורה),
 * אלא הנקודה הכי רחוקה שהעבודה הגיעה אליה: השלב האחרון שהתחיל.
 * אם הוא כבר הושלם — השלב שאחריו (שם זה מחכה עכשיו).
 */
export function resumeStage(stages: Array<{ key: StageKey; status: string; worked?: boolean }>): StageKey {
  let last = -1;
  stages.forEach((s, i) => {
    // worked: כבר יש תוצרים בשלב (למשל קליפים) גם כשהסטטוס "לא התחיל" כי שלב קודם לא אושר
    if (s.status !== 'not_started' || s.worked) last = i;
  });
  if (last === -1) return stages[0]?.key ?? 'brief';
  if (stages[last].status === 'completed' && last + 1 < stages.length) return stages[last + 1].key;
  return stages[last].key;
}
