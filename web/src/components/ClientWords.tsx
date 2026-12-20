/**
 * מה שהלקוח אמר או כתב, במילים שלו (אוהד 20.12): מעל התסריט של הגרסה שעליה דיבר, ובגרסה המתוקנת שאחריה.
 * בסצנה שההערה מדברת עליה יש תווית קטנה שפותחת את הציטוט. מבנה התסריט לא משתנה.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { fmtDateTime } from '../lib/format';
import type { ClientTrailData } from './ClientTrail';
import type { VersionChanges } from './ScriptChanges';

export interface ClientWordsItem {
  id: string;
  at: string;
  source: string;
  sourceName: string;
  text: string | null;
  notes: Array<{ words: string; scenes: number[] }>;
}
export type ShownWords = ClientWordsItem & { label: string };

const SOURCE: Record<string, string> = { gdoc: 'Google Doc', docx: 'Word', text: 'הודעה', call: 'הקלטה' };

/** ההערות על הגרסה עצמה; אם אין — ההערות על הגרסה שנשלחה לפניה, כלומר מה שהתיקון הזה ענה עליו */
export function wordsFor(versionId: string, vc: VersionChanges | undefined, trail: ClientTrailData | undefined): ShownWords[] {
  const of = (id: string | undefined, label: string) => ((id && trail?.versions[id]?.words) || []).map((w) => ({ ...w, label }));
  const own = of(versionId, '');
  const base = vc?.sent?.base ?? null;
  return own.length ? own : base ? of(base.versionId, base.label) : [];
}

function One({ w, who }: { w: ShownWords; who: string }) {
  const [open, setOpen] = useState(false);
  const full = w.text ?? w.notes.map((n) => n.words).join('\n');
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 2);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [full, open]);
  // שיחה של שני דוברים: הציטוטים מהשיחה כולה, לא בהכרח רק של הלקוח
  const title = w.source === 'call' && w.text === null ? `מתוך השיחה עם ${who}` : `${who} במילים שלו`;
  return (
    <div className="client-words">
      <div className="small muted">
        {title}{w.label ? `, על v${w.label}` : ''} · {SOURCE[w.source] ?? 'הודעה'} · {fmtDateTime(w.at)}
      </div>
      <div ref={box} className={`client-words-text ${open ? '' : 'is-clamped'}`} dir="auto">
        {full}
      </div>
      {long && (
        <button className="btn-link small" onClick={() => setOpen(!open)}>
          {open ? 'הצג פחות' : 'הצג הכול'}
        </button>
      )}
    </div>
  );
}

export function ClientWordsBlock({ words, who }: { words: ShownWords[]; who: string }) {
  return (
    <>
      {words.map((w) => (
        <One key={w.id} w={w} who={who} />
      ))}
    </>
  );
}

/** תווית ליד הסצנה שההערה מדברת עליה */
export function SceneWords({ words, scene }: { words: ShownWords[]; scene: number }) {
  const [open, setOpen] = useState(false);
  const mine = words.flatMap((w) => w.notes.filter((n) => n.scenes.includes(scene)).map((n) => n.words));
  if (!mine.length) return null;
  return (
    <>
      <button className="chg-note" onClick={() => setOpen(!open)} title={mine.join('\n')} aria-expanded={open}>
        הערת לקוח
      </button>
      {open && mine.map((t, i) => <span key={i} className="client-words-scene" dir="auto">{t}</span>)}
    </>
  );
}
