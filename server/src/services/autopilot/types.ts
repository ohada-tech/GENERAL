/** הטיפוסים הפנימיים של מנוע הטייס: פעולה (מה עושים), החלטה (מה הצעד הבא), ותמונת מצב (ממה מחליטים). */
import type {
  AutopilotDecision,
  AutopilotPolicy,
  AutopilotQuestion,
  AutopilotStatus,
  AutopilotStep,
  AutopilotStepStatus,
  AutopilotStop,
  AutopilotWait,
  Job,
  Project,
  ProjectSettings,
  QualityIssue,
  QualityVerdict,
  ScriptVersion,
  ShotPick,
  Shot,
  Storyboard,
} from '@apos/shared';
import type { WorkerName } from '../worker-beats.js';

/* ---------- פעולות: נתונים בלבד (נשמרות עם השאלה), הביצוע ב-actions.ts ---------- */

export type MediaStage = 'images' | 'animation';

export type Action =
  | { do: 'run.pause'; reason?: string }
  /** rekey = הפעולה חזרה על מפתח שכבר נרשם: "נסה שוב" מריץ אותה מחדש תחת מפתח חדש */
  | { do: 'error.clear'; key: string; rekey?: boolean }
  /** סימון בלבד: הנתונים נשמרים ביומן (למשל שוטים שהבעלים אמר שיתקן בעצמו) */
  | { do: 'mark'; data: Record<string, unknown> }
  | { do: 'policy.set'; patch: Partial<AutopilotPolicy> }
  | { do: 'settings.set'; patch: Partial<ProjectSettings> }
  | { do: 'brief.complete' }
  | { do: 'concept.propose'; avoid: string[] }
  | { do: 'concept.choose'; index: number }
  | { do: 'script.generate' }
  | { do: 'script.rewrite'; versionId: string; note: string }
  /** הערות (של הבעלים או של הלקוח) ← סימון + בקשת תיקון ל-ChatGPT; ההערה עצמה מגיעה מהתשובה */
  | { do: 'script.changes'; versionId: string; from: 'internal' | 'client' }
  | { do: 'script.improve'; versionId: string; note: string }
  | { do: 'script.approve'; versionId: string; note?: string }
  | { do: 'script.choose'; versionId: string }
  | { do: 'script.client'; versionId: string }
  | { do: 'voice.generate'; note?: string; respell?: Array<{ word: string; say: string }> }
  | { do: 'voice.qa'; mediaId: string }
  /** provisional = נכנס לעריכה בלי אישור; הבעלים מאשר אותו עם הסרטון הסופי */
  | { do: 'voice.pick'; mediaId: string; provisional?: boolean }
  | { do: 'storyboard.generate'; versionId: string; notes?: string }
  | { do: 'storyboard.qa' }
  /**
   * fromOwner = הערות שהבעלים עצמו כתב על השוטים; approved = הבעלים ענה "לתקן" על שוטים שהתמונה שלהם כבר אושרה.
   * בלי אחד מהם הטייס לא שולח תיקון לשוט עם תמונה מאושרת (נבדק גם בביצוע)
   */
  | { do: 'storyboard.fix'; items: Array<{ shotId: string; note: string }>; fromOwner?: boolean; approved?: boolean }
  | { do: 'storyboard.approve' }
  | {
      do: 'agent';
      kind: 'hf_unlimited' | 'qa' | 'look' | 'motion' | 'final_qa' | 'edit_fix' | 'flight' | 'realism';
      stage: 'images' | 'animation' | 'lipsync' | 'look' | 'motion' | 'editing' | 'flight';
      scope?: 'pilot' | 'all';
      note?: string;
      shotIds?: string[];
      group?: 'all' | 'faces' | 'others';
      model?: string;
      input?: Record<string, unknown>;
      /** השוטים של הערוץ הזה שחסרים בזמן השליחה (decide משווה מולם כדי לזהות הרצה שלא ייצרה כלום) */
      track?: string[];
    }
  | {
      do: 'hf';
      stage: MediaStage | 'lipsync';
      scope: 'pilot' | 'all';
      shotIds?: string[];
      group?: 'all' | 'faces' | 'others';
      model?: string;
      faceResolution?: string;
      resolution?: string;
      custom?: boolean;
      track?: string[];
    }
  | { do: 'media.redo'; items: Array<{ mediaId: string; shotId: string; note: string }> }
  | { do: 'media.accept'; mediaIds: string[] }
  /**
   * מעבר ריאליזם: הבחירה של הבעלים לכל שוט (מהתשובה, אחרת ההמלצה של הבדיקה; all = לכולם).
   * upgrade / redo = יצירה מחדש עם ההצעה כהערה (הטייק הקודם הוא הרפרנס הראשון); keep = מסמן שלא נשאל שוב
   */
  | { do: 'realism.apply'; items: Array<{ shotId: string; mediaId: string; number: number; verdict: ShotPick; proposal: string }>; all?: ShotPick }
  /** ליפסינק: חיתוך קטע הקריינות של כל שוט מהטייק שבסרטון (רק בשקט) */
  | { do: 'lipsync.segments'; voMediaId: string; shotIds: string[] }
  /** מודל ברירת המחדל לשוטים (מחליף מודל שרק הבעלים מריץ, או חומר ידני שהבעלים ביקש לייצר) */
  | { do: 'shots.model'; shotIds: string[] }
  /** התראה לבעלים בלי לעצור */
  | { do: 'alert'; text: string }
  | { do: 'stage.approve'; stage: 'images' | 'animation' | 'audio' | 'editing'; note?: string }
  | { do: 'music.request' }
  | { do: 'sfx.request' }
  | { do: 'edit.request'; sig: string; note?: string }
  | { do: 'edit.fix'; mediaId: string; round: number; issues: QualityIssue[] }
  /** תשובת "לתקן" של הבעלים: הערות לפי שוט (ואם אין — הערה כללית) */
  | { do: 'answer.fix'; target: 'storyboard' | 'images' | 'animation' | 'lipsync' | 'final'; mediaId?: string; round?: number; shots: Array<{ shotId: string; number: number; mediaId: string | null }> };

/** מה שהבעלים צירף לתשובה */
export interface AnswerInput {
  note: string;
  chips: string[];
  /** pick = בחירה לשוט בשאלה עם בחירה לכל שוט (upgrade / redo / keep) */
  shots: Array<{ shotId: string; note: string; pick?: ShotPick }>;
}

/* ---------- החלטות ---------- */

export type Decision =
  | { type: 'do'; step: AutopilotStep; key: string; message: string; action: Action; kind?: 'action' | 'fix' | 'qa' }
  | { type: 'wait'; step: AutopilotStep; for: Exclude<AutopilotWait, ''>; reason: string; retrySec: number; worker?: WorkerName }
  | { type: 'ask'; step: AutopilotStep; question: QuestionDraft; effects: Record<string, Action[]>; waitFor?: 'owner' | 'client' }
  | { type: 'done'; step: AutopilotStep; reason: string }
  | { type: 'stop'; step: AutopilotStep; reason: string };

/** שאלה כמו שההחלטה בונה אותה. timed=false: לעולם לא ממשיכים לבד. המועד עצמו נקבע במנוע (שעות שקט) */
export type QuestionDraft = Omit<AutopilotQuestion, 'deadline'> & { timed: boolean; critical?: boolean };

export interface StepTrace {
  key: AutopilotStep;
  status: AutopilotStepStatus;
  detail: string;
}

/* ---------- הרצה ---------- */

export interface RunState {
  /** מה קורה בכל אפשרות של השאלה הפתוחה */
  effects?: Record<string, Action[]>;
  /** נפלה בשעות שקט — ההתראה יוצאת בבוקר */
  alertPending?: boolean;
  /** העובד שכבר התרענו שהוא כבוי */
  workerAlert?: string;
  /** שגיאות רצופות לפי מפתח פעולה */
  errors?: Record<string, number>;
  lastError?: string;
  /** כמה פעמים ההחלטה חזרה על פעולה שכבר נרשמה (לפי מפתח) */
  dupes?: Record<string, number>;
  /** ההתקדמות לפי שלבים מההחלטה האחרונה */
  trace?: StepTrace[];
  /** מה הבעלים אישר בהפעלת רמה 3 */
  ack?: string[];
  /** סיבובים רצופים שנפלו בחריגה (לפני ההחלטה) */
  tickErrors?: number;
  /** פעולה שחזרה על מפתח קיים והבעלים ביקש לנסות שוב: מספר המפתח החדש */
  rekey?: Record<string, number>;
  /** המועד של השאלה הפתוחה הוקפא (הטייס או הפרויקט הושהו); בחזרה מתחיל מועד מלא חדש */
  frozen?: boolean;
}

export interface Run {
  id: string;
  projectId: string;
  status: AutopilotStatus;
  step: AutopilotStep;
  waitingFor: AutopilotWait;
  reason: string;
  policy: AutopilotPolicy;
  question: AutopilotQuestion | null;
  state: RunState;
  spentCredits: number;
  waitingSince: string | null;
  nextTickAt: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ActionRow {
  key: string;
  at: string;
  step: AutopilotStep;
  data: Record<string, unknown>;
}

/* ---------- תמונת מצב (רק נתונים — ההחלטה טהורה) ---------- */

export interface ConceptSnap {
  text: string;
  options: Array<{ title: string; idea: string; avg: number; rejected: boolean; chosen: boolean; verdict: string }>;
  belowBar: boolean;
}

export interface ScriptCheck {
  verdict: QualityVerdict;
  score: number | null;
  critical: string[];
  issues: string[];
  threshold: number;
}
export interface ScriptSnap {
  /** מהחדש לישן (בלי מוסתרים) */
  versions: ScriptVersion[];
  check(versionId: string): ScriptCheck;
  /** ההערה שבגללה הגרסה סומנה "נדרשים שינויים" */
  changesNote(versionId: string): string;
  /** הערות לכתיבה מחדש לפי ה-QA */
  failNotes(versionId: string): string;
}

export interface VoiceTake {
  mediaId: string;
  version: number;
  status: string;
  /** הטייק מקריא את התסריט הנוכחי של ההפקה */
  current: boolean;
  /** הועלה ידנית ע"י הבעלים */
  manual: boolean;
  qa: { verdict: QualityVerdict; score: number; summary: string; respell: Array<{ word: string; say: string }> } | null;
  approved: boolean;
  /** טייק שנוצר בהרצה הזאת או קיים לפניה */
  note: string;
}
export interface VoiceSnap {
  needed: boolean;
  configured: boolean;
  hasVoice: boolean;
  /** טביעת אצבע של הטקסט שמוקרא */
  textKey: string;
  hasScript: boolean;
  takes: VoiceTake[];
  best: { mediaId: string; score: number; reasons: string[] } | null;
}

export interface BoardSnap {
  board: Storyboard | null;
  shots: Shot[];
  /** הסטורי בורד נבנה מהתסריט הנוכחי של ההפקה (לפי תוכן) */
  matchesScript: boolean;
  /** התסריט שצריך לבנות ממנו */
  scriptId: string;
  reopened: boolean;
  /** טביעת אצבע של הפתיחה האחרונה לעריכה (כל פתיחה חדשה = שאלה חדשה) */
  reopenKey: string;
  /** כמה שניות עברו מאז הפעולה האחרונה של הבעלים בפרויקט (null = אין) */
  fixing: string[];
  hasMedia: boolean;
  artifact: string;
  report: { verdict: QualityVerdict; issues: QualityIssue[]; summary: string } | null;
  /** הערות של הבעלים על שוטים שעוד לא טופלו */
  ownerNotes: Array<{ shotId: string; number: number; note: string }>;
  /** שוטים שהתמונה שלהם כבר אושרה: הטייס לא שולח להם תיקון סטורי בורד לבד */
  approvedFrames: string[];
}

export interface TaskLite {
  id: string;
  kind: string;
  stage: string;
  scope: string;
  active: boolean;
  running: boolean;
  outcome: 'active' | 'done' | 'partial' | 'blocked' | 'failed' | 'cancelled';
  produced: number | null;
  expected: number | null;
  blockedBy: Array<{ code: string; detail: string }>;
  data: Record<string, unknown>;
  result: string;
  requestedAt: string;
  finishedAt: string | null;
  mine: boolean;
}

export interface HfLite {
  id: string;
  stage: string;
  scope: string;
  status: string;
  active: boolean;
  total: number;
  done: number;
  credits: number;
  error: string;
  requestedAt: string;
  mine: boolean;
}

export interface StageItem {
  shotId: string;
  number: number;
  durationSec: number;
  /** gen = נוצר במודל · motion = נבנה בקוד · manual = חומר שהבעלים מספק */
  kind: 'gen' | 'motion' | 'manual';
  face: boolean;
  ownerOnly: boolean;
  mediaId: string | null;
  status: 'generating' | 'ready' | 'approved' | 'rejected' | 'failed' | null;
  /** הועלה ידנית (הבעלים) — לא נפסל ולא מוחלף בלי לשאול */
  manual: boolean;
  qa: QualityVerdict | null;
  qaNote: string;
  /** הערכת עלות בקרדיטים אם ייווצר בקרדיטים (פנים 1080p) */
  credits: number;
  /** בדיקת הריאליזם של התמונה (רק בתמונות) */
  realism?: { verdict: ShotPick; severity: number; issues: string[]; proposal: string; decision: ShotPick | null } | null;
  /** הטייק הזה נוצר אחרי שהבעלים בחר לשדרג / לייצר מחדש במעבר ריאליזם: לא נבדק שוב בריאליזם (רק QA ותחנת התמונות) */
  realismFollowup?: boolean;
}

export interface LipsyncItem {
  shotId: string;
  number: number;
  face: boolean;
  /** התמונה של השוט מאושרת */
  frameOk: boolean;
  /** קטע הקריינות האחרון של השוט, ומאיזה טייק קריינות נחתך */
  segment: { mediaId: string; status: string; voTake: string } | null;
  mediaId: string | null;
  status: StageItem['status'];
  qa: QualityVerdict | null;
  qaNote: string;
  manual: boolean;
}
export interface LipsyncSnap {
  items: LipsyncItem[];
  /** המחיר האמיתי לשוט שבגללו ההרצה האחרונה (שנגמרה) נחסמה — מעל מה שאושר לשוט. null = לא נחסמה במחיר */
  price?: number | null;
}
export interface StageSnap {
  gate: boolean;
  items: StageItem[];
}

export interface LookSnap {
  needed: boolean;
  why: string;
}

export interface SoundSnap {
  musicOn: boolean;
  music: { mediaId: string; status: string } | null;
  musicFailed: string;
  sfx: Array<{ id: string; status: string }>;
  gate: boolean;
}

export interface EditSnap {
  /** טביעת אצבע של כל מה שנכנס לעריכה */
  sig: string;
  missing: string[];
  fails: string[];
  last: { id: string; status: string; mediaId: string | null; error: string; round: number; requestedAt: string; stage: string } | null;
  gate: boolean;
  /** הרינדור האחרון שהושלם */
  final: { mediaId: string; editId: string; status: string; requestedAt: string } | null;
}

export interface FinalSnap {
  report: { verdict: QualityVerdict; issues: QualityIssue[]; summary: string; score: number | null } | null;
}

export interface Budget {
  cap: number;
  spent: number;
  left: number;
  daily: number;
  today: number;
}

export interface Snap {
  now: number;
  run: Run;
  policy: AutopilotPolicy;
  project: Project;
  actions: ActionRow[];
  decisions: AutopilotDecision[];
  workers: Record<WorkerName, boolean>;
  jobs: Job[];
  /** שניות מאז הפעולה הידנית האחרונה של הבעלים בפרויקט */
  ownerIdleSec: number | null;
  budget: Budget;
  kieReady: boolean;
  /** תחנות שהבעלים הוריד מברירת המחדל של הסטודיו (מצב צל) */
  stopsOff?: AutopilotStop[];
  readonly briefMissing: Array<{ field: string; label: string }>;
  readonly concept: ConceptSnap;
  readonly script: ScriptSnap;
  readonly voice: VoiceSnap;
  readonly storyboard: BoardSnap;
  readonly look: LookSnap;
  readonly images: StageSnap;
  readonly animation: StageSnap;
  readonly lipsync: LipsyncSnap;
  readonly sound: SoundSnap;
  readonly edit: EditSnap;
  readonly final: FinalSnap;
  readonly tasks: TaskLite[];
  readonly hf: HfLite[];
}
