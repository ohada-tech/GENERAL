import { z } from 'zod';
import type { Brief, BriefValidation } from './brief.js';
import type { PipelineState, StageAvailability, StageKey, Status } from './stages.js';

export const projectSettingsSchema = z.object({
  /** ספק טקסט: collab = מודל אחד כותב והשני מבקר ומשפר; openai/claude = מודל יחיד; demo = תוכן הדגמה מסומן */
  textProvider: z.enum(['collab', 'openai', 'claude', 'demo']).default('collab'),
  /** במצב שיתוף: מי כותב את הטיוטה (השני מבקר ומשפר) */
  collabWriter: z.enum(['openai', 'claude']).default('openai'),
  /** דורס את מודל ברירת המחדל לפרויקט זה (במצב מודל יחיד; ריק = ברירת מחדל מהשרת) */
  textModel: z.string().default(''),
  /** script_only: AI לתסריט בלבד, שוטים נבנים כשלד לעריכה ידנית.
   *  script_and_visual: AI מפתח גם קונספט חזותי ופרומפטים לשוטים. */
  chatgptScope: z.enum(['script_only', 'script_and_visual']).default('script_and_visual'),
  autoGenerateScript: z.boolean().default(true),
  autoGenerateStoryboard: z.boolean().default(true),
  /** כל טייק חדש נבדק לבד ע"י Claude לפני שאוהד מסתכל עליו */
  autoQa: z.boolean().default(true),
  defaultImageModel: z.string().default('Nano Banana 2'),
  defaultAnimationModel: z.string().default('Kling 3.0'),
  /** מי מייצר תמונות וקליפים: kie = אוטומטי דרך KIE; higgsfield = Claude מריץ ב-Higgsfield (Unlimited או קרדיטים) או העלאה ידנית */
  generator: z.enum(['kie', 'higgsfield']).default('kie'),
  /** מסלול בהיגספילד: unlimited = חינם בדפדפן ואיטי (A); credits = מהיר בקרדיטים דרך ה-CLI (B) */
  hfRoute: z.enum(['unlimited', 'credits']).default('unlimited'),
  /** הפקה (05–09) דרך KIE */
  imageModel: z.string().default('nano-banana-2'),
  videoModel: z.string().default('kling-3.0'),
  voiceId: z.string().default('EkK5I93UQWFDigLMpZcX'),
  /** קריינות ומוזיקה: elevenlabs = ישירות מהחשבון שלך (כל הקולות שלך); kie = דרך KIE */
  audioProvider: z.enum(['elevenlabs', 'kie']).default('elevenlabs'),
  /** קול ElevenLabs (מזהה מהחשבון) ומודל הקריינות */
  elevenVoiceId: z.string().default(''),
  elevenModel: z.string().default('eleven_v3'),
  music: z.boolean().default(true),
  /** אישור שלב מפעיל אוטומטית את השלב הבא (העלות מוצגת על כפתור האישור) */
  autoAdvance: z.boolean().default(true),
  /** תקרת עלות יצירה לפרויקט בדולרים — יצירה שתעבור אותה נחסמת */
  budgetUsd: z.number().nonnegative().default(25),
  /** כמה סבבי תיקונים אחרי מסירה כלולים במחיר — מעבר לזה מסומן כחריגה */
  includedRevisionRounds: z.number().int().min(0).max(20).default(2),
  /** חדר תיקונים: offer = המערכת מציעה אותו כשגרסה ראשונה של הסרטון מוכנה; dismissed = אוהד אמר "לא צריך" */
  reviewRoom: z.enum(['offer', 'dismissed']).default('offer'),
  /** מיתוג הקבצים שיוצאים ללקוח: genesis = לוגו Genesis בגדול והשם שלך בקטן; studio = הסטודיו שלך */
  brand: z.enum(['genesis', 'studio']).default('genesis'),
  /** איש הקשר אצל הלקוח — לתזכורת בוואטסאפ */
  contactName: z.string().default(''),
  contactPhone: z.string().default(''),
  /** מתי הוזכר ללקוח בפעם האחרונה (ISO) — התזכורת חוזרת רק 3 ימים אחרי */
  nudgedAt: z.string().default(''),
  /**
   * השלב שהפרויקט הגיע אליו מחוץ למערכת (עריכה בסשן, CapCut וכו׳): כל השלבים שלפניו נחשבים הושלמו.
   * '' = רק מה שקרה במערכת קובע. 'delivery' = העריכה הסתיימה ונשארו תיקוני לקוח לפני מסירה.
   */
  externalStage: z
    .enum(['', 'brief', 'script', 'storyboard', 'references', 'images', 'animation', 'audio', 'editing', 'delivery'])
    .default(''),
});

export type ProjectSettings = z.infer<typeof projectSettingsSchema>;

export interface Project {
  id: string;
  name: string;
  clientName: string;
  brief: Brief;
  briefCompletedAt: string | null;
  settings: ProjectSettings;
  pipelineState: PipelineState;
  /** נמסר ללקוח והסרטון אושר (גם כשההפקה נעשתה מחוץ למערכת) */
  deliveredAt: string | null;
  deliveredNote: string;
  createdAt: string;
  updatedAt: string;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type JobType =
  | 'script.generate'
  | 'script.revise'
  | 'storyboard.generate'
  | 'shot.revise'
  | 'frame.generate'
  | 'clip.generate'
  | 'voiceover.generate'
  | 'music.generate'
  | 'edit.render'
  | 'lessons.distill'
  | 'feedback.review'
  | 'dna.learn'
  | 'concept.propose'
  | 'preflight.gaps'
  | 'voice.qa'
  | 'storyboard.qa'
  | 'sfx.generate'
  | 'script.calibrate'
  | 'script.qa'
  | 'vo.segment';

export const JOB_LABELS: Record<JobType, string> = {
  'script.generate': 'יצירת טיוטת תסריט',
  'script.revise': 'יצירת גרסה מתוקנת לתסריט',
  'storyboard.generate': 'יצירת סטורי בורד',
  'shot.revise': 'תיקון שוט לפי ההערה שלך',
  'frame.generate': 'יצירת תמונה לשוט',
  'clip.generate': 'הנפשת שוט',
  'voiceover.generate': 'יצירת קריינות',
  'music.generate': 'יצירת מוזיקה',
  'edit.render': 'עריכת הסרטון',
  'lessons.distill': 'למידה מההערות שלך',
  'feedback.review': 'דעה של ChatGPT על הערות הלקוח',
  'dna.learn': 'עדכון ה-DNA מההערות שלך',
  'concept.propose': 'בחירת רעיון',
  'preflight.gaps': 'חיפוש מידע חסר לפני הפקה',
  'voice.qa': 'בדיקת הקריינות',
  'storyboard.qa': 'בדיקת הסטורי בורד',
  'sfx.generate': 'יצירת אפקטים',
  'script.calibrate': 'כיול בדיקת התסריטים',
  'script.qa': 'בדיקת תסריט',
  'vo.segment': 'חיתוך קטעי קריינות לליפסינק',
};

export const JOB_STAGE: Record<JobType, StageKey> = {
  'script.generate': 'script',
  'script.revise': 'script',
  'storyboard.generate': 'storyboard',
  'shot.revise': 'storyboard',
  'frame.generate': 'images',
  'clip.generate': 'animation',
  'voiceover.generate': 'audio',
  'music.generate': 'audio',
  'edit.render': 'editing',
  'lessons.distill': 'brief',
  // לא 'script': כשל בניתוח לא חוסם את שלב התסריט
  'feedback.review': 'brief',
  // עבודות רקע של הטייס וה-DNA: כשל בהן לא חוסם שלב בפרויקט
  'dna.learn': 'brief',
  'concept.propose': 'brief',
  'preflight.gaps': 'brief',
  'voice.qa': 'brief',
  'storyboard.qa': 'brief',
  'sfx.generate': 'brief',
  'script.calibrate': 'brief',
  'script.qa': 'brief',
  'vo.segment': 'brief',
};

export interface Job {
  id: string;
  projectId: string;
  type: JobType;
  status: JobStatus;
  /** automatic = מבוצע ע"י אינטגרציה; manual = כרטיס משימה לביצוע ידני */
  mode: 'automatic' | 'manual';
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  idempotencyKey: string;
  triggeredBy: string | null;
  runAfter: string;
  startedAt: string | null;
  finishedAt: string | null;
  heartbeatAt: string | null;
  createdAt: string;
}

export interface JobAttempt {
  id: string;
  jobId: string;
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean | null;
  error: string | null;
}

export interface ProjectEvent {
  id: string;
  projectId: string | null;
  type: string;
  actor: string;
  message: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type NotificationKind = 'approval_needed' | 'success' | 'error' | 'warning' | 'info';

export interface Notification {
  id: string;
  projectId: string | null;
  kind: NotificationKind;
  title: string;
  body: string;
  link: string;
  readAt: string | null;
  createdAt: string;
}

export interface Blocker {
  id: string;
  projectId: string;
  stage: StageKey;
  reason: string;
  source: 'manual' | 'job' | 'stalled';
  createdAt: string;
  resolvedAt: string | null;
}

export interface Approval {
  id: string;
  projectId: string;
  subjectType: string;
  subjectId: string;
  kind: 'internal' | 'client' | 'qc';
  decision: 'approved' | 'changes_requested';
  by: string;
  note: string;
  createdAt: string;
}

export interface Comment {
  id: string;
  projectId: string;
  subjectType: string;
  subjectId: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface Asset {
  id: string;
  projectId: string;
  filename: string;
  mime: string;
  size: number;
  kind: string;
  createdAt: string;
}

/* ---------- מצב נגזר (Workflow) ---------- */

export interface Milestone {
  label: string;
  done: boolean;
}

export interface StageState {
  key: StageKey;
  status: Status;
  availability: StageAvailability;
  detail: string;
  milestones: Milestone[];
  blockedReason: string | null;
  /** יש כבר תוצרים בשלב (תמונות/קליפים שנוצרו) גם אם הסטטוס עוד "לא התחיל" כי שלב קודם לא אושר */
  worked?: boolean;
}

export interface ActionItem {
  kind: 'approval' | 'task' | 'fix';
  stage: StageKey;
  label: string;
  /** טאב בעמוד הפרויקט */
  tab: string;
}

export interface ProjectState {
  stages: StageState[];
  currentStage: StageKey;
  overallStatus: Status;
  progress: number;
  nextAction: ActionItem | null;
  myActions: ActionItem[];
  blockers: Array<{ stage: StageKey; reason: string; source: string; id?: string }>;
  pipelineState: PipelineState;
  deliveredAt: string | null;
  briefValidation: BriefValidation;
  lastActivityAt: string | null;
}

/** הצעה: לפי עדכוני הסשנים הפרויקט כבר בשלב מתקדם יותר ממה שהמערכת מציגה */
export interface StageHint {
  stage: StageKey;
  from: StageKey;
  /** העדכון שממנו זה נגזר */
  text: string;
  at: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  clientName: string;
  /** למי הפרויקט שייך: genesis = GNSS, studio = OA (הסטודיו של אוהד). מ-settings.brand */
  brand: 'genesis' | 'studio';
  dueDate: string;
  updatedAt: string;
  state: ProjectState;
  stageHint?: StageHint | null;
  /** זמן עבודה מתועד בשניות (כולל טיימר רץ) */
  trackedSec: number;
  /** תמונת שער לכרטיס בדשבורד: הלוגו של הלקוח (logo=true), ואם אין — פריים שנוצר (media) או תמונה שהועלתה לשוט (asset). null = אין */
  cover?: { mediaId?: string; assetId?: string; logo?: boolean } | null;
  /** אין לוגו אבל יש אתר / קישור ללוגו באפיון — הדשבורד מבקש מהשרת לנסות להביא אותו */
  logoAuto?: boolean;
  /** עדכון ההתקדמות האחרון (מאוהד או מסשן Claude שעבד על הפרויקט) */
  lastUpdate?: { text: string; by: string; at: string } | null;
  /** הקישור האחרון שנשלח ללקוח: מתי, ואם/מתי הלקוח פתח */
  lastShare?: { label: string; sentAt: string; viewedAt: string | null; views: number; token?: string } | null;
  /** איש הקשר ומתי הוזכר לו לאחרונה */
  contact?: { name: string; phone: string; nudgedAt: string };
  /** סבבי תיקונים אחרי מסירה: כמה היו, כמה כלולים, והסבב הפתוח */
  revisions?: { count: number; included: number; open: { id: string; number: number; total: number; done: number } | null } | null;
  /** עלות: קרדיטים בהיגספילד, טוקנים של Claude Code וחלק מהמגבלה השבועית. null = עוד לא נמדד */
  usage?: import('./usage.js').ProjectUsage | null;
}

export interface DashboardData {
  projects: ProjectSummary[];
  unreadNotifications: number;
  /** זמן עבודה מתועד מתחילת השבוע (יום א') */
  weekTrackedSec: number;
  /** מגבלות השימוש של חשבון Claude (5 שעות / שבועי), כפי שנמדדו לאחרונה */
  planUsage?: import('./usage.js').PlanUsage | null;
}
