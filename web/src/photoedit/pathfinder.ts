/**
 * Pathfinder (מצב וקטור): פעולות בוליאניות על נתיבי בזייה — Unite, Minus Front, Intersect, Exclude, כמו ב-Illustrator.
 * החישוב ב-paper.js (נטען רק כשצריך), והעקומות נשארות עקומות. הכל במרחב המסמך.
 * המודול לא נוגע ב-DOM של העורך, כדי שאפשר יהיה לבדוק אותו ב-Node.
 */
import type { Anchor, SubPath } from './paths';

export type PfOp = 'unite' | 'minus' | 'intersect' | 'exclude';

export const PF_OPS: Array<{ id: PfOp; en: string; he: string }> = [
  { id: 'unite', en: 'Unite', he: 'איחוד' },
  { id: 'minus', en: 'Minus Front', he: 'חיסור העליונות' },
  { id: 'intersect', en: 'Intersect', he: 'חיתוך משותף' },
  { id: 'exclude', en: 'Exclude', he: 'הוצאת החפיפה' },
];

type PaperNS = typeof import('paper/dist/paper-core');
type Scope = InstanceType<PaperNS['PaperScope']>;
type Item = InstanceType<PaperNS['PathItem']>;

let scope: Scope | null = null;
async function paperScope(): Promise<Scope> {
  if (scope) return scope;
  const mod = (await import('paper/dist/paper-core')) as unknown as { default?: PaperNS } & PaperNS;
  const P = mod.default ?? mod;
  const s = new P.PaperScope();
  s.setup(new P.Size(1, 1));
  scope = s;
  return s;
}

const EPS = 1e-6;

/** תתי-נתיבים → CompoundPath של paper (nonzero, כמו הרינדור שלנו) */
function toItem(s: Scope, subs: SubPath[]): Item {
  const children = subs.filter((sp) => sp.pts.length >= 2).map((sp) => {
    const p = new s.Path({ insert: false, closed: true });
    for (const a of sp.pts) p.add(new s.Segment(new s.Point(a.x, a.y), new s.Point(a.ix - a.x, a.iy - a.y), new s.Point(a.ox - a.x, a.oy - a.y)));
    return p;
  });
  const c = new s.CompoundPath({ children, insert: false });
  c.fillRule = 'nonzero';
  return c as unknown as Item;
}

/** תוצאה של paper → תתי-נתיבים סגורים */
function fromItem(item: Item): SubPath[] {
  const paths = (item.className === 'CompoundPath' ? (item.children as unknown as Item[]) : [item]) as unknown as Array<InstanceType<PaperNS['Path']>>;
  const out: SubPath[] = [];
  for (const p of paths) {
    if (!p.segments || p.segments.length < 2 || Math.abs(p.area) < EPS) continue;
    const pts: Anchor[] = p.segments.map((sg) => {
      const x = sg.point.x, y = sg.point.y;
      const a: Anchor = { x, y, ix: x + sg.handleIn.x, iy: y + sg.handleIn.y, ox: x + sg.handleOut.x, oy: y + sg.handleOut.y, smooth: false };
      const li = Math.hypot(sg.handleIn.x, sg.handleIn.y), lo = Math.hypot(sg.handleOut.x, sg.handleOut.y);
      if (li > EPS && lo > EPS) a.smooth = (sg.handleIn.x * sg.handleOut.x + sg.handleIn.y * sg.handleOut.y) / (li * lo) < -0.995;
      return a;
    });
    out.push({ closed: true, pts });
  }
  return out;
}

/**
 * shapes: מהתחתונה לעליונה (כמו בפאנל השכבות). Minus Front = התחתונה פחות כל השאר; השאר — ברצף על כולן.
 * מחזיר נתיב ריק כשאין שטח (למשל Intersect של צורות שלא נוגעות).
 */
export async function pathfinder(op: PfOp, shapes: SubPath[][]): Promise<SubPath[]> {
  const s = await paperScope();
  const items = shapes.map((x) => toItem(s, x));
  if (items.length < 2) throw new Error('Pathfinder צריך לפחות שתי צורות');
  let acc: Item;
  if (op === 'minus') {
    let front = items[1];
    for (let i = 2; i < items.length; i++) front = front.unite(items[i], { insert: false }) as Item;
    acc = items[0].subtract(front, { insert: false }) as Item;
  } else {
    acc = items[0];
    for (let i = 1; i < items.length; i++) {
      const b = items[i];
      acc = (op === 'unite' ? acc.unite(b, { insert: false }) : op === 'intersect' ? acc.intersect(b, { insert: false }) : acc.exclude(b, { insert: false })) as Item;
    }
  }
  return fromItem(acc);
}

/** השטח שהנתיב ממלא (לבדיקות) */
export async function areaOf(subs: SubPath[]): Promise<number> {
  const s = await paperScope();
  // כיוון אחיד לפי nonzero (חלקים נפרדים של Exclude יוצאים בכיוונים הפוכים, והשטח בסימן היה מתאפס)
  const it = toItem(s, subs) as unknown as { reorient(nonZero: boolean, clockwise: boolean): { area: number } };
  return Math.abs(it.reorient(true, true).area);
}
