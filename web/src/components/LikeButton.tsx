import { useEffect, useState } from 'react';
import { api } from '../lib/api';

/**
 * לב על טייק (אוהד 14.12: "סימון לייק על טייקים שאהבתי"). סימון אישי בלבד: לא משנה סטטוס, בחירה או אישור.
 * הלב מתעדכן מיד בלחיצה, ונשמר בשרת ברקע. אם השמירה נכשלת, הוא חוזר למצב הקודם.
 * variant="corner": בפינת תמונה ממוזערת (מופיע במעבר עכבר, ותמיד כשיש לייק). "bar": בשורת הפעולות של הטייק.
 */
/** onChanged: אחרי שהשמירה הצליחה (למשל לרענן מונה וסינון של לייקים) */
export function LikeButton({ id, liked, variant = 'bar', onChanged }: { id: string; liked: boolean; variant?: 'corner' | 'bar'; onChanged?: () => void }) {
  const [on, setOn] = useState(liked);
  const [saving, setSaving] = useState(false);
  useEffect(() => setOn(liked), [liked, id]);
  const label = on ? 'הסר לייק' : 'לייק לטייק';
  return (
    <button
      type="button"
      className={`like-btn like-${variant}${on ? ' on' : ''}`}
      aria-pressed={on}
      aria-label={label}
      title={label}
      disabled={saving}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        const next = !on;
        setOn(next);
        setSaving(true);
        api
          .post(`/api/media/${id}/like`, { liked: next })
          .then(() => onChanged?.())
          .catch(() => setOn(!next))
          .finally(() => setSaving(false));
      }}
    >
      {on ? '♥' : '♡'}
    </button>
  );
}
