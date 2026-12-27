import { z } from 'zod';

export const shotFieldsSchema = z.object({
  sceneIndex: z.number().int().nonnegative().default(0),
  narration: z.string().default(''),
  durationSec: z.number().nonnegative().default(0),
  action: z.string().default(''),
  shotType: z.string().default(''),
  cameraAngle: z.string().default(''),
  composition: z.string().default(''),
  movement: z.string().default(''),
  lens: z.string().default(''),
  lighting: z.string().default(''),
  colorMood: z.string().default(''),
  character: z.string().default(''),
  wardrobe: z.string().default(''),
  consistencyNotes: z.string().default(''),
  imagePrompt: z.string().default(''),
  animationPrompt: z.string().default(''),
  imageModel: z.string().default(''),
  animationModel: z.string().default(''),
  animationModelReason: z.string().default(''),
  /** שוט שבו דמות על המסך אומרת את הקריינות למצלמה: אחרי ההנפשה עובר ליפסינק (Intone) עם קטע הקריינות שלו */
  lipsync: z.boolean().default(false),
});

export type ShotFields = z.infer<typeof shotFieldsSchema>;

export const shotPatchSchema = shotFieldsSchema.partial().extend({
  previewAssetId: z.string().nullable().optional(),
});

export type ShotApproval = 'pending' | 'approved' | 'needs_revision';

export const SHOT_APPROVAL_LABELS: Record<ShotApproval, string> = {
  pending: 'ממתין לבדיקה',
  approved: 'מאושר',
  needs_revision: 'נדרש תיקון',
};

export interface Shot extends ShotFields {
  id: string;
  storyboardId: string;
  projectId: string;
  number: number;
  approval: ShotApproval;
  revisionNote: string;
  previewAssetId: string | null;
  updatedAt: string;
  /** הוסתר מהסטורי בורד: לא נספר, לא נכנס להפקה ולא מוצג ללקוח. נשמר עם הטייקים שלו וחוזר בלחיצה */
  hidden: boolean;
}

/** שוט ריק (נוסף ב-"+" ועוד לא נכתב): הבקשה הראשונה עליו יוצרת אותו, ולא מתקנת. hasImage = יש לו תמונה מההפקה */
export const isBlankShot = (s: Pick<Shot, 'action' | 'imagePrompt' | 'previewAssetId'>, hasImage: boolean) =>
  !hasImage && !s.previewAssetId && !s.action.trim() && !s.imagePrompt.trim();

export type StoryboardStatus = 'draft' | 'approved' | 'superseded';

export interface Storyboard {
  id: string;
  projectId: string;
  version: number;
  scriptVersionId: string;
  source: 'ai' | 'skeleton' | 'demo';
  provider: string | null;
  model: string | null;
  status: StoryboardStatus;
  createdAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
}

export const REFERENCE_CATEGORIES: Record<string, string> = {
  portrait: 'פורטרט / טקסטורת עור',
  angle: 'זווית וקומפוזיציה',
  pose: 'תנוחת גוף',
  expression: 'מבט והבעה',
  lighting: 'תאורה',
  environment: 'סביבה',
  styling: 'לבוש וסטיילינג',
  product: 'מוצר / מותג',
  fix: 'צורף לתיקון',
  other: 'אחר',
};

/** אימות מקור: לא טוענים "צילום אמיתי" בלי אימות — ברירת מחדל unverified. */
export const VERIFICATION_LABELS: Record<string, string> = {
  unverified: 'לא מאומת',
  likely_real: 'כנראה צילום אמיתי',
  verified_real: 'אומת כצילום אמיתי',
  suspected_ai: 'חשד ל-AI',
};

export const referenceInputSchema = z.object({
  url: z.string().url(),
  imageUrl: z.string().default(''),
  category: z.string().default('other'),
  description: z.string().default(''),
  verification: z.enum(['unverified', 'likely_real', 'verified_real', 'suspected_ai']).default('unverified'),
  matchScore: z.number().min(0).max(10).nullable().default(null),
  qualityScore: z.number().min(0).max(10).nullable().default(null),
  rightsNote: z.string().default(''),
});

export const referencePatchSchema = referenceInputSchema.partial().extend({
  status: z.enum(['candidate', 'approved', 'rejected']).optional(),
});

export interface Reference {
  id: string;
  projectId: string;
  shotId: string;
  url: string;
  imageUrl: string;
  platform: string;
  category: string;
  description: string;
  status: 'candidate' | 'approved' | 'rejected';
  verification: 'unverified' | 'likely_real' | 'verified_real' | 'suspected_ai';
  matchScore: number | null;
  qualityScore: number | null;
  rightsNote: string;
  origin: string;
  createdAt: string;
}

export function detectPlatform(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (/pinterest\./.test(host) || host === 'pin.it') return 'Pinterest';
    if (/unsplash\.com$/.test(host)) return 'Unsplash';
    if (/pexels\.com$/.test(host)) return 'Pexels';
    if (/instagram\.com$/.test(host)) return 'Instagram';
    if (/behance\.net$/.test(host)) return 'Behance';
    if (/flickr\.com$/.test(host)) return 'Flickr';
    if (/shotdeck\.com$/.test(host)) return 'ShotDeck';
    return host;
  } catch {
    return 'unknown';
  }
}

/** ברירות מחדל לכלי יצירה — ניתן לשנות לכל פרויקט ולכל שוט. */
/** שוט מושן גרפיק: נבנה רק בקוד (HTML/Canvas → MP4), אף פעם לא בהיגספילד. היגספילד ופינטרסט — רק רפרנס והשראה. */
export const CODE_MOTION_MODEL = 'מושן גרפיק בקוד';
export const IMAGE_MODEL_OPTIONS = ['Nano Banana 2', 'Nano Banana Pro', 'Seedream 5 Lite', CODE_MOTION_MODEL, 'ידני / אחר'];
/**
 * Kling 4 רץ בהיגספילד (kling4_0); דרך KIE — מוחלף ב-Kling 3.0.
 * Seedance 2.5 ו-Seedance 2.5 Draft — המלצה לייצור בהיגספילד (בדפדפן). מזהי המודלים שלהם ב-KIE / CLI עוד לא אומתו,
 * ולכן בהרצה אוטומטית מהמערכת הם מנותבים ל-Seedance 2.0 (מילת המפתח "seedance").
 */
export const ANIMATION_MODEL_OPTIONS = ['Kling 3.0', 'Kling 4', 'Seedance 2.0', 'Seedance 2.0 Mini', 'Seedance 2.5', 'Seedance 2.5 Draft', CODE_MOTION_MODEL, 'ידני / אחר'];
export const isCodeMotionShot = (s: { imageModel?: string; animationModel?: string }) =>
  [s.imageModel, s.animationModel].some((m) => /מושן גרפיק בקוד|code motion/i.test(m ?? ''));
/** לא נוצר במודל: ידני, צילום אמיתי, חומר של הלקוח, תנועה בעריכה על סטיל, הקלטת מסך */
const NOT_GENERATED = /ידני|\bmanual\b|חומר (גלם|מצולם)|צילום (אמיתי|של הלקוח|לקוח)|\b(client|live|stock|real) footage\b|\bfootage only\b|ken ?burns|edit[- ]only|רק בעריכה|הקלטת מסך|screen recording/i;
/** האם התמונה / הקליפ של השוט נוצרים במודל. שוט שלא — לא נשלח להיגספילד ולא נספר בעלות */
export const isGenerativeShot = (s: { imageModel?: string; animationModel?: string }, kind: 'frame' | 'clip') =>
  !isCodeMotionShot(s) && !NOT_GENERATED.test((kind === 'frame' ? s.imageModel : s.animationModel) ?? '');
