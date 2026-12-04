/** קריאה של שוט בודד בלי מודל: איזו תנועת מצלמה, ומה בפרומפט ידוע ככזה שמקלקל ג'נרציה. פונקציות נקיות. */
import type { Shot } from '@apos/shared';

export type Move = 'push-in' | 'pull-out' | 'track' | 'follow' | 'pan' | 'tilt' | 'crane' | 'orbit' | 'aerial' | 'focus' | 'static' | 'handheld';

type ShotText = Pick<Shot, 'action' | 'movement' | 'imagePrompt' | 'animationPrompt' | 'cameraAngle' | 'shotType' | 'composition'>;

/** strong = מילה שתמיד מתארת מצלמה; weak = רק בתוך משפט שמדבר על המצלמה */
const MOVES: Array<{ move: Move; strong: RegExp; weak?: RegExp }> = [
  { move: 'handheld', strong: /\bhand[- ]?held\b|מצלמת כתף|מצלמה ביד/i },
  { move: 'push-in', strong: /\b(?:push(?:es|ing)?[- ]in|dolly(?:ing)?[- ]in|dollies in|zoom(?:s|ing)?[- ]in|creep(?:s|ing)? in)\b|דולי[- ]?אין|פוש[- ]?אין|זום[- ]?אין|מתקרבת אל|התקרבות/i, weak: /\b(?:moves?|glides?|drifts?|travels?) (?:slowly |gently )?(?:in|closer|forward|toward)\b|מתקרבת|התקרבות|נכנסת פנימה/i },
  { move: 'pull-out', strong: /\b(?:pull(?:s|ing)?[- ](?:out|back)|dolly(?:ing)?[- ](?:out|back)|zoom(?:s|ing)?[- ]out)\b|דולי[- ]?אאוט|פול[- ]?(?:אאוט|בק)|זום[- ]?אאוט/i, weak: /\b(?:moves?|glides?|drifts?) (?:back|away|backward)\b|מתרחקת|התרחקות|נסוגה/i },
  { move: 'orbit', strong: /\b(?:orbits?|orbiting|arc(?:s|ing)? (?:around|shot))\b|אורביט|מקיפה את|הקפה/i, weak: /\b(?:arcs?|circles?)\b|מקיפה|סביב/i },
  { move: 'aerial', strong: /\b(?:drone|aerial|fly[- ]?over|flyover)\b|רחפן|אווירי/i },
  { move: 'crane', strong: /\b(?:crane|jib|boom)(?:s|ing)?\b(?! mic)|קריין מצלמה|מנוף|קרן מצלמה/i, weak: /\b(?:rises?|descends?|lowers?|lifts?)\b|עולה|יורדת/i },
  { move: 'track', strong: /\b(?:tracking (?:shot|left|right|alongside)|truck(?:s|ing)? (?:left|right)|lateral (?:move|track|slide|dolly)|slider)\b|טראקינג|תנועה צדית|מסילה|סליידר/i, weak: /\b(?:track(?:s|ing)?|slid(?:es?|ing)|lateral|sideways|glid(?:es?|ing))\b|צדית|הצידה|גולשת|מחליקה/i },
  { move: 'follow', strong: /\b(?:follow[- ]shot|camera follows|steadicam)\b|המצלמה עוקבת|סטדיקאם/i, weak: /\bfollow(?:s|ing)?\b|עוקבת|מלווה/i },
  { move: 'tilt', strong: /\btilt(?:s|ing)? (?:up|down)\b|טילט/i, weak: /\btilt/i },
  { move: 'pan', strong: /\bpan(?:s|ning)? (?:left|right|across|to)\b|\bwhip[- ]pan\b/i, weak: /\bpan(?:s|ning)?\b|(?<![א-ת])פאן(?![א-ת])/i },
  { move: 'focus', strong: /\brack(?:ing)? focus\b|\bfocus (?:pull|rack)\b|מעבר פוקוס|ראק[- ]?פוקוס|העברת פוקוס/i },
  { move: 'static', strong: /\b(?:static (?:camera|shot|frame)|camera (?:is |stays |remains )?(?:static|still|fixed|locked)|locked[- ](?:off|camera)|no camera move(?:ment)?)\b|מצלמה (?:סטטית|קבועה|נייחת)|ללא תנועת מצלמה|בלי תנועת מצלמה/i, weak: /\b(?:static|fixed|locked|still)\b|סטטי|קבועה|נייחת/i },
];
export const MOVE_HE: Record<Move, string> = {
  'push-in': 'התקרבות',
  'pull-out': 'התרחקות',
  track: 'תנועה צדית',
  follow: 'מצלמה שעוקבת אחרי הדמות',
  pan: 'פאן',
  tilt: 'טילט',
  crane: 'קריין שעולה או יורד',
  orbit: 'קשת סביב הנושא',
  aerial: 'מבט מהאוויר',
  focus: 'מעבר פוקוס',
  static: 'מצלמה סטטית',
  handheld: 'מצלמה ביד',
};

/** הפרומפט בלי מה שהוא אוסר: "Exclude: shake" זו לא בקשה לרעידה */
export function positive(text: string): string {
  return String(text ?? '')
    .replace(/(?:^|[\s.;,\n(])(?:exclude|negative(?: prompt)?|avoid|stability|להימנע|לא לכלול|שלילי)\s*[:\-][\s\S]*?(?=(?:[\n.]\s*(?:action|camera|sfx|ambient|audio|sound|lighting|style|subject|end frame|start frame)\s*:)|$)/gi, ' ')
    .replace(/\b(?:no|without|never|not|don'?t|avoid|zero)\b[^.;,\n]*/gi, ' ')
    .replace(/(?<![א-ת])(?:ללא|בלי|אין|לא)(?![א-ת])[^.;,\n]*/g, ' ');
}

/** המשפט שמדבר על המצלמה: "Camera: ..." / "המצלמה: ..." */
function cameraClause(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:\bcamera(?: move(?:ment)?)?|המצלמה|מצלמה|תנועת מצלמה)\s*[:\-–]?\s*([^.\n;]{2,220})/gi)) out.push(m[1]);
  return out.join(' . ');
}

/** "אין תנועת מצלמה" נמחק ב-positive, לכן סטטי נבדק על הטקסט המלא */
const STATIC_FULL = MOVES.find((m) => m.move === 'static')!.strong;

/** תנועות המצלמה בשוט לפי הסדר. הראשונה היא העיקרית */
export function shotMoves(s: Pick<ShotText, 'movement' | 'animationPrompt'>): Move[] {
  for (const raw of [s.animationPrompt, s.movement]) {
    const text = positive(raw);
    const cam = cameraClause(text);
    const found: Array<{ at: number; move: Move }> = [];
    for (const { move, strong, weak } of MOVES) {
      const a = strong.exec(text);
      const b = weak && cam ? weak.exec(cam) : null;
      if (a) found.push({ at: a.index, move });
      else if (b) found.push({ at: Math.max(0, text.indexOf(b[0])), move });
    }
    if (!found.length && STATIC_FULL.test(raw)) return ['static'];
    const moving = found.filter((f) => f.move !== 'static' && f.move !== 'handheld');
    const list = (moving.length ? moving : found).sort((x, y) => x.at - y.at).map((f) => f.move);
    if (list.length) return [...new Set(list)];
  }
  return [];
}

export const lateralDir = (s: Pick<ShotText, 'movement' | 'animationPrompt'>): 'left' | 'right' | '' => {
  const t = positive(`${s.animationPrompt} ${s.movement}`);
  const l = /\bleft\b|שמאל/i.test(t);
  const r = /\bright\b|ימין/i.test(t);
  return l === r ? '' : l ? 'left' : 'right';
};

const FACEY = /face|portrait|close|פנים|קלוז/i;
/** הצעה קונקרטית לתנועה אחרת: לא מה שיש בשכנים, ומתאימה לסוג השוט */
export function suggestMove(s: Pick<ShotText, 'shotType' | 'imagePrompt'>, taken: Move[]): string {
  const order: Move[] = FACEY.test(s.shotType) ? ['track', 'orbit', 'focus', 'tilt', 'pull-out'] : /wide|establish|רחב|לונג/i.test(s.shotType) ? ['crane', 'track', 'pan', 'orbit', 'pull-out'] : ['track', 'orbit', 'tilt', 'crane', 'focus', 'pan', 'pull-out'];
  const pick = order.find((m) => !taken.includes(m)) ?? 'track';
  return MOVE_HE[pick];
}

export interface Lint {
  id: string;
  severity: 'fail' | 'warn';
  issue: string;
  fix: string;
}

const LOCK = /\bLOCK(?:ED)?\b(?!\s+(?:eyes|gazes?|lips|hands|arms|screen|the door))|\block(?:ed)? (?:the )?(?:camera|frame|composition|identity|face|background|position|pose)\b/;
const BREATH = /\b(?:breath(?:e|es|ing|s)?|exhal(?:e|es|ing)|inhal(?:e|es|ing)|sighs?|sighing)\b|נשימה|נושם|נושמת|נאנח|אנחה|נשיפה/gi;
const BREATH_METAPHOR = /(?:light|lighting|room|space|frame|composition|steam|scene|fabric|curtain|air|אור|חלל|קומפוזיציה|פריים)\s+(?:\w+\s+)?$|breath(?:ing)? (?:room|space)|(?:takes?|taking) (?:your |the )?breath away|מרווח נשימה|breathable/i;
const SHAKE = /\b(?:hand[- ]?held|camera shake|shak(?:y|ing|es?) (?:camera|footage|frame)|camera (?:shakes?|jitters?|wobbles?)|micro[- ]?jitter)\b|מצלמה (?:רועדת|ביד)|מצלמת כתף|רעידות? מצלמה|handheld/i;
const REACTION = /\b(?:smil(?:e|es|ing)|nods?|nodding|laugh(?:s|ing)?|gasps?|looks? (?:surprised|amazed|delighted|relieved)|reacts?)\b|מחייכ?ת?|חיוך|מהנהנת?|צוחקת?|מופתעת?/i;
const CAUSE = /\b(?:as|when|after|because|at|to|toward|towards|seeing|reading|hearing|notic(?:es|ing)|while|from|in response|back at|with (?:her|his|the))\b|כש|אחרי|בגלל|למראה|רואה|קורא|שומע|אל |בתגובה|מול|מתוך|ל(?:חבר|לקוח|ילד|מסך|טלפון)/i;
const PACE = /\b(?:slow(?:ly)?|gently?|subtl[ey]|soft(?:ly)?|smooth(?:ly)?|calm(?:ly)?|steady|steadily|gradual(?:ly)?)\b/gi;
const THEN = /\b(?:then|and then|next|afterwards?|followed by)\b|ואז|ואחר כך|לאחר מכן/gi;
const TEXT_IN_IMAGE = /\b(?:text|caption|headline|title|words?|lettering|typography)\s+(?:reading|says?|saying|that reads|overlay)\b|\boverlay(?:ed)? text\b|\bon-?screen text\b|כתוב(?:ה|ית)? (?:על המסך|בפריים)|טקסט על המסך|כיתוב שאומר/i;

/** הפגמים הידועים בטקסט של שוט אחד */
export function lintShot(s: ShotText, opts: { voiced: boolean; aspect: string }): Lint[] {
  const out: Lint[] = [];
  const add = (id: string, severity: Lint['severity'], issue: string, fix: string) => out.push({ id, severity, issue, fix });
  const anim = positive(s.animationPrompt);
  const all = `${anim} \n ${positive(s.movement)}`;
  const withAction = `${all} \n ${positive(s.action)}`;
  if (LOCK.test(`${anim}`)) add('sb.lock', 'fail', 'בפרומפט ההנפשה יש LOCK / נעילת פריים, וזה מקפיא את השוט', 'להוריד מפרומפט ההנפשה כל LOCK ונעילה, ולכתוב במקומן פעולה אחת ותנועת מצלמה אחת');
  if (SHAKE.test(all)) add('sb.shake', 'fail', 'הפרומפט מבקש מצלמה ביד או רעידות', 'להחליף את המצלמה ביד או את הרעידה בתנועה חלקה אחת (תנועה צדית על מסילה או קריין)');
  for (const m of withAction.matchAll(BREATH)) {
    const at = m.index ?? 0;
    const near = withAction.slice(Math.max(0, at - 40), at + m[0].length + 12);
    if (BREATH_METAPHOR.test(near) || BREATH_METAPHOR.test(withAction.slice(Math.max(0, at - 40), at))) continue;
    add('sb.breath', 'fail', `הוראת נשימה בשוט: "${m[0]}". במודל זה יוצא מוגזם`, 'להוריד את הנשימה או האנחה ולהחליף אותה בפעולה קטנה שרואים (מבט, תנועת יד, הסטת ראש)');
    break;
  }
  const then = (anim.match(THEN) ?? []).length;
  if (then >= 2) add('sb.multi-action', 'warn', `כמה פעולות ברצף בפרומפט ההנפשה (${then + 1})`, 'להשאיר פעולה עיקרית אחת בשוט. את השאר להעביר לשוט הבא');
  const moves = shotMoves(s);
  if (moves.length > 2) add('sb.stacked-moves', 'warn', `כמה תנועות מצלמה בשוט אחד: ${moves.map((m) => MOVE_HE[m]).join(', ')}`, `להשאיר תנועת מצלמה אחת: ${MOVE_HE[moves[0]]}`);
  const pace = (anim.match(PACE) ?? []).length;
  if (pace >= 4) add('sb.pace-stack', 'warn', `ערימת מילות האטה בפרומפט ההנפשה (${pace})`, 'להשאיר מילת קצב אחת לכל היותר ולכתוב את המהירות הטבעית של הפעולה');
  const react = REACTION.exec(anim);
  if (react && !CAUSE.test(`${anim.slice(Math.max(0, react.index - 160), react.index + 160)}`)) add('sb.reaction', 'warn', `תגובה בלי סיבה: "${react[0]}"`, 'לכתוב על מה הדמות מגיבה בתוך השוט, או להוריד את התגובה');
  if (opts.voiced && TEXT_IN_IMAGE.test(positive(s.imagePrompt))) add('sb.image-text', 'warn', 'הפרומפט לתמונה מבקש טקסט בתוך הפריים', 'להוריד את הטקסט מהפרומפט לתמונה. טקסט על המסך נבנה בעריכה');
  const asked = /\b(9:16|16:9|1:1|4:5)\b/.exec(positive(s.imagePrompt));
  if (asked && opts.aspect && asked[1] !== opts.aspect) add('sb.aspect', 'warn', `הפרומפט לתמונה ביחס ${asked[1]} והסרטון ב-${opts.aspect}`, `לשנות את היחס בפרומפט לתמונה ל-${opts.aspect} ולהשאיר את הנושא באזור הבטוח`);
  return out;
}
