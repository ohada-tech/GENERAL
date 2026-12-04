/**
 * בדיקות הקוד של הסטורי בורד: מה שאפשר לדעת בוודאות בלי מודל. פונקציה נקייה על נתונים שכבר נטענו,
 * כל ממצא עם מזהה כלל, השוט שלו, ומשפט תיקון שאפשר לשלוח כמו שהוא כהערת תיקון לשוט.
 */
import { hasCharacter, isCodeMotionShot, isGenerativeShot, isOwnerOnlyModel, knownVideoModel, type QualityIssue, type Shot } from '@apos/shared';
import { plainText } from './script-gate.js';
import { MOVE_HE, lintShot, positive, shotMoves, suggestMove, type Move } from './shot-lint.js';

export const MIN_SHOT_SEC = 2;

/** מזהי בדיקות הקוד (נשמרים בדוח כ"מה נבדק") */
export const SB_CODE_RULES = [
  'sb.empty',
  'sb.min-2s',
  'sb.clip-max',
  'sb.total',
  'sb.voice-fit',
  'sb.image-prompt',
  'sb.anim-prompt',
  'sb.model-unknown',
  'sb.owner-model',
  'sb.narration-missing',
  'sb.narration-order',
  'sb.narration-extra',
  'sb.scene-order',
  'sb.duplicate',
  'sb.reuse',
  'sb.move-repeat',
  'sb.push-in',
  'sb.static',
  'sb.move-variety',
  'sb.lock',
  'sb.shake',
  'sb.breath',
  'sb.multi-action',
  'sb.stacked-moves',
  'sb.pace-stack',
  'sb.reaction',
  'sb.image-text',
  'sb.aspect',
  'sb.screen-lines',
  'sb.face-far',
  'sb.bokeh',
  'sb.wardrobe',
  'sb.consistency',
  'sb.refs',
  'sb.end-card',
  'sb.logo-open',
] as const;
export type SbRule = (typeof SB_CODE_RULES)[number];

export interface BoardInput {
  shots: Shot[];
  /** הסצנות של התסריט שממנו נבנה הסטורי בורד */
  scenes: Array<{ narration: string; onScreenText: string }>;
  /** אורך הסרטון באפיון (null = לא נקבע) */
  durationSec: number | null;
  /** אורך הקריינות המאושרת בשניות (null = אין עדיין) */
  voiceSec: number | null;
  voiced: boolean;
  /** יחס התמונה של הסרטון (9:16 / 16:9 / 1:1) */
  aspect: string;
  /** מודל ההנפשה של הפרויקט כשהשוט לא קבע */
  defaultAnimationModel: string;
  ownerOnlyModels: 'ask' | 'replace' | 'allow';
  /** רפרנסים מאושרים לכל שוט */
  refs: Map<string, number>;
}

const IMAGE_MIN = 60;
const ANIM_MIN = 25;
const WIDE = /\b(?:extreme[- ]wide|wide|establishing|long shot|full shot|aerial|drone|ews|ws)\b|רחב|כללי|לונג|מבסס|רחפן|אווירי/i;
const FACE_MATTERS = /\b(?:face|facial|expression|eyes|smil(?:e|es|ing)|looks? (?:at|into|up|down|toward)|gaze|eye contact|reaction|tears?)\b|פנים|הבעה|מבט|עיניים|חיוך|מחייכ|מסתכל|דמעה/i;
const FROM_BEHIND = /\b(?:from behind|back to (?:the )?camera|rear view|over[- ]the[- ]shoulder|silhouette|back view)\b|מהגב|מאחור|גב למצלמה|צללית/i;
const BOKEH = /\b(?:bokeh|blurred (?:people|crowd|figures|background (?:people|figures|crowd))|out[- ]of[- ]focus (?:people|crowd|figures))\b|אנשים מטושטשים|בוקה/i;
const END_CARD = /\b(?:end ?card|end ?frame with (?:the )?logo|pack ?shot|logo (?:reveal|animation|lockup)|final (?:card|frame) with (?:the )?logo)\b|אנד ?קארד|כרטיס (?:ה)?סיום|לוגו (?:מונפש|נחשף|בסוף)|פאקשוט/i;
const LOGO_ONLY = /\blogo\b|לוגו/i;
const REUSE =
  /\b(?:crop(?:ped)?|zoom(?:ed)?(?: in)?|re-?use[sd]?|duplicate|same (?:frame|shot|image|still|composition)|identical (?:to|frame|shot))\s+(?:of|from|as|on|to)?\s*(?:the )?(?:shot|frame)\s*#?\d+|(?:קרופ|חיתוך|זום|הגדלה|שכפול)\s+(?:מ|של|על|מתוך)?\s*(?:ה)?(?:שוט|פריים)\s*\d+|(?:אותו|אותה)\s+(?:שוט|פריים|סטיל|תמונה)\s+(?:כמו|של|מ)(?:ה)?(?:שוט)?\s*\d*/i;

const words = (s: string) => plainText(s).split(' ').filter(Boolean);
const STOP = new Set('a an the of and or in on at to with for from by is are his her their its this that שוט של את על עם אל גם או זה זו הוא היא'.split(' '));
const tokens = (s: string) => new Set(words(positive(s)).filter((w) => w.length > 2 && !STOP.has(w)));
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}
const short = (s: string, n = 70) => {
  const t = String(s ?? '').trim().replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const sec = (n: number) => (Math.round(n * 10) / 10).toString();

/** כל שם דמות בשדה (כמה דמויות מופרדות בפסיק / & / ו-) */
const characterNames = (s: Shot): string[] =>
  hasCharacter(s)
    ? s.character
        .split(/[,،;&+/]|\band\b|\sו(?=[א-ת])/)
        .map((x) => plainText(x.replace(/\([^)]*\)/g, '')))
        .filter((x) => x.length >= 2 && !/^(?:none|אין|ללא)$/.test(x))
    : [];

/** LCS בין שתי רשימות מילים: אילו מילים של a נמצאו לפי הסדר ב-b */
function alignWords(a: string[], b: string[]): { aHit: boolean[]; bHit: boolean[] } {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const aHit = new Array<boolean>(n).fill(false);
  const bHit = new Array<boolean>(m).fill(false);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      aHit[i] = bHit[j] = true;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return { aHit, bHit };
}
/** רצפים של מילים שלא נמצאו (לפחות min מילים) */
function runs(list: string[], hit: boolean[], min: number): Array<{ from: number; to: number; text: string }> {
  const out: Array<{ from: number; to: number; text: string }> = [];
  for (let i = 0; i < list.length; ) {
    if (hit[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < list.length && !hit[j]) j++;
    if (j - i >= min) out.push({ from: i, to: j, text: list.slice(i, j).join(' ') });
    i = j;
  }
  return out;
}

/** הבדיקות עצמן. הסדר בתוצאה: כשלים קודם */
export function boardIssues(b: BoardInput): QualityIssue[] {
  const out: QualityIssue[] = [];
  const add = (rule: SbRule, severity: QualityIssue['severity'], shot: Shot | null, issue: string, fix: string, level: QualityIssue['level'] = 'shot') =>
    out.push({ shotId: shot?.id ?? null, shotNumber: shot?.number ?? null, ruleId: rule, severity, issue: shot ? `שוט ${shot.number}: ${issue}` : issue, fix, source: 'code', level });
  const shots = [...b.shots].sort((x, y) => x.number - y.number);
  if (!shots.length) {
    add('sb.empty', 'fail', null, 'אין שוטים בסטורי בורד', 'לבנות את הסטורי בורד מהתסריט');
    return out;
  }
  const genFrame = (s: Shot) => isGenerativeShot(s, 'frame');
  const genClip = (s: Shot) => isGenerativeShot(s, 'clip');

  /* ---------- זמן ---------- */
  const total = shots.reduce((a, s) => a + (Number(s.durationSec) || 0), 0);
  shots.forEach((s, i) => {
    const d = Number(s.durationSec) || 0;
    if (d < MIN_SHOT_SEC) {
      const prev = shots[i - 1];
      const next = shots[i + 1];
      const donor = [prev, next].filter((x): x is Shot => !!x && (Number(x.durationSec) || 0) - (MIN_SHOT_SEC - d) >= MIN_SHOT_SEC).sort((x, y) => y.durationSec - x.durationSec)[0];
      add('sb.min-2s', 'fail', s, `${d ? `${sec(d)} שניות` : 'אין משך'}, פחות מ-2 שניות`, donor ? `להאריך את השוט ל-2 שניות לפחות ולקצר בהתאם את שוט ${donor.number}` : 'להאריך את השוט ל-2 שניות לפחות, או לאחד את הרגע שלו עם השוט הסמוך');
    }
    if (genClip(s)) {
      const model = knownVideoModel(s.animationModel.trim() || b.defaultAnimationModel);
      const max = model ? model.durations[model.durations.length - 1] : 0;
      if (model && d > max) add('sb.clip-max', 'fail', s, `${sec(d)} שניות, והקליפ הארוך ביותר של ${model.id} הוא ${max}`, `לקצר את השוט ל-${max} שניות לכל היותר, או לפצל אותו לשני שוטים עם זווית אחרת`);
    }
  });
  if (b.durationSec && total) {
    const off = (total - b.durationSec) / b.durationSec;
    if (Math.abs(off) > 0.1)
      add('sb.total', Math.abs(off) > 0.2 ? 'fail' : 'warn', null, `אורך הסטורי בורד ${sec(total)} שניות והאפיון ${b.durationSec} (${off > 0 ? '+' : ''}${Math.round(off * 100)}%)`, off > 0 ? `לקצר את השוטים עד ${b.durationSec} שניות בסך הכל, בלי לרדת מתחת ל-2 שניות לשוט: להוריד שוטים שלא מוסיפים` : `להאריך את השוטים עד ${b.durationSec} שניות בסך הכל: שוטים ארוכים יותר על הרגעים החשובים, לא שוטים חוזרים`);
  }
  if (b.voiced && b.voiceSec && total) {
    if (total < b.voiceSec - 0.3) add('sb.voice-fit', 'fail', null, `השוטים (${sec(total)} שניות) קצרים מהקריינות המאושרת (${sec(b.voiceSec)})`, `להאריך את השוטים כך שיכסו לפחות ${sec(b.voiceSec)} שניות של קריינות ועוד כרטיס סיום`);
    else if (total > b.voiceSec + 8) add('sb.voice-fit', 'warn', null, `השוטים (${sec(total)} שניות) ארוכים מהקריינות (${sec(b.voiceSec)}) ביותר מ-8 שניות`, 'לקצר שוטים בלי קריינות, או להשאיר רק את כרטיס הסיום אחרי המילה האחרונה');
  }

  /* ---------- פרומפטים ומודלים ---------- */
  for (const s of shots) {
    if (isCodeMotionShot(s)) continue;
    if (genFrame(s) && s.imagePrompt.trim().length < IMAGE_MIN)
      add('sb.image-prompt', 'fail', s, s.imagePrompt.trim() ? `פרומפט התמונה קצר מדי ("${short(s.imagePrompt, 40)}")` : 'אין פרומפט לתמונה', 'לכתוב פרומפט תמונה מלא: מי בפריים ומה הוא עושה, איפה, גודל שוט ועדשה, מקור האור, ומה ברקע');
    if (genClip(s)) {
      if (s.animationPrompt.trim().length < ANIM_MIN) add('sb.anim-prompt', 'fail', s, s.animationPrompt.trim() ? 'פרומפט ההנפשה קצר מדי' : 'אין פרומפט להנפשה', 'לכתוב פרומפט הנפשה: תנועת מצלמה אחת, פעולה אחת שרואים, ומה משתנה מתחילת השוט לסופו');
      const text = s.animationModel.trim();
      if (text && !knownVideoModel(text)) add('sb.model-unknown', 'fail', s, `מודל ההנפשה "${short(text, 40)}" לא מוכר, והטייס לא מריץ מודל שלא זיהה`, 'לבחור מודל הנפשה מהרשימה (Kling 3.0 כברירת מחדל), או לסמן "ידני / אחר" כשהחומר מגיע מבחוץ');
      else if (isOwnerOnlyModel(text || b.defaultAnimationModel) && b.ownerOnlyModels !== 'allow')
        add('sb.owner-model', 'warn', s, `${text || b.defaultAnimationModel} רץ רק אצלך, ואין אישור להריץ אותו בהפקה הזאת`, b.ownerOnlyModels === 'replace' ? 'השוט יונפש במודל ברירת המחדל של הפרויקט' : 'לאשר את המודל להפקה הזאת, או להחליף למודל ברירת המחדל');
    }
  }

  /* ---------- קריינות ---------- */
  if (b.voiced) {
    const scriptWords = b.scenes.flatMap((x) => words(x.narration));
    const owner: number[] = [];
    const shotWords: string[] = [];
    shots.forEach((s, i) => {
      for (const w of words(s.narration)) {
        shotWords.push(w);
        owner.push(i);
      }
    });
    if (scriptWords.length && !shotWords.length) add('sb.narration-missing', 'fail', null, 'לשוטים אין קריינות', 'לחלק את הקריינות של התסריט בין השוטים, מילה במילה ולפי הסדר');
    else if (scriptWords.length) {
      const { aHit, bHit } = alignWords(scriptWords, shotWords);
      const free = new Set(shotWords.filter((_, k) => !bHit[k]));
      for (const r of runs(scriptWords, aHit, 3).slice(0, 4)) {
        const piece = scriptWords.slice(r.from, r.to);
        const at = piece.filter((w) => free.has(w)).length / piece.length >= 0.8;
        const where = at ? shots.find((s) => ` ${words(s.narration).join(' ')} `.includes(` ${piece.slice(0, 3).join(' ')} `)) : undefined;
        if (where) add('sb.narration-order', 'fail', where, `הקריינות "${short(r.text, 60)}" לא במקום שלה ברצף`, 'להעביר את המשפט לשוט שבו הוא נאמר בתסריט, כך שהקריינות של השוטים תהיה בסדר של התסריט');
        else add('sb.narration-missing', 'fail', null, `הקריינות "${short(r.text, 70)}" לא מופיעה באף שוט`, `להוסיף שוט שממחיש את "${short(r.text, 50)}", או לשייך את המשפט לשוט הקיים שמראה אותו`);
      }
      const extra = runs(shotWords, bHit, 4);
      for (const r of extra.slice(0, 2)) {
        const s = shots[owner[r.from]];
        if (!r.text.split(' ').every((w) => scriptWords.includes(w))) add('sb.narration-extra', 'warn', s, `קריינות שלא כתובה בתסריט: "${short(r.text, 60)}"`, 'להחזיר לשוט את הקריינות בדיוק כמו בתסריט. שינוי טקסט עובר דרך התסריט');
      }
    }
  }
  for (let i = 1; i < shots.length; i++)
    if (shots[i].sceneIndex < shots[i - 1].sceneIndex) {
      add('sb.scene-order', 'warn', shots[i], `שייך לסצנה ${shots[i].sceneIndex + 1} אחרי שוט מסצנה ${shots[i - 1].sceneIndex + 1}`, 'לסדר את השוטים לפי סדר הסצנות בתסריט');
      break;
    }

  /* ---------- שוט חוזר ---------- */
  const seen: Array<{ s: Shot; t: Set<string> }> = [];
  for (const s of shots) {
    const reuse = REUSE.exec(positive(`${s.imagePrompt} \n ${s.action} \n ${s.animationPrompt}`));
    if (reuse) add('sb.reuse', 'fail', s, `השוט בנוי משוט אחר ("${short(reuse[0], 40)}")`, 'לבנות לשוט דימוי משלו: רגע אחר, זווית אחרת או גודל אחר. לא קרופ, לא זום ולא שכפול של שוט קיים');
    if (!genFrame(s) || isCodeMotionShot(s)) continue;
    const t = tokens(`${s.imagePrompt} ${s.action}`);
    const twin = seen.find((x) => jaccard(x.t, t) >= 0.8 || (plainText(x.s.imagePrompt) === plainText(s.imagePrompt) && !!s.imagePrompt.trim()));
    if (twin && !reuse) add('sb.duplicate', 'fail', s, `כמעט זהה לשוט ${twin.s.number}`, `לבנות לשוט דימוי אחר משוט ${twin.s.number}: רגע אחר בפעולה, גודל שוט אחר וזווית אחרת`);
    seen.push({ s, t });
  }

  /* ---------- מצלמה ---------- */
  const clips = shots.filter((s) => genClip(s) && !isCodeMotionShot(s));
  const moves = new Map(clips.map((s) => [s.id, shotMoves(s)]));
  const main = (s: Shot): Move | undefined => moves.get(s.id)?.[0];
  let pushes = 0;
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const m = main(s);
    if (!moves.has(s.id)) continue;
    const prev = i > 0 ? main(shots[i - 1]) : undefined;
    const near = [prev, i + 1 < shots.length ? main(shots[i + 1]) : undefined].filter((x): x is Move => !!x);
    if (m === 'push-in' && ++pushes > 1) {
      add('sb.push-in', 'fail', s, `התקרבות שוב (פעם ${pushes} בסרט)`, `להחליף את ההתקרבות ב${suggestMove(s, ['push-in', ...near])}`);
      continue;
    }
    if (m && m !== 'static' && prev === m) add('sb.move-repeat', 'fail', s, `אותה תנועת מצלמה כמו בשוט ${shots[i - 1].number} (${MOVE_HE[m]})`, `להחליף את תנועת המצלמה ב${suggestMove(s, [m, ...near])}, כך ששני שוטים צמודים לא זזים אותו דבר`);
    else if (!m || m === 'static') add('sb.static', 'warn', s, m ? 'מצלמה סטטית' : 'אין תנועת מצלמה בפרומפט ההנפשה', `לתת למצלמה תנועה אחת עם סיבה בפעולה: ${suggestMove(s, near)}`);
  }
  const kinds = new Set([...moves.values()].map((l) => l[0]).filter((m) => m && m !== 'static'));
  if (clips.length >= 8 && kinds.size < 4) add('sb.move-variety', 'warn', null, `רק ${kinds.size} סוגי תנועת מצלמה ב-${clips.length} שוטים`, 'לגוון: לפחות 4 סוגי תנועה בסרט (תנועה צדית, קריין, קשת, טילט, מעבר פוקוס), כל אחד עם סיבה');

  /* ---------- פגמים ידועים בטקסט של שוט ---------- */
  for (const s of shots) {
    if (isCodeMotionShot(s) || (!genFrame(s) && !genClip(s))) continue;
    const lints = lintShot(s, { voiced: b.voiced, aspect: b.aspect });
    for (const l of lints) {
      // פגמי הנפשה רק בשוט שמונפש במודל; פגמי תמונה רק בשוט שהתמונה שלו נוצרת
      if (['sb.image-text', 'sb.aspect'].includes(l.id) ? !genFrame(s) : !genClip(s)) continue;
      add(l.id as SbRule, l.severity, s, l.issue, l.fix);
    }
    const all = positive(`${s.imagePrompt} \n ${s.action} \n ${s.shotType}`);
    if (genFrame(s) && hasCharacter(s) && WIDE.test(s.shotType || s.imagePrompt.slice(0, 80)) && FACE_MATTERS.test(all) && !FROM_BEHIND.test(all))
      add('sb.face-far', 'warn', s, 'שוט רחב שבו הפנים חשובות: הן ייצאו קטנות מ-150 פיקסל ומעוותות', 'לקרב לשוט בינוני כדי שהפנים יהיו גדולות וחדות, או לצלם את הדמות מהגב');
    if (genFrame(s) && BOKEH.test(all)) add('sb.bokeh', 'warn', s, 'אנשים מטושטשים ברקע', 'אנשים ברקע בפוקוס סביר ובגודל אמיתי, בלי בוקה על אנשים');
  }

  /* ---------- טקסט על המסך (מהתסריט) ---------- */
  b.scenes.forEach((sc, i) => {
    const lines = sc.onScreenText.split(/\n|\s\|\s|\s\/\s/).filter((x) => x.trim()).length;
    const s = shots.find((x) => x.sceneIndex === i);
    if (lines > 2 && s && i < b.scenes.length - 1) add('sb.screen-lines', 'warn', s, `${lines} שורות טקסט על המסך בסצנה ${i + 1}`, 'עד 2 שורות בכל רגע: לפצל את הטקסט לפעימות שמתחלפות בין השוטים של הסצנה', 'edit');
  });

  /* ---------- דמויות ---------- */
  const byName = new Map<string, Shot[]>();
  for (const s of shots) for (const n of characterNames(s)) byName.set(n, [...(byName.get(n) ?? []), s]);
  for (const [name, list] of byName) {
    if (list.length < 2) continue;
    const dressed = list.filter((s) => s.wardrobe.trim());
    const first = dressed[0];
    if (first) {
      const other = dressed.find((s) => jaccard(tokens(s.wardrobe), tokens(first.wardrobe)) < 0.4 && !/(?:מחליף|מחליפה|changes|new outfit|later|אחר כך)/i.test(`${s.wardrobe} ${s.consistencyNotes}`));
      if (other) add('sb.wardrobe', 'warn', other, `הלבוש של ${name} שונה משוט ${first.number}: "${short(other.wardrobe, 50)}" מול "${short(first.wardrobe, 50)}"`, `להשוות את הלבוש של ${name} לשוט ${first.number}, אלא אם התסריט מחליף לו בגד`);
      const bare = list.find((s) => !s.wardrobe.trim() && genFrame(s));
      if (bare) add('sb.wardrobe', 'warn', bare, `אין תיאור לבוש ל-${name}`, `להעתיק את הלבוש של ${name} משוט ${first.number}`);
    }
    const noNotes = list.filter((s) => genFrame(s) && !s.consistencyNotes.trim());
    if (noNotes.length === list.length) add('sb.consistency', 'warn', list[0], `אין הערת עקביות ל-${name} באף שוט`, `לכתוב בהערות העקביות של ${name}: גיל, מבנה, שיער ולבוש קבועים, ומאיזה שוט הוא נלקח`);
    const withRefs = list.filter((s) => (b.refs.get(s.id) ?? 0) > 0);
    if (withRefs.length && withRefs.length < list.length) {
      const miss = list.find((s) => !(b.refs.get(s.id) ?? 0) && genFrame(s));
      if (miss) add('sb.refs', 'warn', miss, `ל-${name} יש רפרנס מאושר בשוט ${withRefs[0].number} ולא בשוט הזה`, `לצרף לשוט את הרפרנס המאושר של ${name} משוט ${withRefs[0].number}`);
    }
  }

  /* ---------- סוף ---------- */
  const endAt = shots.findIndex((s) => END_CARD.test(`${s.action} ${s.imagePrompt} ${s.shotType}`));
  if (endAt >= 0 && endAt < shots.length - 1 && !shots.slice(endAt + 1).every((s) => END_CARD.test(`${s.action} ${s.imagePrompt} ${s.shotType}`)))
    add('sb.end-card', 'fail', shots[endAt], 'כרטיס הסיום לא בסוף הסרט', 'להעביר את כרטיס הסיום לשוט האחרון. אחריו לא בא אף שוט');
  else if (endAt < 0) add('sb.end-card', 'warn', null, 'אין כרטיס סיום בסטורי בורד', 'להוסיף שוט אחרון של כרטיס סיום: רקע לבן סוליד בפייד, הלוגו מונפש במרכז וה-CTA', 'edit');
  if (shots.length > 2 && LOGO_ONLY.test(positive(`${shots[0].action} ${shots[0].imagePrompt}`)) && !END_CARD.test(shots[0].imagePrompt) && !/מוצר|product|packag|אריזה/i.test(shots[0].imagePrompt))
    add('sb.logo-open', 'warn', shots[0], 'לוגו בפתיחה', 'לפתוח ברגע מהסיפור. הלוגו מופיע רק בכרטיס הסיום');

  const fails = out.filter((i) => i.severity === 'fail');
  return [...fails, ...out.filter((i) => i.severity !== 'fail')].slice(0, 60);
}
