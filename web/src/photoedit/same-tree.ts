/**
 * השוואה מלאה של שני עצי שכבות: האם הם מצוירים בדיוק אותו דבר. קנבסים לפי זהות (הם copy-on-write, לא משתנים במקום),
 * כל השאר לפי ערך. שמות, נעילה ופתיחה של קבוצה לא משפיעים על הציור. רשת Puppet משתנה במקום תוך כדי עריכה — אף פעם לא זהה.
 */
const NOT_DRAWN = new Set(['name', 'open', 'locked', 'gen']);
const plain = (v: object) => { const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; };

export function sameTree(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameTree(a[i], b[i])) return false;
    return true;
  }
  if (!plain(a) || !plain(b)) return false;
  const p = a as Record<string, unknown>, q = b as Record<string, unknown>;
  if (p.mesh || q.mesh) return false;
  for (const k in p) if (!NOT_DRAWN.has(k) && !sameTree(p[k], q[k])) return false;
  for (const k in q) if (!(k in p) && q[k] !== undefined && !NOT_DRAWN.has(k)) return false;
  return true;
}
