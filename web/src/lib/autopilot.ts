import { useCallback, useEffect, useRef, useState } from 'react';
import { CREDIT_USD, PROTECTED_STOPS, type AutopilotQuestion } from '@apos/shared';
import { api, ApiError, isCloud } from './api';

/* עזרים טהורים למסכי הטייס וה-DNA (בלי JSX), ו-hook לנתיבים שקיימים רק בשרת */

/** קרדיטים תמיד יחד עם דולרים: "120 קרדיטים ($4.80)" */
export function fmtCredits(credits: number | null | undefined): string {
  const n = Math.max(0, Math.round((Number(credits) || 0) * 10) / 10);
  return `${n.toLocaleString('he-IL')} קרדיטים ($${(n * CREDIT_USD).toFixed(2)})`;
}

/** זמן שנשאר עד המועד, בעברית קצרה. null = המועד עבר */
export function countdownText(deadline: string, now = Date.now()): string | null {
  const ms = new Date(deadline).getTime() - now;
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return null;
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return min === 1 ? 'דקה' : `${min} דקות`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  const hours = h === 1 ? 'שעה' : h === 2 ? 'שעתיים' : `${h} שעות`;
  return m ? `${hours} ו-${m} דקות` : hours;
}

/** החלטה נעולה: כסף או תחנה מוגנת — השרת דורש אישור מפורש של הבעלים */
export const isLockedQuestion = (q: Pick<AutopilotQuestion, 'type' | 'stop'>) => q.type === 'payment' || (q.stop !== null && PROTECTED_STOPS.includes(q.stop));

/** האפשרויות בסדר תצוגה: ההמלצה ראשונה */
export function orderedOptions<T extends { id: string }>(options: T[], recommended: string): T[] {
  const rec = options.filter((o) => o.id === recommended);
  return [...rec, ...options.filter((o) => o.id !== recommended)];
}

/** שגיאה שמשמעותה "הנתיב לא קיים כאן" (גרסת הענן לא כוללת את נתיבי הטייס וה-DNA) */
export const isServerOnly = (e: unknown) => e instanceof ApiError && e.status === 404;

/**
 * טעינה מנתיב שקיים רק בשרת: בענן, או כשהנתיב מחזיר 404, מחזירה serverOnly=true במקום שגיאה.
 * pollMs — רענון תקופתי כשהלשונית גלויה (לא מהר יותר ממה שנקבע).
 */
export function useServerApi<T>(url: string | null, pollMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [serverOnly, setServerOnly] = useState(isCloud());
  const [loading, setLoading] = useState(!isCloud());
  const urlRef = useRef(url);
  urlRef.current = url;

  const load = useCallback(async () => {
    const u = urlRef.current;
    if (!u || isCloud()) return;
    try {
      const d = await api.get<T>(u);
      if (urlRef.current !== u) return;
      setData(d);
      setError(null);
      setServerOnly(false);
    } catch (e) {
      if (urlRef.current !== u) return;
      if (isServerOnly(e)) setServerOnly(true);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setData(null);
    setError(null);
    setServerOnly(isCloud());
    setLoading(!isCloud());
    void load();
  }, [url, load]);

  useEffect(() => {
    if (!pollMs || isCloud()) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, pollMs);
    return () => clearInterval(t);
  }, [pollMs, load]);

  return { data, error, loading, serverOnly, reload: load, setData };
}
