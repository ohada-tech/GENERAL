/**
 * ה-DNA הקריאטיבי: שיקול הדעת של הבעלים ככללים שאפשר לכתוב לפיהם ולבדוק לפיהם.
 * התוכן עצמו (כללים, דוגמאות, לקוחות) חי רק במסד הנתונים ונטען דרך ה-API — אף פעם לא בקוד (הריפו ציבורי).
 */
import { z } from 'zod';

export const DNA_STAGES = ['brief', 'concept', 'script', 'voice', 'storyboard', 'image', 'motion', 'audio', 'edit', 'delivery', 'process'] as const;
export type DnaStage = (typeof DNA_STAGES)[number];
export const DNA_STAGE_LABELS: Record<DnaStage, string> = {
  brief: 'אפיון',
  concept: 'רעיון',
  script: 'תסריט',
  voice: 'קריינות',
  storyboard: 'סטורי בורד',
  image: 'תמונות',
  motion: 'הנפשה',
  audio: 'מוזיקה וסאונד',
  edit: 'עריכה',
  delivery: 'מסירה',
  process: 'תהליך',
};

/** iron = הפרה פוסלת · strong = כמעט תמיד · prefer = העדפה, הרעיון קודם */
export const DNA_STRENGTHS = ['iron', 'strong', 'prefer'] as const;
export type DnaStrength = (typeof DNA_STRENGTHS)[number];
export const DNA_STRENGTH_LABELS: Record<DnaStrength, string> = { iron: 'חוק ברזל', strong: 'חזק', prefer: 'העדפה' };

/** איך בודקים: בקוד, בטקסט (LLM), בעיניים (פריימים), באוזן, או רק הבעלים */
export const DNA_CHECK_HOW = ['code', 'text', 'vision', 'audio', 'human'] as const;
export type DnaCheckHow = (typeof DNA_CHECK_HOW)[number];
export const DNA_CHECK_LABELS: Record<DnaCheckHow, string> = { code: 'בדיקה בקוד', text: 'קריאה', vision: 'צפייה', audio: 'האזנה', human: 'רק אתה' };

export const DNA_STATUSES = ['active', 'candidate', 'off'] as const;
export type DnaStatus = (typeof DNA_STATUSES)[number];
export const DNA_STATUS_LABELS: Record<DnaStatus, string> = { active: 'פעיל', candidate: 'מועמד', off: 'כבוי' };

export interface DnaRule {
  id: string;
  stage: DnaStage;
  area: string;
  /** studio = תמיד · genre:<id> = סוג סרטון · client:<שם> = לקוח אחד · project:<id> = החלטה של פרויקט אחד */
  scope: string;
  strength: DnaStrength;
  rule: string;
  why: string;
  evidence: string;
  evidenceCount: number;
  check: string;
  checkHow: DnaCheckHow;
  fix: string;
  /** review = סקירת ההיסטוריה · feedback = נלמד מהערה חדשה · owner = נכתב ידנית */
  origin: 'review' | 'feedback' | 'owner';
  status: DnaStatus;
  ownerEdited: boolean;
  /** כלל פעיל שהמועמד הזה סותר (דורש החלטה) */
  conflictsWith: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

const str = (max: number) => z.string().trim().max(max).default('');

/** ייבוא סלחני: ערך לא מוכר נופל לברירת מחדל, כלל בלי טקסט נזרק */
export const dnaRuleInputSchema = z.object({
  id: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'מזהה כלל: אותיות לטיניות, ספרות, נקודה ומקף'),
  stage: z.enum(DNA_STAGES),
  area: str(60),
  scope: z
    .string()
    .trim()
    .max(120)
    .default('studio')
    .refine((s) => s === 'studio' || /^genre:[a-z0-9-]+$/.test(s) || /^client:.+/.test(s) || /^project:.+/.test(s), 'היקף: studio / genre:<id> / client:<שם> / project:<id>'),
  strength: z.enum(DNA_STRENGTHS).default('prefer'),
  rule: z.string().trim().min(4).max(600),
  why: str(600),
  evidence: str(1200),
  evidenceCount: z.number().int().min(0).max(999).default(1),
  check: str(500),
  checkHow: z.enum(DNA_CHECK_HOW).default('text'),
  fix: str(500),
  status: z.enum(DNA_STATUSES).optional(),
});
export type DnaRuleInput = z.infer<typeof dnaRuleInputSchema>;

/** מסמכי DNA: persona = מי המנהל הקריאטיבי; genres = סוגי סרטונים; pronunciation = איך כותבים ל-TTS; policy = גבולות; defaults = תשובות סטודיו קבועות לשאלות המקדימות (JSON); edit = מדידות העריכה (JSON) */
export const DNA_DOC_KEYS = ['persona', 'genres', 'pronunciation', 'policy', 'conflicts', 'defaults', 'edit'] as const;
export type DnaDocKey = (typeof DNA_DOC_KEYS)[number];

export const dnaGenreSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9-]+$/),
  label: z.string().trim().min(1),
  keywords: z.array(z.string().trim().min(2)).default([]),
  note: z.string().default(''),
});
export type DnaGenre = z.infer<typeof dnaGenreSchema>;

/** מילה בתסריט ← איך לכתוב אותה ל-TTS (הכתוביות נשארות לפי התסריט) */
export const pronunciationSchema = z.object({ word: z.string().trim().min(1), say: z.string().trim().min(1), note: z.string().default('') });
export type Pronunciation = z.infer<typeof pronunciationSchema>;

/** ברירות מחדל של הסטודיו: נענות פעם אחת ותקפות לכל פרויקט, עד שמשנים */
export const dnaDefaultsSchema = z.object({
  policy: z.record(z.string(), z.unknown()).default({}),
  answers: z.record(z.string(), z.string()).default({}),
});
export type DnaDefaults = z.infer<typeof dnaDefaultsSchema>;

export interface DnaEvidence {
  id: string;
  ruleId: string;
  projectId: string | null;
  text: string;
  createdAt: string;
}

export interface DnaOverview {
  rules: DnaRule[];
  docs: Partial<Record<DnaDocKey, string>>;
  counts: { active: number; candidate: number; off: number; iron: number };
  updatedAt: string | null;
}

/** כלל לבדיקה (מה ששופט QA מקבל) */
export interface DnaCheck {
  id: string;
  stage: DnaStage;
  strength: DnaStrength;
  rule: string;
  check: string;
  fix: string;
}
