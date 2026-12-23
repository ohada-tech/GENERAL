import { useCallback, useEffect, useRef, useState } from 'react';

/** גרסת הענן (Artifact ב-claude.ai): הכול רץ בדפדפן, קבצים נשמרים כנכסי Artifact. */
export const isCloud = () => typeof window !== 'undefined' && (window as unknown as { __APOS_CLOUD__?: boolean }).__APOS_CLOUD__ === true;

/** כתובת לקובץ שהועלה — מקומית מהשרת, בענן מאחסון הנכסים של ה-Artifact. */
export const assetUrl = (id: string) => (isCloud() ? `/_blob/${id}` : `/api/assets/${id}/file`);

/** אותה תמונה בגרסה מוקטנת לתצוגה במסך (הגדלה, פתיחה והורדה נשארות במקור). כתובת חיצונית או של הענן לא משתנה. */
// ?v= (גרסת הקובץ, כשהקובץ של אותו פריט מתחלף) נשמר, ו-w נוסף אחריו
export const thumbUrl = (url: string, w: 640 | 1280 = 640) =>
  /^\/api\/(media|assets)\/[^/?]+\/file(\?v=[^&]*)?$/.test(url) ? `${url}${url.includes('?') ? '&' : '?'}w=${w}` : url;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: string[],
    /** שדות נוספים שהשרת צירף לשגיאה (למשל blockers / ack של הטייס) */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: {} };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError('אין חיבור לשרת. ודא שהשרת רץ (npm run dev).', 0);
  }
  if (res.status === 401 && !url.startsWith('/api/auth/')) window.dispatchEvent(new Event('apos:unauthorized'));
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(data?.error ?? `שגיאה ${res.status}`, res.status, data?.details, data && typeof data === 'object' ? data : undefined);
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
  put: <T>(url: string, body?: unknown) => request<T>('PUT', url, body ?? {}),
  patch: <T>(url: string, body?: unknown) => request<T>('PATCH', url, body ?? {}),
  del: <T>(url: string) => request<T>('DELETE', url),
  upload: <T>(url: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<T>('POST', url, fd);
  },
};

/**
 * התשובה האחרונה לכל כתובת שמתרעננת לבד (pollMs). חזרה ללשונית מציגה אותה מיד ומרעננת ברקע,
 * במקום לרוקן את העמוד ל"טוען…" — זה מה שכיווץ את הדף והקפיץ את הגלילה (אוהד 20.12: "קפיצות, מרצד").
 */
const lastData = new Map<string, unknown>();
const remember = (url: string, d: unknown) => {
  lastData.delete(url);
  lastData.set(url, d);
  if (lastData.size > 60) lastData.delete(lastData.keys().next().value!);
};
if (typeof window !== 'undefined') window.addEventListener('apos:unauthorized', () => lastData.clear());

/** טעינת נתונים עם מצבי loading/error ורענון תקופתי אופציונלי. */
export function useApi<T>(url: string | null, opts: { pollMs?: number } = {}) {
  const cached = () => (url && opts.pollMs ? ((lastData.get(url) as T | undefined) ?? null) : null);
  const [data, setData] = useState<T | null>(cached);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const urlRef = useRef(url);
  urlRef.current = url;
  const keep = useRef(false);
  keep.current = !!opts.pollMs;

  const load = useCallback(async () => {
    const u = urlRef.current;
    if (!u) return;
    try {
      const d = await api.get<T>(u);
      if (keep.current) remember(u, d);
      if (u !== urlRef.current) return; // תשובה של כתובת קודמת לא דורסת את הנוכחית
      setData(d);
      setError(null);
    } catch (e) {
      if (u === urlRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (u === urlRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    setData(cached());
    void load();
  }, [url, load]);

  useEffect(() => {
    if (!opts.pollMs) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, opts.pollMs);
    return () => clearInterval(t);
  }, [opts.pollMs, load]);

  return { data, error, loading, reload: load, setData };
}

/** מריץ פעולה מול השרת ומנהל מצב busy/שגיאה — כדי שכל כפתור יציג תוצאה אמיתית. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <R,>(fn: () => Promise<R>): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, clearError: () => setError(null) };
}
