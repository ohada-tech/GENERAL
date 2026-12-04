/**
 * EDL: תיאור מלא של עריכה כנתונים — מה על המסך בכל רגע, מה שומעים, ואיך זה נגמר.
 * השרת בונה אותו מהסטורי בורד ומתזמון הקריינות, המנוע המקומי (tools/edit-engine) מרנדר אותו.
 * src = 'media:<id>' (תוצר של המערכת), 'asset:<id>' (קובץ שהועלה) או 'file:<נתיב>' (רק במנוע המקומי).
 * ערכי ברירת המחדל הם מדידות של עריכות שאושרו; מסמך ה-DNA 'edit' יכול לדרוס אותם.
 */
import { z } from 'zod';

const sec = z.number().min(0);

/** cut הוא ברירת המחדל; לכל המעברים האחרים משך 0.4–0.9 שניות */
export const EDL_TRANSITIONS = ['cut', 'dissolve', 'fadeblack', 'fadewhite', 'slideleft', 'slideup', 'smooth', 'zoom', 'whip', 'wipe', 'flash', 'split'] as const;
export type EdlTransition = (typeof EDL_TRANSITIONS)[number];
export const EDL_TRANSITION_LABELS: Record<EdlTransition, string> = {
  cut: 'חיתוך',
  dissolve: 'דיזולב',
  fadeblack: 'דרך שחור',
  fadewhite: 'דרך לבן',
  slideleft: 'החלקה הצידה',
  slideup: 'החלקה למעלה',
  smooth: 'מעבר חלק',
  zoom: 'זום',
  whip: 'וויפ',
  wipe: 'וייפ בצבע המותג',
  flash: 'פלאש',
  split: 'מסך מפוצל',
};

export const edlClipSchema = z.object({
  shotId: z.string().default(''),
  shotNumber: z.number().int().nonnegative().default(0),
  src: z.string().min(3),
  /** קטע מתוך הקליפ המקורי */
  inSec: sec.default(0),
  /** מיקום בטיימליין. end - start = משך על המסך (בלי האצה: שווה למשך הקטע מהמקור) */
  start: sec,
  end: sec,
  /** עיגון למילים בקריינות (w12-0.08 / e19 / c3 / end) — אחרי שינוי קריינות הזמנים מחושבים מחדש מהעוגנים */
  startAt: z.string().max(40).default(''),
  endAt: z.string().max(40).default(''),
  /** משך המקור (לבדיקה שלא חורגים ממנו); null = לא ידוע */
  sourceSec: z.number().positive().nullable().default(null),
  kind: z.enum(['clip', 'motion', 'still']).default('clip'),
  narration: z.string().default(''),
  /** הסאונד של הקליפ עצמו: שתיקה, אווירה או דיאלוג */
  audio: z
    .object({ role: z.enum(['mute', 'ambience', 'dialogue']).default('mute'), gainDb: z.number().min(-60).max(12).default(-16), env: z.array(z.tuple([z.number().min(0), z.number().min(-60).max(12)])).max(40).default([]) })
    .default({ role: 'mute', gainDb: -16, env: [] }),
  /** נקודת העניין בפריים (0–1) — לריפריים ליחס אחר, אף פעם לא חיתוך עיוור למרכז */
  focus: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]).default([0.5, 0.5]),
  /** זום עדין מ-from ל-to (רק כשהמדיניות מתירה) */
  zoom: z.object({ from: z.number().min(1).max(1.4), to: z.number().min(1).max(1.4) }).nullable().default(null),
  /** התאמת צבע לשוט ייחוס */
  grade: z.object({ matchTo: z.string().max(40), strength: z.number().min(0).max(1).default(0.7) }).nullable().default(null),
  /** שוט שמותר לו להיות ארוך / סטטי מהרגיל */
  holdOk: z.boolean().default(false),
  /** מה שאוהד ערך: שדות שהמתכנן לא נוגע בהם */
  lock: z.array(z.enum(['start', 'end', 'inSec', 'src', 'transition', 'audio', 'zoom'])).default([]),
  /** המעבר אל השוט הזה מהקודם */
  transition: z
    .object({ type: z.enum(EDL_TRANSITIONS).default('cut'), sec: z.number().min(0).max(1.5).default(0), sfx: z.string().max(40).default('') })
    .default({ type: 'cut', sec: 0, sfx: '' }),
});
export type EdlClip = z.infer<typeof edlClipSchema>;

export const edlWordSchema = z.object({ text: z.string(), start: sec, end: sec, p: z.number().min(0).max(1).optional() });
export type EdlWord = z.infer<typeof edlWordSchema>;

export const edlOverlaySchema = z.object({
  src: z.string().min(3),
  start: sec,
  end: sec,
  /** מיקום ורוחב ביחס לפריים (0–1); המרכז של השכבה */
  x: z.number().min(-0.5).max(1.5).default(0.5),
  y: z.number().min(-0.5).max(1.5).default(0.5),
  w: z.number().min(0.01).max(2).default(0.5),
  opacity: z.number().min(0).max(1).default(1),
  fadeIn: z.number().min(0).max(2).default(0.25),
  fadeOut: z.number().min(0).max(2).default(0.25),
  z: z.number().int().min(0).max(50).default(10),
  kind: z.enum(['title', 'legal', 'logo', 'screen', 'alpha']).default('title'),
});
export type EdlOverlay = z.infer<typeof edlOverlaySchema>;

/** עוצמה יחסית לקריינות, לפי תפקיד (נמדד על עריכות שאושרו) */
export const SFX_ROLES = { whoosh: -24, hit: -18, ui: -20, foley: -14, bed: -24 } as const;
export type SfxRole = keyof typeof SFX_ROLES;

export const EDL_EXPORTS = ['master', '4k', 'phone', 'nomusic', 'stems', 'srt', 'sheets', 'capcut'] as const;
export type EdlExport = (typeof EDL_EXPORTS)[number];

export const edlSchema = z.object({
  version: z.literal(1).default(1),
  projectId: z.string().default(''),
  title: z.string().default(''),
  language: z.string().default('he'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** 30 ברירת מחדל; 24 רק כשכל הקליפים 24 */
  fps: z.number().int().min(12).max(60).default(30),
  /** סוף התמונה. סאונד לא נמשך אחריו */
  durationSec: z.number().positive(),
  clips: z.array(edlClipSchema).min(1),
  voice: z
    .object({
      src: z.string(),
      startSec: sec.default(0),
      durationSec: z.number().positive().nullable().default(null),
      gainDb: z.number().default(0),
      words: z.array(edlWordSchema).default([]),
      /** חיתוכים בתוך הקריינות (רק בשקט מלא): [מתחילת המקור, עד, איפה בטיימליין] */
      pieces: z.array(z.tuple([sec, sec, sec])).max(60).default([]),
    })
    .nullable()
    .default(null),
  music: z
    .object({
      src: z.string(),
      /** כמה דציבלים מתחת לקריינות (נמדד על הדיבור), וכמה עוד יורדים בזמן דיבור */
      underVoiceDb: z.number().min(6).max(30).default(16),
      gainDb: z.number().default(-16),
      duckDb: z.number().min(0).max(24).default(6),
      startSec: sec.default(0),
      fadeInSec: sec.default(0.4),
      fadeOutSec: sec.default(2),
      licence: z.string().max(200).default(''),
      /** מועמדים נוספים: מושתקים בתוצר, זמינים להחלפה */
      candidates: z.array(z.object({ src: z.string(), label: z.string().default('') })).max(6).default([]),
    })
    .nullable()
    .default(null),
  sfx: z.array(z.object({ src: z.string(), atSec: sec, at: z.string().max(40).default(''), gainDb: z.number().nullable().default(null), role: z.enum(['whoosh', 'hit', 'ui', 'foley', 'bed']).default('foley'), label: z.string().default('') })).default([]),
  /** off = בלי (קובץ SRT תמיד מיוצא), burn = צרובות */
  captionMode: z.enum(['off', 'burn']).default('off'),
  captions: z.array(z.object({ start: sec, end: sec, text: z.string() })).default([]),
  captionStyle: z
    .object({
      font: z.string().default('Assistant'),
      sizePct: z.number().min(1).max(12).default(4.4),
      weight: z.enum(['regular', 'semibold', 'bold']).default('bold'),
      yPct: z.number().min(5).max(95).default(67),
      maxWords: z.number().int().min(1).max(8).default(3),
      stroke: z.number().min(0).max(12).default(0),
      shadow: z.number().min(0).max(1).default(0.55),
    })
    .default({ font: 'Assistant', sizePct: 4.4, weight: 'bold', yPct: 67, maxWords: 3, stroke: 0, shadow: 0.55 }),
  cards: z
    .array(z.object({ start: sec, end: sec, text: z.string(), yPct: z.number().min(5).max(95).default(50), sizePct: z.number().min(1).max(16).default(6) }))
    .default([]),
  overlays: z.array(edlOverlaySchema).max(60).default([]),
  endCard: z
    .object({
      startSec: sec,
      durationSec: z.number().min(0.5).max(12),
      overlapSec: z.number().min(0).max(1.5).default(0.6),
      fadeSec: z.number().min(0).max(1.5).default(0.5),
      background: z.string().default('#FFFFFF'),
      color: z.string().default('#111111'),
      logo: z.string().default(''),
      lines: z.array(z.string()).max(3).default([]),
      src: z.string().default(''),
    })
    .nullable()
    .default(null),
  grade: z
    .object({ preset: z.enum(['none', 'subtle']).default('subtle'), contrast: z.number().default(1.03), saturation: z.number().default(1.03), gamma: z.number().default(1), grain: z.number().min(0).max(20).default(3), vignette: z.number().min(0).max(1).default(0) })
    .default({ preset: 'subtle', contrast: 1.03, saturation: 1.03, gamma: 1, grain: 3, vignette: 0 }),
  loudness: z.object({ lufs: z.number().min(-30).max(-8).default(-14), peakDb: z.number().min(-6).max(0).default(-1) }).default({ lufs: -14, peakDb: -1 }),
  /** צבע המותג לוייפים ולכרטיסים */
  brandColor: z.string().max(20).default(''),
  /** גרסאות יחס נוספות מאותה עריכה */
  variants: z.array(z.object({ id: z.string().max(12), width: z.number().int().positive(), height: z.number().int().positive() })).max(4).default([]),
  exports: z.array(z.enum(EDL_EXPORTS)).default(['master', 'srt', 'sheets']),
});
export type Edl = z.infer<typeof edlSchema>;

export interface EdlIssue {
  code: string;
  severity: 'fail' | 'warn';
  message: string;
  /** שוט / זמן שבו הבעיה */
  shotNumber?: number;
  atSec?: number;
}

/** משך מינימלי לשוט (כלל ברזל) */
export const MIN_SHOT_SEC = 2;
/** פייד אאוט של המוזיקה בסוף (כלל ברזל) */
export const MUSIC_FADE_OUT_SEC = 2;
/** שקט שמותר לחתוך בו קריינות */
export const VO_CUT_FLOOR_DB = -65;
