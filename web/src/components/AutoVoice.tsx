import type { Media } from '@apos/shared';
import { Link } from 'react-router-dom';
import { api, useAction, useApi } from '../lib/api';
import { Icon } from './Icon';
import { ConfirmButton, InlineError, Tag } from './ui';

export interface AutoVoiceState {
  phase: 'recording' | 'checking' | 'done' | 'failed' | 'owner';
  active: boolean;
  voice: string;
  why: string;
  take: number;
  round: number;
  max: number;
  message: string;
}

export interface AutoVoiceView {
  connected: boolean;
  voiceoverNeeded: boolean;
  narration: { text: string; chars: number } | null;
  takes: Media[];
  auto?: AutoVoiceState | null;
  autoTakes?: number;
}

/** "בחר במקומי": קול, הקלטה, בדיקה מול התסריט ואישור בלחיצה אחת */
export function AutoVoice({ projectId, view: v, onChanged }: { projectId: string; view: AutoVoiceView; onChanged: () => Promise<unknown> | void }) {
  const act = useAction();
  const a = v.auto ?? null;
  const max = v.autoTakes ?? 3;
  const approved = v.takes.find((t) => t.status === 'approved');
  const generating = v.takes.some((t) => t.status === 'generating');
  const start = async () => {
    await act.run(() => api.post(`/api/projects/${projectId}/voiceover/auto`));
    await onChanged();
  };
  return (
    <section className="card stack">
      <div className="row between wrap gap-s">
        <div>
          <h3>
            בחר במקומי{' '}
            {a?.phase === 'recording' && <Tag tone="info">מקליט טייק {a.round} מתוך {a.max} לכל היותר…</Tag>}
            {a?.phase === 'checking' && <Tag tone="info">בודק את הטייק מול התסריט…</Tag>}
            {a?.phase === 'done' && <Tag tone="ok">טייק {a.take} נבחר ואושר</Tag>}
            {a?.phase === 'owner' && <Tag tone="warn">מחכה להאזנה שלך</Tag>}
            {a?.phase === 'failed' && <Tag tone="danger">ההקלטה נכשלה</Tag>}
          </h3>
          <p className="small muted">
            המערכת בוחרת קול לפי האפיון, מקליטה את התסריט, בודקת שכל מילה נאמרה נכון ומאשרת את הטייק. טייק שלא עבר מוקלט שוב, עד {max} טייקים.
          </p>
          {a?.voice && (
            <p className="small">
              הקול: <bdi>{a.voice}</bdi>
              {a.why ? ` · ${a.why}` : ''}
            </p>
          )}
        </div>
        <ConfirmButton
          className="btn btn-primary"
          disabled={!v.connected || !v.narration?.text || generating || !!a?.active || !!approved || act.busy}
          onConfirm={start}
          confirmLabel={`לחץ שוב לאישור: ${v.narration?.chars ?? 0} תווים לטייק, עד ${max} טייקים`}
        >
          <Icon n="wand" /> {a?.phase === 'owner' || a?.phase === 'failed' ? 'נסה שוב במקומי' : 'בחר קול והקלט במקומי'}
        </ConfirmButton>
      </div>
      {a && (a.phase === 'owner' || a.phase === 'failed') && a.message && <div className="notice warn">{a.message}</div>}
      {!v.connected && <div className="small muted">ElevenLabs לא מחובר. מחברים ב"מפתחות" בסרגל העליון.</div>}
      {v.connected && !v.narration?.text && <div className="small muted">אין עדיין קריינות בתסריט.</div>}
      {approved && a?.phase !== 'done' && <div className="small muted">טייק {approved.version} כבר מאושר. כדי לבחור מחדש, בטל קודם את האישור שלו.</div>}
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}

/** אותו כפתור בעמוד השלב "קריינות" */
export function AutoVoiceStage({ projectId, onChanged }: { projectId: string; onChanged: () => Promise<unknown> | void }) {
  const { data, reload } = useApi<AutoVoiceView>(`/api/projects/${projectId}/voiceover`, { pollMs: 4000 });
  if (!data?.voiceoverNeeded) return null;
  return (
    <>
      <AutoVoice
        projectId={projectId}
        view={data}
        onChanged={async () => {
          await Promise.all([reload(), onChanged()]);
        }}
      />
      <div className="small muted">
        לבחירה ידנית של קול והשוואת טייקים: <Link to={`/projects/${projectId}/voiceover`}>מסך הקריינות</Link>
      </div>
    </>
  );
}
