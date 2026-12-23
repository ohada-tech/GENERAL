import { useCallback, useEffect, useRef, useState } from 'react';

type Rec = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  abort: () => void;
};

const ERR: Record<string, string> = {
  'not-allowed': 'אין הרשאה למיקרופון. צריך לאשר מיקרופון לאתר בסרגל הכתובת, ואז ללחוץ שוב על "הקלט".',
  'service-not-allowed': 'התמלול חסום בדפדפן הזה. ב-Chrome הוא עובד.',
  'audio-capture': 'לא נמצא מיקרופון מחובר.',
  network: 'שירות התמלול של הדפדפן לא זמין כרגע. אפשר לנסות שוב בעוד רגע.',
};

/**
 * הקלטה עם תמלול חי בעברית (מנוע התמלול של הדפדפן, בלי עלות). הטקסט מתווסף למה שכבר כתוב בתיבה.
 * הדפדפן סוגר את ההאזנה אחרי שתיקה, ולכן היא נפתחת מחדש לבד עד ללחיצה על "עצור".
 */
export function useDictation(text: string, setText: (t: string) => void) {
  const [on, setOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Rec | null>(null);
  const cur = useRef(text);
  cur.current = text;

  const stop = useCallback(() => {
    const r = rec.current;
    rec.current = null;
    if (r) {
      r.onresult = r.onend = r.onerror = null;
      r.abort();
    }
    setOn(false);
  }, []);

  const start = useCallback(() => {
    const w = window as unknown as { SpeechRecognition?: new () => Rec; webkitSpeechRecognition?: new () => Rec };
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) {
      setError('הדפדפן הזה לא תומך בתמלול חי. ב-Chrome הוא עובד.');
      return;
    }
    setError(null);
    const listen = () => {
      const r = new Ctor();
      const base = cur.current.trimEnd();
      r.lang = 'he-IL';
      r.continuous = true;
      r.interimResults = true;
      r.onresult = (e) => {
        const said = Array.from(e.results, (x) => x[0]?.transcript ?? '').join(' ').replace(/\s+/g, ' ').trim();
        const next = said ? (base ? `${base} ${said}` : said) : base;
        cur.current = next;
        setText(next);
      };
      r.onerror = (e) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return; // שתיקה: onend פותח מחדש
        setError(ERR[e.error] ?? `התמלול נעצר (${e.error}).`);
        stop();
      };
      r.onend = () => {
        if (rec.current === r) listen();
      };
      rec.current = r;
      try {
        r.start();
      } catch {
        setError('ההקלטה לא התחילה. אפשר ללחוץ שוב.');
        stop();
      }
    };
    listen();
    if (rec.current) setOn(true);
  }, [setText, stop]);

  useEffect(() => stop, [stop]);
  return { on, error, start, stop, clearError: () => setError(null) };
}
