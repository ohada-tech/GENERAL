/** מדידות העריכה (מסמך ה-DNA 'edit') וסיווג שוטים לפי מה שכתוב בסטורי בורד. טהור, בלי שרת. */
import { EDL_EXPORTS, EDL_TRANSITIONS, MUSIC_FADE_OUT_SEC, type EdlExport, type EdlTransition, type SfxRole } from './edl.js';

/** ברירות המחדל הן מדידות של עריכות שאושרו. מסמך ה-DNA יכול לכוון אותן, אבל לא לשבור חוק ברזל (הערכים נחתכים לתחום) */
export interface EditPriors {
  /** כמה לפני המילה חותכים */
  cutLeadSec: number;
  /** קליפ AI כמעט קפוא בתחילתו: משם נכנסים */
  headSec: number;
  /** שוט רגיל; מעל softMax מתחיל להיות ארוך, מעל hardMax רק כשאין ברירה */
  softMaxSec: number;
  hardMaxSec: number;
  /** שוט גיבור / מוצר / אחרון מקבל אוויר */
  heroMinSec: number;
  hookMaxSec: number;
  /** כמה מהחיתוכים מקבלים מעבר גרפי */
  transitionShare: number;
  transitionSec: number;
  transitionTypes: EdlTransition[];
  /** המעבר בגבול של מושן */
  motionTransition: EdlTransition;
  captionMaxWords: number;
  captionYPct: number;
  captionSizePct: number;
  captionFont: string;
  musicUnderVoiceDb: number;
  musicDuckDb: number;
  musicFadeInSec: number;
  musicFadeOutSec: number;
  /** עוצמת המוזיקה כשאין קריינות בסרט */
  musicSoloDb: number;
  ambienceDb: number;
  endCardSec: number;
  endCardShortSec: number;
  endCardOverlapSec: number;
  endCardFadeSec: number;
  endCardBackground: string;
  endCardColor: string;
  /** התאמת צבע בין שוטים (0 = בלי) */
  gradeMatch: number;
  exports: EdlExport[];
}

export const DEFAULT_EDIT_PRIORS: EditPriors = {
  cutLeadSec: 0.1,
  headSec: 0.4,
  softMaxSec: 3,
  hardMaxSec: 3.9,
  heroMinSec: 2.4,
  hookMaxSec: 3,
  transitionShare: 0.2,
  transitionSec: 0.6,
  transitionTypes: ['smooth', 'zoom', 'whip'],
  motionTransition: 'smooth',
  captionMaxWords: 3,
  captionYPct: 67,
  captionSizePct: 4.4,
  captionFont: 'Assistant',
  musicUnderVoiceDb: 16,
  musicDuckDb: 6,
  musicFadeInSec: 0.4,
  musicFadeOutSec: MUSIC_FADE_OUT_SEC,
  musicSoloDb: -4,
  ambienceDb: -16,
  endCardSec: 4,
  endCardShortSec: 3,
  endCardOverlapSec: 0.6,
  endCardFadeSec: 0.5,
  endCardBackground: '#FFFFFF',
  endCardColor: '#111111',
  gradeMatch: 0,
  exports: ['master', 'phone', 'srt', 'sheets'],
};

/** שמות חלופיים שמתקבלים במסמך (שטוח או מקונן: "music.underVoiceDb" / {"music":{"underVoiceDb":16}}) */
const ALIASES: Partial<Record<keyof EditPriors, string[]>> = {
  cutLeadSec: ['cut.leadSec', 'cutLead'],
  headSec: ['clip.headSec', 'clipHeadSec', 'inPointSec'],
  softMaxSec: ['shot.softMax', 'shot.softMaxSec', 'shotSoftMaxSec', 'softMax'],
  hardMaxSec: ['shot.hardMax', 'shot.hardMaxSec', 'shotMaxSec', 'hardMax'],
  heroMinSec: ['shot.heroMin', 'shot.heroMinSec', 'heroMin'],
  hookMaxSec: ['shot.hookMax', 'shot.hookMaxSec', 'hookMax'],
  transitionShare: ['transitions.share', 'transition.share'],
  transitionSec: ['transitions.sec', 'transition.sec', 'transitions.medianSec'],
  transitionTypes: ['transitions.types', 'transition.types'],
  motionTransition: ['transitions.motion', 'transition.motion'],
  captionMaxWords: ['captions.maxWords', 'caption.maxWords'],
  captionYPct: ['captions.yPct', 'caption.yPct'],
  captionSizePct: ['captions.sizePct', 'caption.sizePct'],
  captionFont: ['captions.font', 'caption.font'],
  musicUnderVoiceDb: ['music.underVoiceDb', 'underVoiceDb'],
  musicDuckDb: ['music.duckDb', 'duckDb'],
  musicFadeInSec: ['music.fadeInSec', 'music.fadeIn'],
  musicFadeOutSec: ['music.fadeOutSec', 'music.fadeOut'],
  musicSoloDb: ['music.soloDb'],
  ambienceDb: ['audio.ambienceDb', 'ambience.gainDb'],
  endCardSec: ['endCard.sec', 'endCard.durationSec', 'endcard.sec'],
  endCardShortSec: ['endCard.shortSec', 'endcard.shortSec'],
  endCardOverlapSec: ['endCard.overlapSec', 'endcard.overlapSec'],
  endCardFadeSec: ['endCard.fadeSec', 'endcard.fadeSec'],
  endCardBackground: ['endCard.background', 'endcard.background'],
  endCardColor: ['endCard.color', 'endcard.color'],
  gradeMatch: ['grade.match', 'grade.matchStrength'],
};

/** גבולות שמסמך לא יכול לעבור */
const RANGE: Partial<Record<keyof EditPriors, [number, number]>> = {
  cutLeadSec: [0.03, 0.2],
  headSec: [0, 1.5],
  softMaxSec: [2.2, 5],
  hardMaxSec: [2.6, 8],
  heroMinSec: [2, 4],
  hookMaxSec: [2, 4],
  transitionShare: [0, 0.5],
  transitionSec: [0.4, 0.9],
  captionMaxWords: [1, 4],
  captionYPct: [50, 80],
  captionSizePct: [2.5, 8],
  musicUnderVoiceDb: [12, 24],
  musicDuckDb: [0, 14],
  musicFadeInSec: [0, 2],
  musicFadeOutSec: [MUSIC_FADE_OUT_SEC, 4],
  musicSoloDb: [-14, 0],
  ambienceDb: [-40, -6],
  endCardSec: [2.5, 8],
  endCardShortSec: [2.5, 8],
  endCardOverlapSec: [0.3, 1.5],
  endCardFadeSec: [0.3, 1.5],
  gradeMatch: [0, 1],
};

const HEX = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i;

function at(o: Record<string, unknown>, key: string): unknown {
  if (o[key] !== undefined) return o[key];
  let cur: unknown = o;
  for (const part of key.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** קריאה סלחנית: ערך חסר, פגום או מחוץ לתחום לא מפיל את העריכה */
export function editPriors(doc: unknown): EditPriors {
  const out: EditPriors = { ...DEFAULT_EDIT_PRIORS };
  let o: unknown = doc;
  if (typeof o === 'string') {
    try {
      o = JSON.parse(o);
    } catch {
      return out;
    }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  const src = o as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_EDIT_PRIORS) as Array<keyof EditPriors>) {
    const raw = [key, ...(ALIASES[key] ?? [])].map((k) => at(src, k)).find((v) => v !== undefined && v !== null);
    if (raw === undefined) continue;
    const range = RANGE[key];
    if (range) {
      const n = Number(raw);
      if (typeof raw !== 'boolean' && raw !== '' && Number.isFinite(n)) (out as unknown as Record<string, number>)[key] = Math.min(range[1], Math.max(range[0], n));
    } else if (key === 'transitionTypes') {
      const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((x) => String(x).trim()).filter((x): x is EdlTransition => (EDL_TRANSITIONS as readonly string[]).includes(x) && x !== 'cut');
      if (list.length) out.transitionTypes = list;
    } else if (key === 'motionTransition') {
      if ((EDL_TRANSITIONS as readonly string[]).includes(String(raw)) && raw !== 'cut') out.motionTransition = raw as EdlTransition;
    } else if (key === 'exports') {
      const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((x) => String(x).trim()).filter((x): x is EdlExport => (EDL_EXPORTS as readonly string[]).includes(x));
      if (list.length) out.exports = [...new Set<EdlExport>(['master', ...list, 'srt'])];
    } else if (key === 'endCardBackground' || key === 'endCardColor') {
      if (typeof raw === 'string' && HEX.test(raw.trim())) out[key] = raw.trim();
    } else if (key === 'captionFont' && typeof raw === 'string' && raw.trim()) out.captionFont = raw.trim().slice(0, 60);
  }
  if (out.hardMaxSec < out.softMaxSec) out.hardMaxSec = out.softMaxSec;
  return out;
}

/* ---------- מה כתוב בשוט ---------- */

export interface ShotText {
  shotType?: string;
  action?: string;
  composition?: string;
  movement?: string;
  animationModel?: string;
  imageModel?: string;
  animationPrompt?: string;
  imagePrompt?: string;
}

const HERO_STRONG = /\bhero( shot)?\b|\bpack ?-?shots?\b|\bbeauty shot\b|\bproduct (close ?-?up|shot|macro)\b|פק ?שוט|שוט (ה)?(גיבור|מוצר)|תקריב (על |של )?(ה)?מוצר/i;
const HERO_TYPE = /\bproduct\b|מוצר/i;
/** שוט שצריך אוויר: גיבור, פקשוט, תקריב מוצר */
export const isHeroShot = (s: ShotText) => HERO_STRONG.test([s.shotType, s.action, s.composition].join(' ')) || HERO_TYPE.test(s.shotType ?? '');

/** הסטורי בורד ביקש תנועה בעריכה על תמונה (אין קליפ) */
export const isEditMoveShot = (s: ShotText) => /ken ?burns|edit[- ]only|רק בעריכה|תנועה בעריכה|זום בעריכה|סטיל בעריכה/i.test([s.animationModel, s.movement, s.shotType].join(' '));

/** הדמות מדברת בתוך השוט עצמו (הקול של הקליפ, לא קריינות) */
export const isDialogueShot = (s: ShotText) =>
  /lip[- ]?sync|ליפ ?סינק|דיאלוג|\bdialogue\b|מדבר(ת|ים|ות)? למצלמה|אומר(ת|ים|ות)? למצלמה|\b(speaks?|talks?|says)\b[^.]{0,40}\b(to (the )?camera|on camera|:)/i.test([s.action, s.animationPrompt, s.movement, s.shotType, s.animationModel].join(' '));

const END_CARD = /\bend ?-?card\b|\bend ?-?screen\b|\blogo (reveal|animation|card|end)\b|כרטיס (ה)?סיום|מסך (ה)?סיום|לוגו (סוגר|מונפש|בסוף)|סגיר/i;
/** שוט שהוא כרטיס הסיום עצמו */
export const isEndCardShot = (s: ShotText) => END_CARD.test([s.shotType, s.action, s.composition, s.animationPrompt, s.imagePrompt].join(' '));

/** נקודת העניין לפי הקומפוזיציה הכתובה; בלי רמז — מעט מעל המרכז (שם הפנים) */
export function focusFromText(text: string): [number, number] {
  const t = text.toLowerCase();
  const left = /left (third|side|of frame)|frame[- ]left|שליש (ה)?שמאלי|בצד שמאל|משמאל לפריים/.test(t);
  const right = /right (third|side|of frame)|frame[- ]right|שליש (ה)?ימני|בצד ימין|מימין לפריים/.test(t);
  const top = /upper third|top third|top of (the )?frame|שליש (ה)?עליון|בחלק העליון/.test(t);
  const bottom = /lower third|bottom third|bottom of (the )?frame|שליש (ה)?תחתון|בחלק התחתון/.test(t);
  return [left === right ? 0.5 : left ? 0.35 : 0.65, top === bottom ? 0.45 : top ? 0.35 : 0.62];
}

/** כיוון התנועה של השוט, לבחירת מעבר */
export function moveKind(text: string): 'lateral' | 'in' | '' {
  if (/whip|\bpan\b|panning|tracking|truck|slider?|orbit|פאן|מעקב|הצידה|החלקה/i.test(text)) return 'lateral';
  if (/push[- ]?in|dolly[- ]?in|zoom[- ]?in|fly[- ]?through|מתקרב|כניסה|דולי פנימה/i.test(text)) return 'in';
  return '';
}

/** שם האפקט ← תפקיד (קובע עוצמה) */
export function sfxRoleOf(label: string): SfxRole {
  if (/whoosh|swoosh|swish|woosh|transition|riser|וויפ|מעבר|שריקה/i.test(label)) return 'whoosh';
  if (/\bhit\b|impact|boom|thud|slam|stinger|מכה|חבטה|בום/i.test(label)) return 'hit';
  if (/\bui\b|click|tap|keyboard|typing|swipe|לחיצה|הקלקה|הקלדה|החלקת מסך/i.test(label)) return 'ui';
  if (/\bbed\b|ambien|room tone|atmos|background|crowd|street|wind|אווירה|אמביינס|רקע|רחוב|רוח/i.test(label)) return 'bed';
  return 'foley';
}

/** טון שמצדיק דיזולב (רוגע, יוקרה, רגש) */
export const isCalmTone = (text: string) => /רגוע|יוקר|רגש|מרגש|עדין|שלוו|נוסטלג|calm|luxur|emotional|gentle|serene|elegant/i.test(text);
