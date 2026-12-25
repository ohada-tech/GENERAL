import { Icon } from './Icon';
import type { useTheme, ThemePref } from '../lib/theme';

const LABEL: Record<ThemePref, string> = { auto: 'אוטומטי — כהה מ-20:00 עד 07:00', system: 'לפי המערכת', light: 'בהירה', dark: 'כהה' };

const SHORT: Record<ThemePref, string> = { auto: 'צבעים: לפי השעה', system: 'צבעים: לפי המחשב', light: 'צבעים: בהיר', dark: 'צבעים: כהה' };

const ICON: Record<ThemePref, string> = { auto: 'clock', system: 'contrast', light: 'sun', dark: 'moon' };

/** מחליף ערכת צבעים: אוטומטי לפי השעה → בהירה → כהה → לפי המערכת */
export function ThemeToggle({ theme: { pref, cycle } }: { theme: ReturnType<typeof useTheme> }) {
  return (
    <button className="btn-link theme-row" onClick={cycle} title={`ערכת צבעים: ${LABEL[pref]} (לחץ להחלפה)`}>
      <Icon n={ICON[pref]} size={18} /> {SHORT[pref]}
    </button>
  );
}
