/**
 * בניית EDL מנתוני הפרויקט (טהור, בלי שרת): מה על המסך בכל רגע, לפי הקריינות.
 *
 * הסמנטיקה שהמנוע (tools/edit-engine) מרנדר לפיה:
 * - clips רציפים: clips[i].end === clips[i+1].start, הראשון מתחיל ב-0. בלי שינוי מהירות: הקטע מהמקור הוא [inSec, inSec + (end - start)].
 * - transition שייך לקליפ הנכנס. למעבר באורך sec שמורים sec שניות של חומר אחרי הקטע של הקליפ היוצא, ו-sec/2 לפני inSec של הנכנס
 *   (מושן נכנס מפריים 0: שם המנוע מחזיק את הפריים הראשון). כך עובד גם מעבר ממורכז על החיתוך וגם מעבר שמתחיל בו.
 * - voice.words בשעון של קובץ הקריינות. בטיימליין: startSec + t כש-pieces ריק; אחרת לפי הקטע [srcFrom, srcTo, atTimeline] שמכיל את המילה.
 * - endCard נכנס בפייד (fadeSec) מ-startSec מעל הקליפ האחרון, שנמשך עד startSec + overlapSec. סוף הסרט = startSec + durationSec = edl.durationSec.
 * - music.startSec = מאיפה בקובץ המוזיקה; בטיימליין היא מ-0 ועד הסוף, ופייד אאוט על המיקס כולו.
 * - clip.audio.role: mute = בלי סאונד הקליפ; ambience = מתחת לקול (gainDb); dialogue = הקול של השוט, והקריינות שותקת בזמנו.
 * - עוגנים (startAt / endAt / sfx.at): w12-0.08 תחילת מילה 12 ב-voice.words · e19 סופה · c3 או c3.start / c3.end שוט מספר 3 · end · מספר. הזמנים בשניות תמיד מעודכנים.
 */
import { alignNarration, edlTokens, type LineSpan, type TimedWord } from './edl-align.js';
import { sameVoice, timeMap, twinClip, type EditBase, type EdlFilmField } from './edl-base.js';
import { endChoices, layoutVoice, solveCuts, type CutShot, type CutSolution, type CutTarget, type VoiceBlock, type VoiceLayout } from './edl-cut.js';
import { lintEdl, spokenLine } from './edl-lint.js';
import { DEFAULT_EDIT_PRIORS, moveKind, sfxRoleOf, type EditPriors } from './edl-priors.js';
import { anchorFor, captionsFromWords, compileAnchor, cutFrameBefore, frameSec, snapFrame, toFrame, voiceTimeline, type CaptionChunk, type TimelineWord } from './edl-time.js';
import { edlClipSchema, edlSchema, MIN_SHOT_SEC, type Edl, type EdlClip, type EdlExport, type EdlIssue, type EdlTransition, type EdlWord, type SfxRole } from './edl.js';

export * from './edl-align.js';
export * from './edl-base.js';
export * from './edl-cut.js';
export * from './edl-lint.js';
export * from './edl-priors.js';
export * from './edl-time.js';

export interface EdlShotInput {
  id: string;
  number: number;
  narration: string;
  /** המשך המתוכנן בסטורי בורד */
  durationSec: number;
  sceneIndex: number;
  kind: 'clip' | 'motion' | 'still';
  /** ריק מותר רק לכרטיס סיום (המנוע בונה אותו) */
  src: string;
  /** אורך הקובץ; null = לא ידוע */
  sourceSec: number | null;
  fps?: number | null;
  /** הקטע הטוב בקליפ (שניות מהמקור), כשבדיקה סימנה אותו */
  window?: [number, number] | null;
  /** דיאלוג: הקול של הקליפ נשמע, והקריינות שותקת */
  dialogue?: boolean;
  /** איפה בקליפ מדברים */
  speech?: [number, number] | null;
  ambience?: boolean;
  hero?: boolean;
  endCard?: boolean;
  /** תנועה בעריכה על תמונה, כי הסטורי בורד ביקש */
  editMove?: boolean;
  focus?: [number, number] | null;
  /** התפקיד בסיפור (hook / problem / solution / cta) */
  role?: string;
  movement?: string;
  place?: string;
  onScreenText?: string;
}

export interface EdlBuildInput {
  projectId?: string;
  title?: string;
  language?: string;
  width: number;
  height: number;
  fps?: number | null;
  shots: EdlShotInput[];
  voice: { src: string; words: EdlWord[]; durationSec: number | null; gainDb?: number } | null;
  /** hitSec = איפה בקובץ המוזיקה עולה (אם ידוע): נוחת על הפתרון */
  music: { src: string; durationSec?: number | null; startSec?: number; hitSec?: number | null; licence?: string; candidates?: Array<{ src: string; label: string }> } | null;
  sfx?: Array<{ src: string; label: string; shotId: string | null; offsetSec: number; role?: SfxRole }>;
  captions?: 'off' | 'burn';
  endCard?: { lines: string[]; logo?: string; background?: string; color?: string; durationSec?: number } | null;
  grade?: 'none' | 'subtle';
  /** undefined = לא נבדק */
  editZoom?: boolean;
  variants?: Array<{ id: string; width: number; height: number }>;
  exports?: EdlExport[];
  brandColor?: string;
  targetSec?: number | null;
  /** טון רגוע / יוקרתי / רגשי: מעברים רכים מותרים */
  calm?: boolean;
  needMusic?: boolean;
  needEndCard?: boolean;
  priors?: EditPriors;
  /** עריכה קודמת שמישהו שינה: מתזמנים אותה מחדש, לא בונים מאפס */
  base?: EditBase | null;
  /** מקורות שמותר להשתמש בהם (מה שנפסל או נמחק לא חוזר); בלי — לא נבדק */
  allowedSrc?: ReadonlySet<string> | null;
  durations?: Record<string, number | null | undefined>;
}

interface Unit {
  s: EdlShotInput;
  line: string;
  key: string;
  group: number;
  rider: boolean;
  shares: number;
  span: LineSpan | null;
}

interface FilmPlan {
  fps: number;
  clips: EdlClip[];
  voice: Edl['voice'];
  timeline: TimelineWord[];
  /** דיאלוגים מתוך השוטים, לכתוביות */
  spoken: Array<{ start: number; end: number; text: string; shotId: string }>;
  cardStart: number | null;
  cardShot: EdlShotInput | null;
  cardSec: number;
}

const clamp = (x: number, a: number, b: number) => Math.min(Math.max(x, a), Math.max(a, b));
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r1 = (x: number) => Math.round(x * 10) / 10;
/** כמה דוחים את הקריינות לכל היותר כדי לפתוח בשוט שקט, וכמה זה עולה (הקול צריך להתחיל מיד) */
const MAX_DELAY = 4;
const DELAY_COST = 8;
/** שקט שנפתח בקריינות בשביל שוט בלי קריינות באמצע */
const MAX_BREAK = 0.7;

/* ---------- קריינות משוערת ---------- */

/** קריינות בלי תזמון למילים: הערכה לפי אורך הטקסט, רק כדי לפרוס שוטים (העריכה מסומנת) */
function estimateWords(lines: string[], durationSec: number): TimedWord[] {
  const list = lines.flatMap((l) => {
    const ws = l.split(/\s+/).filter((w) => edlTokens(w).length);
    return ws.map((text, i) => ({ text, last: i === ws.length - 1 }));
  });
  const weight = list.reduce((t, w) => t + w.text.length + 2 + (w.last ? 3 : 0), 0);
  if (!weight) return [];
  const per = Math.max(0.5, durationSec - 0.3) / weight;
  let at = 0.15;
  return list.map((w) => {
    const len = (w.text.length + 1) * per;
    const out = { text: w.text, start: r3(at), end: r3(at + len) };
    at += len + per + (w.last ? 3 * per : 0);
    return out;
  });
}

/* ---------- שורות ---------- */

/** שוטים עוקבים שכתובה בהם אותה שורה (או הסוף שלה) חולקים אותה */
function toUnits(shots: EdlShotInput[]): Unit[] {
  const units: Unit[] = [];
  let group = -1;
  for (const s of shots) {
    const line = spokenLine(s.narration);
    const key = edlTokens(line).join(' ');
    const prev = units.at(-1);
    const rider = !!prev && !!key && !s.dialogue && !prev.s.dialogue && (prev.key === key || prev.key.endsWith(` ${key}`));
    if (!rider) group++;
    units.push({ s, line, key, group, rider, shares: 1, span: null });
  }
  for (const u of units) u.shares = units.filter((x) => x.group === u.group).length;
  return units;
}

/* ---------- מעברים ---------- */

type Cut = EdlClip['transition'];
const HARD: Cut = { type: 'cut', sec: 0, sfx: '' };
/** מעבר קצר מזה הוא תקלה, לא מעבר */
const MIN_TRANSITION = 0.4;
const floor05 = (x: number) => Math.floor(x * 20 + 1e-6) / 20;

/** חיתוך הוא ברירת המחדל. מעבר רק בגבול של מושן, ובמעט מחילופי הרעיון (פתרון, קריאה לפעולה, מקום חדש) */
function planTransitions(shots: EdlShotInput[], input: EdlBuildInput, p: EditPriors): Cut[] {
  const out: Cut[] = shots.map(() => ({ ...HARD }));
  for (let k = 1; k < shots.length; k++)
    if (shots[k]!.kind === 'motion' || shots[k - 1]!.kind === 'motion') out[k] = { type: p.motionTransition, sec: p.transitionSec, sfx: '' };
  const budget = Math.round((shots.length - 1) * p.transitionShare);
  const ranked: Array<{ k: number; score: number }> = [];
  for (let k = 2; k < shots.length; k++) {
    const a = shots[k - 1]!;
    const b = shots[k]!;
    if (out[k]!.type !== 'cut' || a.sceneIndex === b.sceneIndex || a.dialogue || b.dialogue) continue;
    const role = b.role && b.role !== a.role ? b.role : '';
    const score = (role === 'solution' ? 3 : role === 'cta' ? 2 : role === 'proof' || role === 'transition' ? 1.2 : 0) + (a.place && b.place && a.place !== b.place ? 1.5 : 0);
    if (score >= 1) ranked.push({ k, score });
  }
  ranked.sort((x, y) => y.score - x.score || x.k - y.k);
  let used = 0;
  let soft = 0;
  let wiped = false;
  let turn = 0;
  for (const { k } of ranked) {
    if (used >= budget) break;
    if (out[k - 1]!.type !== 'cut' || (out[k + 1] && out[k + 1]!.type !== 'cut')) continue;
    const move = moveKind(shots[k - 1]!.movement ?? '');
    let type: EdlTransition;
    if (input.calm) {
      if (soft >= 2) break;
      type = 'dissolve';
      soft++;
    } else if (shots[k]!.role === 'solution' && input.brandColor && !wiped) {
      type = 'wipe';
      wiped = true;
    } else if (move === 'lateral' && p.transitionTypes.includes('whip')) type = 'whip';
    else if (move === 'in' && p.transitionTypes.includes('zoom')) type = 'zoom';
    else type = p.transitionTypes[turn++ % p.transitionTypes.length]!;
    out[k] = { type, sec: p.transitionSec, sfx: '' };
    used++;
  }
  return out;
}

/* ---------- אורכים ---------- */

function cutShot(s: EdlShotInput, k: number, n: number, o: { inSec: number; outSec: number; card: boolean; p: EditPriors; span: [number, number] | null; shares: number }): CutShot {
  const { p } = o;
  const max = s.kind === 'still' ? Infinity : (s.sourceSec ?? Math.max(s.durationSec || 0, 4));
  const head = s.kind === 'clip' && !s.dialogue ? Math.max(p.headSec, o.inSec / 2) : 0;
  const soft = Math.max(Math.min(MIN_SHOT_SEC, max), max - head - o.outSec);
  const c: CutShot = { span: o.span, shares: o.shares, must: !!s.dialogue, maxSec: max, softMaxSec: soft, lo: MIN_SHOT_SEC, hi: p.softMaxSec, hardMax: p.hardMaxSec, want: null, wantWeight: 0 };
  if (s.dialogue) return { ...c, softMaxSec: max, hi: Infinity, hardMax: Infinity };
  if (s.kind === 'motion') {
    // מושן נבנה לאורך מדויק: לא חותכים אותו באמצע, ומשאירים זנב רק למעבר
    return { ...c, hi: Infinity, hardMax: Infinity, want: Number.isFinite(max) ? Math.max(MIN_SHOT_SEC, max - o.outSec) : null, wantWeight: 0.5 };
  }
  if (k === 0 && n > 1) return { ...c, hi: Math.min(2.8, p.hookMaxSec), hardMax: p.hookMaxSec };
  if (k === n - 1) return { ...c, lo: p.heroMinSec + (o.card ? 0.3 : 0), hi: 4.2, hardMax: 5 };
  if (s.hero) return { ...c, lo: p.heroMinSec, hi: p.hardMaxSec, hardMax: p.hardMaxSec + 0.6 };
  if (!o.span) return { ...c, want: clamp(s.durationSec || 2.4, MIN_SHOT_SEC, 3.5), wantWeight: 0.6 };
  return c;
}

/** מאיפה בקליפ: אחרי ההתחלה הקפואה, עם חומר למעברים משני הצדדים, ובתוך הקטע הטוב כשהוא ידוע */
function pickIn(s: EdlShotInput, len: number, o: { head: number; tail: number; hook: boolean; p: EditPriors; speechAt?: number }): number {
  if (s.kind !== 'clip') return 0;
  if (s.sourceSec === null) return r3(o.head);
  const free = Math.max(0, s.sourceSec - len);
  if (o.speechAt !== undefined) return r3(clamp(o.speechAt, 0, free));
  const lo = Math.min(o.head, free);
  const hi = Math.max(lo, free - o.tail);
  if (s.window && s.window[1] > s.window[0]) {
    const [a, b] = s.window;
    return r3(clamp(b - a >= len ? a : a - (len - (b - a)) / 2, lo, hi));
  }
  // בפתיחה נכנסים כשהפעולה כבר קורית
  const base = Math.min(1, o.p.headSec + 0.15 * Math.max(0, free - o.p.headSec)) + (o.hook ? 0.15 : 0);
  return r3(clamp(base, lo, hi));
}

/* ---------- תוכנית חדשה ---------- */

function planFilm(input: EdlBuildInput, issues: EdlIssue[]): FilmPlan {
  const p = input.priors ?? DEFAULT_EDIT_PRIORS;
  const shots = [...input.shots];
  let cardShot: EdlShotInput | null = null;
  const tail = shots.at(-1);
  if (tail?.endCard && tail.kind !== 'clip' && shots.length > 1) {
    cardShot = tail;
    shots.pop();
  }
  const real = shots.filter((s) => s.kind === 'clip');
  const fps = input.fps ?? (real.length && real.every((s) => s.fps && Math.abs(s.fps - 24) < 0.5) && !shots.some((s) => s.kind === 'motion') ? 24 : 30);
  const wantCard = !!cardShot || !!input.endCard;
  const units = toUnits(shots);
  const trans = planTransitions(shots, input, p);
  const spoken = !!input.voice && (input.voice.words.length > 0 || (input.voice.durationSec ?? 0) > 0);
  return spoken ? planSpoken(input, p, fps, units, trans, cardShot, wantCard, issues) : planSilent(input, p, fps, units, trans, cardShot, wantCard);
}

function cardSeconds(input: EdlBuildInput, p: EditPriors, cardShot: EdlShotInput | null, filmSec: number, lineSec: number): number {
  const natural = cardShot?.src && cardShot.sourceSec ? cardShot.sourceSec : null;
  const board = cardShot && cardShot.durationSec >= 3 && cardShot.durationSec <= 5 ? cardShot.durationSec : null;
  const wanted = natural ?? input.endCard?.durationSec ?? board ?? (filmSec <= 20 ? p.endCardShortSec : p.endCardSec);
  return clamp(Math.max(wanted, lineSec ? lineSec + 1.2 : 0), 2.5, 12);
}

/** סרט עם קריינות: הקול קובע את הזמן */
function planSpoken(input: EdlBuildInput, p: EditPriors, fps: number, units: Unit[], trans: Cut[], cardShot: EdlShotInput | null, wantCard: boolean, issues: EdlIssue[]): FilmPlan {
  const v = input.voice!;
  const n = units.length;
  const leaders = units.filter((u) => !u.rider);
  const lines = [...leaders.map((u) => u.line), cardShot ? spokenLine(cardShot.narration) : ''];
  const estimated = !v.words.length;
  const words: TimedWord[] = estimated ? estimateWords(lines.filter((_, i) => !leaders[i]?.s.dialogue), v.durationSec ?? 10) : v.words;
  const spans = alignNarration(lines, words);
  leaders.forEach((u, i) => {
    u.span = spans[i] ?? null;
  });
  for (const u of units) if (u.rider) u.span = units.find((x) => x.group === u.group && !x.rider)!.span;
  const cardSpan = spans[leaders.length] ?? null;

  // דיאלוג: הקטע נשמע מהשוט, והמילים שלו יורדות מהקריינות
  const drop = new Set<number>();
  const blocks: VoiceBlock[] = [];
  units.forEach((u, k) => {
    if (!u.s.dialogue) return;
    const said = u.span && u.span.coverage >= 0.6 ? u.span : null;
    if (said) for (let i = said.first; i <= said.last; i++) drop.add(i);
    const speech = u.s.speech && u.s.speech[1] > u.s.speech[0] ? u.s.speech[1] - u.s.speech[0] : Math.max(1.2, (u.s.sourceSec ?? u.s.durationSec ?? 3) - 0.4);
    const next = units.slice(k + 1).find((x) => !x.s.dialogue && x.span);
    blocks.push({ shot: k, sec: r3(speech), before: said ? said.last + 1 : (next?.span?.first ?? cardSpan?.first ?? words.length) });
    u.span = said;
  });
  /** מה נשאר מהשורה בקריינות אחרי שהדיאלוגים ירדו */
  const heard = (s: LineSpan | null) => {
    if (!s) return null;
    let { first, last } = s;
    while (first <= last && drop.has(first)) first++;
    while (last >= first && drop.has(last)) last--;
    return first <= last ? { first, last } : null;
  };
  const talks = (u: Unit) => !!u.s.dialogue || !!heard(u.span);
  const lead = Math.max(0, units.findIndex(talks));
  const anyTalk = units.some(talks);
  let trailing = 0;
  for (let k = n - 1; anyTalk && k > 0 && !talks(units[k]!); k--) trailing++;

  const attempt = (delay: number, breaks: Map<number, number>) => {
    const lay = layoutVoice(words, v.durationSec, { delay, drop, breaks, blocks });
    const at = new Map(lay.words.map((w) => [w.i, w]));
    const sec = (s: LineSpan | null): [number, number] | null => {
      const h = heard(s);
      return h && at.has(h.first) && at.has(h.last) ? [at.get(h.first)!.start, at.get(h.last)!.end] : null;
    };
    const cs = sec(cardSpan);
    const spanOf = units.map((u, k): [number, number] | null => {
      if (!u.s.dialogue) return sec(u.span);
      const b = lay.blocks.find((x) => x.shot === k)!;
      return [b.start, b.end];
    });
    const shots = units.map((u, k) => cutShot(u.s, k, n, { inSec: trans[k]!.sec, outSec: trans[k + 1]?.sec ?? 0, card: wantCard, p, span: spanOf[k]!, shares: u.shares }));
    const events: TimedWord[] = [...lay.words, ...lay.blocks.map((b) => ({ text: '.', start: b.start, end: b.end }))].sort((a, b) => a.start - b.start);
    const targets: CutTarget[] = [];
    for (let k = 1; k < n; k++) {
      const u = units[k]!;
      const mine = spanOf[k]!;
      const before = spanOf[k - 1]!;
      if (u.rider) {
        // שורה אחת על כמה שוטים: לפי החלק שכתוב בשוט, אחרת לפי המשכים המתוכננים
        const group = units.filter((x) => x.group === u.group);
        const total = edlTokens(group[0]!.line).length || 1;
        const own = edlTokens(u.line).length;
        const planned = (list: Unit[]) => list.reduce((t, x) => t + (x.s.durationSec || 2.5), 0);
        const f = own < total ? 1 - own / total : planned(group.slice(0, group.indexOf(u))) / planned(group);
        targets.push({ at: mine ? mine[0] + f * (mine[1] - mine[0]) : null, early: 0.5, late: 0.5 });
      } else if (mine) targets.push({ at: mine[0] - p.cutLeadSec, early: 1.2, late: 1 });
      else if (before) targets.push({ at: before[1] + 0.12, early: 0.5, late: 0.35 });
      else targets.push({ at: null, early: 0, late: 0 });
    }
    const body = cs ? events.filter((w) => w.start < cs[0] - 1e-6) : events;
    const spokenEnd = body.length ? Math.max(...body.map((w) => w.end)) : (v.durationSec ?? 0);
    const overlapF = Math.round(p.endCardOverlapSec * fps);
    // שורה שנאמרת על הכרטיס: הוא עולה איתה
    const ends = cs
      ? [{ frame: Math.max(1, cutFrameBefore(spokenEnd, cs[0], fps, p.cutLeadSec) + overlapF), cost: 0 }]
      : endChoices(spokenEnd, fps, { card: wantCard, overlapSec: p.endCardOverlapSec, trailSec: trailing * 2.2 });
    const sol = solveCuts({ fps, minSec: MIN_SHOT_SEC, words: body, shots, targets, ends, leadSec: p.cutLeadSec });
    const opened = [...breaks.values()].reduce((t, x) => t + (x > 0 ? 3 + 6 * x : 0), 0);
    return { lay, sol, cs, cost: sol.cost + DELAY_COST * Math.max(0, (events[0]?.start ?? 0) - 0.3) + opened, delay, breaks };
  };

  let best = attempt(0, new Map());
  if (best.sol.violations.length && lead > 0) {
    // פתיחה בלי קריינות שאין לה מקום מעל השורה הראשונה: דוחים את הקול, כמה שפחות
    for (let d = 0.5; d <= Math.min(MAX_DELAY, lead * 2.6); d += 0.5) {
      const t = attempt(d, best.breaks);
      if (t.cost < best.cost) best = t;
    }
  }
  if (best.sol.violations.length) {
    // שוטים שקטים באמצע שאין להם מקום: פותחים פאוזה בשקט שבין שתי שורות
    const runs: Array<{ word: number; count: number }> = [];
    for (let k = 1; k < n; k++) {
      if (talks(units[k]!) || !talks(units[k - 1]!)) continue;
      let e = k;
      while (e < n && !talks(units[e]!)) e++;
      const next = e < n ? heard(units[e]!.span) : null;
      if (!next || next.first === 0) continue;
      if (words[next.first]!.start - words[next.first - 1]!.end >= 0.08) runs.push({ word: next.first, count: e - k });
    }
    for (let round = 0; round < 2 && best.sol.violations.length; round++)
      for (const run of runs) {
        const cur = best;
        // פאוזה שלא באה מהקריין נשמעת כטעות עריכה: לכל היותר 0.7 שנ׳ (מעבר לזה רק בהחלטה של הבעלים)
        for (const extra of [0, 0.2, 0.35, 0.5, MAX_BREAK]) {
          const b = new Map(cur.breaks);
          if (extra) b.set(run.word, extra);
          else b.delete(run.word);
          const t = attempt(cur.delay, b);
          if (t.cost < best.cost) best = t;
        }
      }
  }

  const { lay, sol, cs } = best;
  const room = lay.endSec - (cs ? cs[1] - cs[0] : 0);
  if (sol.violations.length && n * MIN_SHOT_SEC > room + 1.2)
    issues.push({ code: 'too_many_shots', severity: 'fail', message: `${n} שוטים על ${r1(room)} שנ׳ של קריינות: אין 2 שניות לכל שוט. צריך לאחד שורות על שוט אחד` });
  const material = units.reduce((t, u) => t + (u.s.kind === 'still' ? 6 : (u.s.sourceSec ?? 5)), 0);
  if (material < room - 0.5) issues.push({ code: 'not_enough_footage', severity: 'fail', message: `יש ${r1(material)} שנ׳ של קליפים ל-${r1(room)} שנ׳ של קריינות. חסרים שוטים או קליפים ארוכים יותר` });
  units.forEach((u, k) => {
    if (u.line && !u.s.dialogue && !u.rider && !estimated && !heard(u.span))
      issues.push({ code: 'line_lost', severity: 'warn', message: `שוט ${u.s.number}: השורה שלו לא נמצאה בקריינות, השוט תוזמן לפי השכנים`, shotNumber: u.s.number, atSec: frameSec(sol.frames[k]!, fps) });
  });
  if (estimated) issues.push({ code: 'no_word_times', severity: 'warn', message: 'אין תזמון למילים של הקריינות: החיתוכים הם הערכה לפי אורך הטקסט' });

  const endF = sol.frames.at(-1)!;
  const voice: Edl['voice'] = { src: v.src, startSec: lay.startSec, durationSec: v.durationSec, gainDb: v.gainDb ?? 0, words: v.words, pieces: lay.pieces };
  // השעון היחיד של המילים הוא voiceTimeline: אותו חישוב בבנייה ובתזמון מחדש. מילים משוערות לא נכנסות לעוגנים
  const timeline = estimated ? [] : voiceTimeline(voice);
  return {
    fps,
    clips: toClips(input, p, fps, units, trans, sol.frames, timeline, lay.blocks),
    voice,
    timeline,
    spoken: lay.blocks.filter((b) => units[b.shot]!.line).map((b) => ({ start: b.start, end: b.end, text: units[b.shot]!.line, shotId: units[b.shot]!.s.id })),
    cardStart: wantCard ? frameSec(endF - Math.round(p.endCardOverlapSec * fps), fps) : null,
    cardShot,
    cardSec: cardSeconds(input, p, cardShot, frameSec(endF, fps), cs ? cs[1] - cs[0] : 0),
  };
}

/** סרט בלי קריינות: המשכים המתוכננים, דיאלוג ומושן באורך שלהם, והיתר נמתח או מתקצר אל היעד */
function planSilent(input: EdlBuildInput, p: EditPriors, fps: number, units: Unit[], trans: Cut[], cardShot: EdlShotInput | null, wantCard: boolean): FilmPlan {
  const n = units.length;
  const overlap = wantCard ? p.endCardOverlapSec : 0;
  const want = units.map((u, k) => {
    const s = u.s;
    const out = trans[k + 1]?.sec ?? 0;
    const max = s.kind === 'still' ? 6 : (s.sourceSec ?? Math.max(s.durationSec || 0, 4));
    if (s.dialogue) {
      const speech = s.speech && s.speech[1] > s.speech[0] ? s.speech[1] - s.speech[0] + 0.5 : max;
      return { sec: clamp(speech, Math.min(MIN_SHOT_SEC, max), max), fixed: true, max };
    }
    if (s.kind === 'motion') return { sec: Math.max(Math.min(MIN_SHOT_SEC, max), max - out), fixed: true, max };
    const cap = Math.max(Math.min(MIN_SHOT_SEC, max), max - Math.max(p.headSec, trans[k]!.sec / 2) - out);
    const air = s.hero || k === n - 1;
    const hi = k === 0 && n > 1 ? p.hookMaxSec : air ? Math.max(p.hardMaxSec, 4.2) : p.hardMaxSec;
    return { sec: clamp((s.durationSec || 2.6) + (k === n - 1 ? overlap : 0), Math.min(air ? p.heroMinSec : MIN_SHOT_SEC, cap), Math.min(hi, cap)), fixed: false, max: Math.min(cap, k === 0 && n > 1 ? p.hookMaxSec : 5) };
  });
  const card = wantCard ? cardSeconds(input, p, cardShot, want.reduce((t, w) => t + w.sec, 0), 0) : 0;
  if (input.targetSec) {
    const goal = input.targetSec - card + overlap;
    for (let round = 0; round < 3; round++) {
      const total = want.reduce((t, w) => t + w.sec, 0);
      const free = want.filter((w) => !w.fixed).reduce((t, w) => t + w.sec, 0);
      if (!free || Math.abs(total - goal) < 0.1) break;
      const k = clamp((goal - (total - free)) / free, 0.8, 1.25);
      for (const w of want) if (!w.fixed) w.sec = clamp(w.sec * k, Math.min(MIN_SHOT_SEC, w.max), w.max);
    }
  }
  const frames = [0];
  for (const w of want) frames.push(frames.at(-1)! + Math.max(1, Math.min(Math.floor(w.max * fps + 1e-6), Math.max(toFrame(MIN_SHOT_SEC, fps), Math.round(w.sec * fps)))));
  const blocks: VoiceLayout['blocks'] = units.flatMap((u, k) => {
    if (!u.s.dialogue) return [];
    const a = frameSec(frames[k]!, fps) + 0.2;
    return [{ shot: k, start: r3(a), end: r3(u.s.speech && u.s.speech[1] > u.s.speech[0] ? a + u.s.speech[1] - u.s.speech[0] : Math.max(a + 0.3, frameSec(frames[k + 1]!, fps) - 0.2)) }];
  });
  return {
    fps,
    clips: toClips(input, p, fps, units, trans, frames, [], blocks),
    voice: null,
    timeline: [],
    spoken: blocks.filter((b) => units[b.shot]!.line).map((b) => ({ start: b.start, end: b.end, text: units[b.shot]!.line, shotId: units[b.shot]!.s.id })),
    cardStart: wantCard ? frameSec(frames.at(-1)! - Math.round(overlap * fps), fps) : null,
    cardShot,
    cardSec: card,
  };
}

/** פריימים ← קליפים: כניסה לקליפ, מעברים שיש להם חומר, עוגנים וסאונד */
function toClips(input: EdlBuildInput, p: EditPriors, fps: number, units: Unit[], plan: Cut[], frames: number[], words: TimelineWord[], blocks: VoiceLayout['blocks']): EdlClip[] {
  const n = units.length;
  const len = (k: number) => (frames[k + 1]! - frames[k]!) / fps;
  const cuts: Cut[] = plan.map((t) => ({ ...t }));
  const speechAt = (k: number) => {
    const b = blocks.find((x) => x.shot === k);
    return b ? Math.max(0, (units[k]!.s.speech?.[0] ?? 0.2) - (b.start - frames[k]! / fps)) : undefined;
  };
  // מעבר בלי מספיק חומר מתקצר, ומתחת ל-0.4 הופך לחיתוך
  for (let k = 1; k < n; k++) {
    const t = cuts[k]!;
    if (t.type === 'cut') continue;
    const a = units[k - 1]!.s;
    const b = units[k]!.s;
    const usedA = a.dialogue ? (speechAt(k - 1) ?? 0) : a.kind === 'clip' ? cuts[k - 1]!.sec / 2 : 0;
    const tail = a.kind === 'still' ? Infinity : a.sourceSec === null ? 0 : a.sourceSec - len(k - 1) - usedA;
    const head = b.kind !== 'clip' || b.sourceSec === null ? Infinity : (b.dialogue ? (speechAt(k) ?? 0) : b.sourceSec - len(k)) * 2;
    const sec = floor05(Math.min(t.sec, tail, head, len(k - 1) / 2, len(k) / 2));
    cuts[k] = sec >= MIN_TRANSITION ? { ...t, sec } : { ...HARD };
  }
  const clips = units.map(({ s }, k) => {
    const start = frameSec(frames[k]!, fps);
    const end = frameSec(frames[k + 1]!, fps);
    const zoomed = s.kind === 'still' && (!!input.editZoom || !!s.editMove);
    return edlClipSchema.parse({
      shotId: s.id,
      shotNumber: s.number,
      src: s.src,
      inSec: pickIn(s, len(k), { head: cuts[k]!.sec / 2, tail: cuts[k + 1]?.sec ?? 0, hook: k === 0, p, speechAt: s.dialogue ? speechAt(k) : undefined }),
      start,
      end,
      startAt: anchorFor(start, words),
      sourceSec: s.sourceSec,
      kind: s.kind,
      narration: s.narration,
      audio: s.dialogue ? { role: 'dialogue', gainDb: 0, env: [] } : { role: s.ambience ? 'ambience' : 'mute', gainDb: p.ambienceDb, env: [] },
      focus: s.focus ?? [0.5, 0.45],
      zoom: zoomed ? { from: 1, to: 1.08 } : null,
      grade: p.gradeMatch > 0 && k > 0 && s.kind === 'clip' ? { matchTo: `shot:${units[0]!.s.number}`, strength: p.gradeMatch } : null,
      holdOk: !!s.dialogue || s.kind === 'motion' || zoomed || (!!s.hero && len(k) <= p.hardMaxSec + 1) || (k === n - 1 && n > 1),
      transition: cuts[k],
    });
  });
  clips.forEach((c, k) => {
    c.endAt = clips[k + 1] ? clips[k + 1]!.startAt : anchorFor(c.end, words);
  });
  return clips;
}

/* ---------- עריכה קודמת שמישהו שינה ---------- */

interface Row {
  clip: EdlClip;
  from: 'base' | 'new';
  /** נכנס טייק אחר של אותו שוט */
  swapped: boolean;
  target: number | null;
  fixed: boolean;
}

/** אותו סדר, אותם קטעים ואותם חיתוכים — רק מה שהשתנה בפרויקט מאז (קריינות, טייק, שוט חדש) זז */
function rebase(input: EdlBuildInput, fresh: FilmPlan, issues: EdlIssue[]): FilmPlan {
  const base = input.base!;
  const p = input.priors ?? DEFAULT_EDIT_PRIORS;
  const old = base.edl;
  const fps = old.fps;
  const inputs = new Map(input.shots.map((s) => [s.id, s]));
  const usable = (src: string) => !input.allowedSrc || input.allowedSrc.has(src);

  // אותו טייק נשאר כמו שנערך (גם אם חתכו בו); טייק חדש נכנס עם העוצמה שנקבעה
  const voiceKept = !fresh.voice ? !old.voice : !!old.voice && usable(old.voice.src) && (old.voice.src === fresh.voice.src ? sameVoice(old.voice, fresh.voice) : base.srcs.voice === fresh.voice.src);
  const voice = voiceKept ? old.voice : fresh.voice ? { ...fresh.voice, gainDb: old.voice?.gainDb ?? fresh.voice.gainDb } : null;
  const timeline = voiceTimeline(voice);
  const map = voiceKept ? null : timeMap(old.voice, voice);

  const rows: Row[] = [];
  old.clips.forEach((c, i) => {
    const s = c.shotId ? inputs.get(c.shotId) : undefined;
    if (c.shotId && !s && !c.lock.includes('src')) return; // השוט ירד מהסטורי בורד
    const name = c.shotNumber ? `שוט ${c.shotNumber}` : 'קליפ שהוכנס ידנית';
    const now = s ? fresh.clips.find((x) => x.shotId === c.shotId) : undefined;
    let clip: EdlClip = { ...c, lock: [...c.lock] };
    let swapped = false;
    if (now && now.src !== c.src) {
      // מה שנבחר ידנית נשאר, עד שנפסל או שעלה מאז טייק חדש
      const keep = usable(c.src) && (c.lock.includes('src') || base.srcs[c.shotId] === now.src);
      if (!keep) {
        swapped = true;
        if (c.lock.includes('src')) issues.push({ code: 'locked_source_gone', severity: 'warn', message: `${name}: הקליפ שננעל נפסל או נמחק, נכנס הקליפ הנוכחי`, ...(c.shotNumber ? { shotNumber: c.shotNumber } : {}), atSec: c.start });
        clip = { ...clip, src: now.src, sourceSec: now.sourceSec, kind: now.kind, focus: now.focus, holdOk: now.holdOk || c.holdOk, lock: c.lock.filter((f) => f !== 'src' && f !== 'inSec'), ...(c.lock.includes('audio') ? {} : { audio: now.audio }) };
      }
    } else if (!now && !usable(c.src)) {
      issues.push({ code: 'locked_source_gone', severity: 'warn', message: `${name} נפסל או נמחק, והוצא מהעריכה`, ...(c.shotNumber ? { shotNumber: c.shotNumber } : {}), atSec: c.start });
      return;
    }
    if (now && now.src === clip.src) clip.sourceSec = now.sourceSec ?? clip.sourceSec;
    else clip.sourceSec = clip.sourceSec ?? input.durations?.[clip.src] ?? null;
    if (s) {
      clip.shotNumber = s.number;
      clip.narration = s.narration;
    }
    const at = map ? map.anchor(c.startAt) : '';
    const byAnchor = at ? compileAnchor(at, { words: timeline, clips: [], endSec: old.durationSec }) : null;
    rows.push({ clip, from: 'base', swapped, target: map ? (byAnchor ?? map.time(c.start)) : c.start, fixed: c.lock.includes('start') || (i > 0 && old.clips[i - 1]!.lock.includes('end')) });
  });
  // שוט שנוסף לסטורי בורד מאז נכנס במקום שלו בסיפור
  const order = new Map(input.shots.map((s, i) => [s.id, i]));
  for (const c of fresh.clips) {
    if (base.known.includes(c.shotId) || rows.some((r) => r.clip.shotId === c.shotId)) continue;
    const mine = order.get(c.shotId)!;
    let at = rows.length;
    for (let i = rows.length - 1; i >= 0; i--) {
      const o = order.get(rows[i]!.clip.shotId);
      if (o === undefined) continue;
      if (o < mine) {
        at = i + 1;
        break;
      }
      at = i;
    }
    rows.splice(at, 0, { clip: { ...c }, from: 'new', swapped: false, target: null, fixed: false });
  }
  if (!rows.length) return fresh;

  const n = rows.length;
  const endOf = (list: TimelineWord[]) => (list.length ? Math.max(...list.map((w) => w.end)) : null);
  const oldEnd = endOf(voiceTimeline(old.voice));
  const newEnd = endOf(timeline);
  const oldLast = old.clips.at(-1)!.end;
  const overlap = old.endCard?.overlapSec ?? p.endCardOverlapSec;
  const hasCard = base.touched.includes('endCard') ? !!old.endCard : fresh.cardStart !== null;
  let cardStart: number | null = null;
  if (hasCard) {
    // הכרטיס זז עם המילה האחרונה
    if (!old.endCard) cardStart = snapFrame(newEnd !== null ? newEnd + 0.2 : Math.max(0, oldLast - overlap), fps);
    else if (map && oldEnd !== null && newEnd !== null) cardStart = snapFrame(Math.max(0, newEnd + old.endCard.startSec - oldEnd), fps);
    else cardStart = old.endCard.startSec;
  }
  const sameShape = n === old.clips.length && rows.every((r) => r.from === 'base');
  const fits = rows.every((r) => r.clip.kind === 'still' || r.clip.sourceSec === null || !r.swapped || r.clip.sourceSec + 0.01 >= r.clip.end - r.clip.start);

  if (!(sameShape && !map && fits)) {
    if (!voice) {
      // בלי קריינות אין למה להיצמד: כל שוט שומר על האורך שלו
      let f = 0;
      for (const { clip: c } of rows) {
        const L = c.kind !== 'still' && c.sourceSec !== null ? Math.min(c.end - c.start, c.sourceSec) : c.end - c.start;
        const len = Math.max(1, Math.floor(L * fps + 1e-3));
        c.start = frameSec(f, fps);
        c.end = frameSec(f + len, fps);
        f += len;
      }
      if (hasCard) cardStart = frameSec(Math.max(0, f - Math.round(overlap * fps)), fps);
    } else {
      const shots: CutShot[] = rows.map(({ clip: c }) => {
        const src = c.kind === 'still' ? Infinity : (c.sourceSec ?? Infinity);
        const held = c.lock.includes('inSec');
        const max = held ? Math.max(0.5, src - c.inSec) : src;
        return { span: null, shares: 1, must: false, maxSec: max, softMaxSec: held ? max : Math.max(Math.min(MIN_SHOT_SEC, max), max - c.inSec), lo: MIN_SHOT_SEC, hi: Infinity, hardMax: Infinity, want: null, wantWeight: 0 };
      });
      const targets: CutTarget[] = rows.slice(1).map((r) => {
        if (r.from === 'new') return { at: fresh.clips.find((x) => x.shotId === r.clip.shotId)?.start ?? null, early: 1.2, late: 1 };
        return { at: r.target, early: 6, late: 6, fixed: r.fixed && r.target !== null ? toFrame(r.target, fps) : null };
      });
      const inWord = (t: number) => timeline.some((w) => t > w.start + 0.04 && t < w.end - 0.04);
      const extra = rows.slice(1).flatMap((r) => (r.target !== null && (!map || !inWord(r.target)) ? [toFrame(r.target, fps)] : []));
      const end = cardStart !== null ? cardStart + overlap : map ? Math.max(map.time(oldLast), (newEnd ?? 0) + 0.4) : oldLast;
      const ends = [0, 1, 2, 3, 6, 9, 12, 18, 24, 30].map((x) => ({ frame: toFrame(end, fps) + x, cost: x * 0.15 }));
      const problem = { fps, minSec: MIN_SHOT_SEC, words: timeline, shots, targets, ends, extra, leadSec: p.cutLeadSec };
      let sol: CutSolution = solveCuts(problem);
      if (!Number.isFinite(sol.cost)) {
        issues.push({ code: 'lock_moved', severity: 'warn', message: 'חיתוכים נעולים לא מסתדרים עם הקריינות החדשה: הם הוזזו למקום הקרוב ביותר' });
        sol = solveCuts({ ...problem, targets: targets.map((t) => (t.fixed ? { at: t.at, early: 30, late: 30 } : t)) });
      }
      rows.forEach((r, k) => {
        r.clip.start = frameSec(sol.frames[k]!, fps);
        r.clip.end = frameSec(sol.frames[k + 1]!, fps);
      });
      if (hasCard) cardStart = frameSec(sol.frames.at(-1)! - Math.round(overlap * fps), fps);
    }
  }

  rows.forEach((r, k) => {
    const c = r.clip;
    const next = rows[k + 1]?.clip;
    const L = c.end - c.start;
    if (c.kind === 'motion' && r.swapped) c.inSec = 0;
    if (c.kind !== 'clip' || c.sourceSec === null || c.lock.includes('inSec')) return;
    const s = inputs.get(c.shotId);
    if (r.swapped && s) c.inSec = pickIn({ ...s, kind: 'clip', src: c.src, sourceSec: c.sourceSec }, L, { head: c.transition.sec / 2, tail: next?.transition.sec ?? 0, hook: k === 0, p, speechAt: s.dialogue && s.speech ? Math.max(0, s.speech[0] - 0.2) : undefined });
    else if (c.inSec + L > c.sourceSec + 0.001) c.inSec = r3(Math.max(0, c.sourceSec - L));
  });
  // מעבר שכבר אין לו חומר מתקצר או הופך לחיתוך, אלא אם ננעל
  rows.forEach(({ clip: c }, k) => {
    if (c.transition.type === 'cut' || c.lock.includes('transition')) return;
    if (!k) {
      c.transition = { ...HARD };
      return;
    }
    const a = rows[k - 1]!.clip;
    const tail = a.kind === 'still' || a.sourceSec === null ? Infinity : a.sourceSec - a.inSec - (a.end - a.start);
    const sec = floor05(Math.min(c.transition.sec, tail + 1 / fps, (a.end - a.start) / 2, (c.end - c.start) / 2));
    if (sec < c.transition.sec - 0.051) c.transition = sec >= MIN_TRANSITION ? { ...c.transition, sec } : { ...HARD };
  });
  const clips = rows.map((r) => r.clip);
  clips.forEach((c) => {
    const v = c.startAt && !map ? compileAnchor(c.startAt, { words: timeline, clips, endSec: clips.at(-1)!.end }) : null;
    if (v === null || Math.abs(v - c.start) > 1.05 / fps) c.startAt = anchorFor(c.start, timeline);
  });
  clips.forEach((c, k) => {
    c.endAt = clips[k + 1] ? clips[k + 1]!.startAt : anchorFor(c.end, timeline);
  });
  // הדיבור בשוט זז עם השוט: אותו מרחק מתחילתו כמו בתוכנית החדשה (כך בסיס שלא השתנה נותן בדיוק אותן כתוביות)
  const spoken = clips
    .filter((c) => c.audio.role === 'dialogue' && spokenLine(c.narration))
    .map((c) => {
      const b = fresh.spoken.find((x) => x.shotId === c.shotId);
      const f = fresh.clips.find((x) => x.shotId === c.shotId);
      if (!b || !f) return { start: r3(c.start + 0.15), end: r3(c.end - 0.15), text: spokenLine(c.narration), shotId: c.shotId };
      const start = r3(Math.min(c.start + (b.start - f.start), c.end - 0.3));
      return { start, end: r3(Math.min(c.end - 0.05, start + b.end - b.start)), text: spokenLine(c.narration), shotId: c.shotId };
    });
  return { fps, clips, voice, timeline, spoken, cardStart, cardShot: fresh.cardShot, cardSec: fresh.cardSec };
}

/* ---------- הרכבת ה-EDL ---------- */

function musicOf(input: EdlBuildInput, p: EditPriors, plan: FilmPlan, total: number): Edl['music'] {
  const m = input.music;
  if (!m) return null;
  let startSec = m.startSec ?? 0;
  const solution = plan.clips.find((c) => input.shots.find((s) => s.id === c.shotId)?.role === 'solution');
  if (m.hitSec && solution && m.hitSec >= solution.start) startSec = m.hitSec - solution.start;
  if (m.durationSec) startSec = clamp(startSec, 0, Math.max(0, m.durationSec - total));
  return {
    src: m.src,
    underVoiceDb: p.musicUnderVoiceDb,
    gainDb: plan.voice ? -16 : p.musicSoloDb,
    duckDb: p.musicDuckDb,
    startSec: r3(startSec),
    fadeInSec: p.musicFadeInSec,
    fadeOutSec: p.musicFadeOutSec,
    licence: (m.licence ?? '').slice(0, 200),
    candidates: (m.candidates ?? []).filter((c) => c.src !== m.src).slice(0, 6),
  };
}

function placeSfx(input: EdlBuildInput, clips: EdlClip[], total: number): Edl['sfx'] {
  const out: Edl['sfx'] = [];
  for (const s of input.sfx ?? []) {
    const c = s.shotId ? clips.find((x) => x.shotId === s.shotId) : null;
    if (s.shotId && !c) continue;
    const off = c ? r3(clamp(s.offsetSec, 0, Math.max(0, c.end - c.start - 0.1))) : r3(Math.max(0, s.offsetSec));
    const atSec = r3((c?.start ?? 0) + off);
    if (atSec > total - 0.1) continue;
    out.push({ src: s.src, atSec, at: c?.shotNumber ? `c${c.shotNumber}.start${off ? `+${off}` : ''}` : '', gainDb: null, role: s.role ?? sfxRoleOf(s.label), label: s.label });
  }
  return out.sort((a, b) => a.atSec - b.atSec);
}

/** מילים של דיאלוג (אין להן תזמון): פרוסות לאורך הקטע */
function spread(b: { start: number; end: number; text: string }): TimedWord[] {
  const list = b.text.split(/\s+/).filter((w) => edlTokens(w).length);
  const total = list.reduce((t, w) => t + w.length + 1, 0);
  let at = b.start;
  return list.map((text) => {
    const len = ((b.end - b.start) * (text.length + 1)) / total;
    const w = { text, start: r3(at), end: r3(at + len * 0.92) };
    at += len;
    return w;
  });
}

function captionsOf(mode: 'off' | 'burn', plan: FilmPlan, maxWords: number, cardStart: number | null): CaptionChunk[] {
  let words: TimedWord[] = [...plan.timeline, ...plan.spoken.flatMap(spread)].sort((a, b) => a.start - b.start);
  if (mode === 'off') return captionsFromWords(words, { maxWords });
  // שכבת טקסט אחת בכל רגע: לא על מושן ולא על כרטיס הסיום
  const motion = plan.clips.filter((c) => c.kind === 'motion');
  words = words.filter((w) => {
    const mid = (w.start + w.end) / 2;
    return !(cardStart !== null && w.end > cardStart + 0.05) && !motion.some((c) => mid > c.start && mid < c.end);
  });
  const out = captionsFromWords(words, { maxWords });
  for (const c of out) {
    const stop = Math.min(cardStart ?? Infinity, ...motion.filter((m) => m.start >= c.start + 0.2).map((m) => m.start));
    if (c.end > stop) c.end = r3(Math.max(c.start + 0.3, stop));
  }
  return out.filter((c) => c.end - c.start >= 0.2);
}

/** בסרט בלי קריינות: הטקסט שהתסריט ביקש על המסך, רעיון אחד בכל רגע ועד 2 שורות */
function cardsOf(input: EdlBuildInput, mode: 'off' | 'burn', plan: FilmPlan): Edl['cards'] {
  if (plan.voice || (mode === 'burn' && plan.spoken.length)) return [];
  const out: Edl['cards'] = [];
  let last = '';
  for (const c of plan.clips) {
    const s = input.shots.find((x) => x.id === c.shotId);
    const text = (s?.onScreenText ?? '')
      .split(/\n|\s\/\s|\s\|\s/)
      .map((l) => l.trim().replace(/[.,;]+$/, ''))
      .filter(Boolean)
      .slice(0, 2)
      .join('\n');
    const skip = !text || c.kind === 'motion' || !!s?.dialogue;
    const prev = out.at(-1);
    if (!skip && prev && last === text) prev.end = r3(c.end - 0.25);
    else if (!skip) out.push({ start: r3(c.start + 0.3), end: r3(c.end - 0.25), text, yPct: 66, sizePct: 6 });
    last = skip ? '' : text;
  }
  const stop = (plan.cardStart ?? Infinity) - 0.1;
  return out.map((c) => ({ ...c, end: Math.min(c.end, stop) })).filter((c) => c.end - c.start >= 0.8);
}

function endCardOf(input: EdlBuildInput, p: EditPriors, plan: FilmPlan): Edl['endCard'] {
  if (plan.cardStart === null) return null;
  const e = input.endCard;
  const src = plan.cardShot?.src ?? '';
  const clean = (l: string) => l.trim().replace(/\s+/g, ' ').replace(/[.,;]+$/, '').slice(0, 60);
  return {
    startSec: plan.cardStart,
    durationSec: r3(plan.cardSec),
    overlapSec: p.endCardOverlapSec,
    fadeSec: p.endCardFadeSec,
    background: e?.background || p.endCardBackground,
    color: e?.color || p.endCardColor,
    logo: e?.logo ?? '',
    // כרטיס שכבר רונדר במושן כולל את הטקסט שלו
    lines: src ? [] : (e?.lines ?? []).map(clean).filter(Boolean).slice(0, 3),
    src,
  };
}

/** שכבה / כרטיס / אפקט של עריכה קודמת זז עם השוט שהוא יושב עליו */
function follow(old: Edl, plan: FilmPlan, sec: number): number {
  const i = old.clips.findIndex((c) => sec >= c.start - 1e-6 && sec < c.end);
  if (i < 0) return sec - old.clips.at(-1)!.end + plan.clips.at(-1)!.end;
  const twin = twinClip(old.clips[i]!, i, old.clips, plan.clips);
  return twin ? twin.start + Math.min(sec - old.clips[i]!.start, twin.end - twin.start) : sec;
}

function assemble(input: EdlBuildInput, plan: FilmPlan): Edl {
  const p = input.priors ?? DEFAULT_EDIT_PRIORS;
  const base = input.base ?? null;
  const old = base?.edl ?? null;
  const usable = (src: string) => !input.allowedSrc || input.allowedSrc.has(src);
  /** מה ששונה ידנית ברמת הסרט נשאר */
  const mine = (f: EdlFilmField) => (old && base!.touched.includes(f) ? old : null);

  let endCard = endCardOf(input, p, plan);
  const ownCard = mine('endCard');
  if (ownCard) endCard = ownCard.endCard ? { ...ownCard.endCard, startSec: plan.cardStart ?? ownCard.endCard.startSec } : null;
  const total = endCard ? snapFrame(endCard.startSec + endCard.durationSec, plan.fps) : plan.clips.at(-1)!.end;
  if (endCard) endCard = { ...endCard, durationSec: r3(total - endCard.startSec) };

  let music = musicOf(input, p, plan, total);
  const ownMusic = mine('music');
  if (ownMusic) {
    if (!ownMusic.music) music = null;
    // קטע שאושר מאז מחליף את הקודם, עם הרמות שנקבעו ידנית
    else if (music && base!.srcs.music !== music.src && ownMusic.music.src !== music.src) music = { ...ownMusic.music, src: music.src, startSec: music.startSec, licence: music.licence, candidates: music.candidates };
    else if (usable(ownMusic.music.src)) music = ownMusic.music;
  }

  const captionStyle = mine('captionStyle')?.captionStyle ?? { font: p.captionFont, sizePct: p.captionSizePct, weight: 'bold' as const, yPct: p.captionYPct, maxWords: p.captionMaxWords, stroke: 0, shadow: 0.55 };
  const captionMode = mine('captionMode')?.captionMode ?? input.captions ?? 'off';
  const moved = !!old && JSON.stringify(old.clips.map((c) => [c.shotId, c.start, c.end])) !== JSON.stringify(plan.clips.map((c) => [c.shotId, c.start, c.end]));
  const shift = <T extends { start: number; end: number }>(list: T[]): T[] => {
    if (!old || !moved) return list;
    return list
      .map((x) => {
        const start = r3(Math.max(0, follow(old, plan, x.start)));
        return { ...x, start, end: r3(Math.min(total, start + x.end - x.start)) };
      })
      .filter((x) => x.end - x.start > 0.1);
  };

  let captions: Edl['captions'] = captionsOf(captionMode, plan, captionStyle.maxWords, endCard?.startSec ?? null);
  const ownCaptions = mine('captions');
  if (ownCaptions) {
    const voiceStays = sameVoice(ownCaptions.voice, plan.voice) && JSON.stringify([ownCaptions.voice?.startSec, ownCaptions.voice?.pieces]) === JSON.stringify([plan.voice?.startSec, plan.voice?.pieces]);
    if (voiceStays) captions = ownCaptions.captions;
    else {
      const map = timeMap(ownCaptions.voice, plan.voice);
      captions = ownCaptions.captions.map((c) => ({ ...c, start: r3(map.time(c.start)), end: r3(map.time(c.end)) })).filter((c) => c.end - c.start > 0.1);
    }
  }

  let sfx = placeSfx(input, plan.clips, total);
  const ownSfx = mine('sfx');
  if (ownSfx) {
    const clock = { words: plan.timeline, clips: plan.clips, endSec: total };
    sfx = ownSfx.sfx
      .filter((s) => usable(s.src))
      .map((s) => {
        const v = s.at ? compileAnchor(s.at, clock) : null;
        return { ...s, atSec: r3(Math.max(0, v ?? (moved ? follow(ownSfx, plan, s.atSec) : s.atSec))) };
      })
      .filter((s) => s.atSec < total - 0.05);
  }

  return edlSchema.parse({
    version: 1,
    projectId: input.projectId ?? '',
    title: input.title ?? '',
    language: input.language || 'he',
    width: mine('width')?.width ?? input.width,
    height: mine('height')?.height ?? input.height,
    fps: plan.fps,
    durationSec: Math.max(total, 1 / plan.fps),
    clips: plan.clips,
    voice: plan.voice,
    music,
    sfx,
    captionMode,
    captions,
    captionStyle,
    cards: mine('cards') ? shift(old!.cards) : cardsOf(input, captionMode, plan),
    overlays: shift(old?.overlays ?? []).filter((o) => usable(o.src)),
    endCard,
    grade: mine('grade')?.grade ?? (input.grade === 'none' ? { preset: 'none', contrast: 1, saturation: 1, gamma: 1, grain: 0, vignette: 0 } : undefined),
    loudness: mine('loudness')?.loudness,
    brandColor: mine('brandColor')?.brandColor ?? (input.brandColor ?? '').slice(0, 20),
    variants: mine('variants')?.variants ?? input.variants ?? [],
    exports: mine('exports')?.exports ?? input.exports ?? p.exports,
  });
}

/**
 * העריכה של הפרויקט: תוכנית חדשה מהסטורי בורד ומהקריינות, או תזמון מחדש של עריכה שמישהו שינה (base).
 * issues כולל את כל הבדיקות; fail = לא מרנדרים.
 */
export function buildEdl(input: EdlBuildInput): { edl: Edl | null; issues: EdlIssue[] } {
  const issues: EdlIssue[] = [];
  const last = input.shots.at(-1);
  // שוט בלי קובץ לא נכנס (חוץ מכרטיס סיום, שהמנוע בונה)
  const shots = input.shots.filter((s) => s.src || (s === last && s.endCard && s.kind !== 'clip'));
  if (!shots.some((s) => s.src && (s.kind === 'clip' || !s.endCard || shots.length === 1))) return { edl: null, issues: [{ code: 'no_shots', severity: 'fail', message: 'אין שוטים לעריכה' }] };
  try {
    let use: EdlBuildInput = { ...input, shots };
    if (use.base) {
      const inBase = new Set(use.base.edl.clips.map((c) => c.shotId).filter(Boolean));
      const alive = [...inBase].filter((id) => shots.some((s) => s.id === id)).length;
      if (inBase.size > 0 && alive < inBase.size * 0.6) {
        issues.push({ code: 'base_outdated', severity: 'warn', message: 'הסטורי בורד השתנה כל כך שהעריכה הקודמת כבר לא מתאימה. נבנתה מחדש' });
        use = { ...use, base: null };
      }
    }
    const fresh = planFilm(use, use.base ? [] : issues);
    const plan = use.base ? rebase(use, fresh, issues) : fresh;
    const edl = assemble(use, plan);
    // שוט שהוצא ידנית מהעריכה לא נחשב חסר
    const removed = new Set((use.base?.known ?? []).filter((id) => !edl.clips.some((c) => c.shotId === id)));
    issues.push(
      ...lintEdl(edl, {
        targetSec: use.targetSec ?? null,
        needEndCard: use.needEndCard ?? false,
        needVoice: !!use.voice,
        needMusic: use.needMusic ?? false,
        ...(use.editZoom === undefined ? {} : { editZoom: use.editZoom }),
        durations: use.durations,
        shots: shots.filter((s) => s !== plan.cardShot && !removed.has(s.id)).map((s) => ({ id: s.id, number: s.number, narration: s.narration })),
      }),
    );
    return { edl, issues };
  } catch (e) {
    return { edl: null, issues: [...issues, { code: 'build_error', severity: 'fail', message: `בניית העריכה נכשלה: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}` }] };
  }
}
