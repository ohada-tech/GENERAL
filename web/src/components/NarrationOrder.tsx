import { Icon } from './Icon';
import { moveNarration, narrationUnits, wordsPerSecond, type ScriptContent } from '@apos/shared';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

/**
 * סידור הקריינות בגרירה (אוהד 24.12): משפט בשורה, בלי תמונות ובלי שדות. גוררים (עכבר או אצבע) או חצים.
 * הלוגיקה ב-shared/narration-order: המילים לא משתנות, ומשפט שהוא כל הסצנה לוקח איתו את הוויזואל שלה.
 */
export function NarrationOrder({ content, language, ltr, onChange }: { content: ScriptContent; language: string; ltr: boolean; onChange: (c: ScriptContent) => void }) {
  const units = narrationUnits(content);
  const wps = wordsPerSecond(language);
  const listRef = useRef<HTMLDivElement>(null);
  const [past, setPast] = useState<ScriptContent[]>([]);
  /** from = השורה שנגררת, gap = הרווח שאליו היא תיכנס (0 = לפני הראשונה) */
  const [drag, setDrag] = useState<{ from: number; gap: number } | null>(null);

  const apply = (from: number, to: number) => {
    const next = moveNarration(content, units[from].key, to, wps);
    if (next === content) return false;
    setPast((p) => [...p, content]);
    onChange(next);
    return true;
  };
  const gapAt = (y: number) => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('.no-row') ?? [])];
    return rows.filter((r) => {
      const b = r.getBoundingClientRect();
      return y > b.top + b.height / 2;
    }).length;
  };
  const onDown = (e: PointerEvent<HTMLButtonElement>, from: number) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ from, gap: from });
  };
  const onMove = (e: PointerEvent) => {
    if (!drag) return;
    // תסריט ארוך: ליד קצה המסך (למעלה מתחת לפס הקבוע) הדף נגלל עם הגרירה
    if (e.clientY > window.innerHeight - 60) window.scrollBy(0, 14);
    else if (e.clientY < 200) window.scrollBy(0, -14);
    const gap = gapAt(e.clientY);
    if (gap !== drag.gap) setDrag({ ...drag, gap });
  };
  const onUp = (e: PointerEvent) => {
    if (!drag) return;
    const gap = gapAt(e.clientY);
    setDrag(null);
    apply(drag.from, gap > drag.from ? gap - 1 : gap);
  };
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const d = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    if (i + d < 0 || i + d >= units.length || !apply(i, i + d)) return;
    // הפוקוס עובר עם המשפט, כדי שאפשר ללחוץ שוב ושוב
    requestAnimationFrame(() => listRef.current?.querySelectorAll<HTMLElement>('.no-grip')[i + d]?.focus());
  };
  const undo = () => {
    onChange(past[past.length - 1]);
    setPast(past.slice(0, -1));
  };

  return (
    <div className="narr-order" dir={ltr ? 'ltr' : 'rtl'}>
      <div className="row between gap-s">
        <span className="small muted">{ltr ? 'Drag a sentence to its place. Words do not change.' : 'גוררים משפט למקום שלו. המילים לא משתנות.'}</span>
        <button className="btn-link small" onClick={undo} disabled={!past.length}>
          {ltr ? 'Undo move' : 'בטל הזזה'}
        </button>
      </div>
      {!units.length && <div className="muted">{ltr ? 'No narration' : 'אין קריינות בתסריט'}</div>}
      <div ref={listRef}>
        {units.map((u, i) => {
          const start = i === 0 || units[i - 1].scene !== u.scene;
          const mark = drag && drag.gap === i ? ' drop-before' : drag && drag.gap === units.length && i === units.length - 1 ? ' drop-after' : '';
          return (
            <div key={u.key} className={`no-row${start ? ' start' : ''}${drag?.from === i ? ' dragging' : ''}${mark}`}>
              <button
                type="button"
                className="no-grip"
                disabled={u.locked}
                aria-label={ltr ? `Move sentence ${i + 1}, use arrow keys` : `הזזת משפט ${i + 1}, אפשר גם בחצים`}
                title={u.locked ? (ltr ? 'Hook options stay first' : 'הוקים לבחירה נשארים בראש') : undefined}
                onPointerDown={(e) => onDown(e, i)}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={() => setDrag(null)}
                onKeyDown={(e) => onKey(e, i)}
              >
                <Icon n="grip" />
              </button>
              <span className="no-scene small muted" title={content.scenes[u.scene].visualAction || undefined}>{start ? u.scene + 1 : ''}</span>
              <span className="no-text">{u.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
