import { IMAGE_MODELS, KIE_USD_PER_CREDIT, VIDEO_MODELS, VOICES, type ProjectSettings } from '@apos/shared';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { ConfirmButton, Field, InlineError, Tag } from '../components/ui';
import { api, isCloud, useAction, useApi } from '../lib/api';
import type { TabProps } from './ProjectPage';

export function SettingsTab({ detail, reload, health }: TabProps) {
  const { project } = detail;
  const [name, setName] = useState(project.name);
  const [clientName, setClientName] = useState(project.clientName);
  const [s, setLocal] = useState<ProjectSettings>(project.settings);
  const [saved, setSaved] = useState(false);
  const act = useAction();
  const pending = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  // הנתונים מתרעננים ברקע — לא דורסים בחירה שעוד לא נשמרה
  const serverSettings = JSON.stringify(project.settings);
  useEffect(() => {
    if (!dirty.current) setLocal(project.settings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSettings]);
  useEffect(() => {
    setName(project.name);
    setClientName(project.clientName);
  }, [project.name, project.clientName]);
  useEffect(() => () => window.clearTimeout(pending.current), []);

  const rev = useRef(0);
  /** כל שינוי בהגדרות נשמר מיד (שדות טקסט — אחרי הפסקה קצרה בהקלדה) */
  const setS = (next: ProjectSettings, delayMs = 0) => {
    setLocal(next);
    dirty.current = true;
    window.clearTimeout(pending.current);
    const mine = ++rev.current;
    pending.current = window.setTimeout(async () => {
      const r = await act.run(() => api.patch(`/api/projects/${project.id}`, { settings: next }));
      // שינוי נוסף שהוקלד בזמן השמירה עדיין פתוח: הרענון לא דורס אותו
      if (mine === rev.current && r) dirty.current = false;
      if (r) {
        setSaved(true);
        window.setTimeout(() => setSaved(false), 1500);
        await reload();
      }
    }, delayMs);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api.patch(`/api/projects/${project.id}`, { name, clientName, settings: s }));
    if (r) {
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      await reload();
    }
  };

  const claudeEngine = health?.engine === 'claude';
  const voices = useApi<{ connected: boolean; voices: Array<{ id: string; name: string; category: string }> }>(claudeEngine ? null : '/api/elevenlabs/voices');
  const k = health?.keys;
  const need = s.textProvider === 'collab' ? ['openai', 'anthropic'] : s.textProvider === 'openai' ? ['openai'] : s.textProvider === 'claude' ? ['anthropic'] : [];
  const missingKeys = k ? need.filter((x) => !k[x as 'openai'].configured).map((x) => (x === 'openai' ? 'ChatGPT' : 'Claude')) : [];

  return (
    <form className="stack" onSubmit={save}>
      <section className="card">
        <h2>פרטי פרויקט</h2>
        <div className="grid-2">
          <Field label="שם הפרויקט" required>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="לקוח">
            <input value={clientName} onChange={(e) => setClientName(e.target.value)} />
          </Field>
        </div>
      </section>

      <section className="card">
        <h2>מנוע כתיבה (תסריט וסטורי בורד)</h2>
        {claudeEngine ? (
          <Field label="ספק" hint="בגרסת claude.ai התסריטים נכתבים ב-Claude דרך החשבון שלך — בלי מפתח. demo = תוכן תבניתי לבדיקת הזרימה בלבד.">
            <select value={s.textProvider === 'demo' ? 'demo' : 'collab'} onChange={(e) => setS({ ...s, textProvider: e.target.value as ProjectSettings['textProvider'] })}>
              <option value="collab">Claude (מובנה)</option>
              <option value="demo">הדגמה (ללא AI)</option>
            </select>
          </Field>
        ) : (
          <>
            <div className="grid-2">
              <Field label="מי כותב" hint="הקופי (קריינות וטקסט על המסך) תמיד של ChatGPT. Claude עובד רק על מה שרואים.">
                <select value={s.textProvider === 'claude' ? 'collab' : s.textProvider} onChange={(e) => setS({ ...s, textProvider: e.target.value as ProjectSettings['textProvider'] })}>
                  <option value="collab">ChatGPT כותב + Claude משפר ויזואל (מומלץ)</option>
                  <option value="openai">ChatGPT בלבד</option>
                  <option value="demo">הדגמה (ללא AI)</option>
                </select>
              </Field>
              {s.textProvider === 'collab' || s.textProvider === 'claude' ? (
                <Field label="סדר העבודה">
                  <div className="small muted">ChatGPT כותב את הקופי <Icon n="arrowRight" /> Claude משפר את "מה רואים" ונותן הצעות. הקופי של ChatGPT לא משתנה.</div>
                </Field>
              ) : s.textProvider !== 'demo' ? (
                <Field label="מודל" hint="ריק = ברירת המחדל שבחיבור">
                  <input dir="ltr" value={s.textModel} onChange={(e) => setS({ ...s, textModel: e.target.value }, 700)} />
                </Field>
              ) : null}
            </div>
            {missingKeys.length > 0 && s.textProvider !== 'demo' && (
              <div className="notice warn">לא מחובר: {missingKeys.join(', ')} — לחץ על "מפתחות" בסרגל העליון. עד אז משימות הכתיבה ייחסמו עם הסבר.</div>
            )}
          </>
        )}
        <Field label="היקף השימוש ב-AI בפרויקט" group>
          <div className="stack">
            <label className="check">
              <input type="radio" checked={s.chatgptScope === 'script_and_visual'} onChange={() => setS({ ...s, chatgptScope: 'script_and_visual' })} />
              תסריט (ChatGPT) + סטורי בורד עם פרומפטים לכל שוט (Claude)
            </label>
            <label className="check">
              <input type="radio" checked={s.chatgptScope === 'script_only'} onChange={() => setS({ ...s, chatgptScope: 'script_only' })} />
              תסריט בלבד — שלד שוטים נבנה מהסצנות והפרומפטים נכתבים ידנית
            </label>
          </div>
        </Field>
      </section>

      <section className="card">
        <h2>אוטומציות</h2>
        <label className="check">
          <input type="checkbox" checked={s.autoGenerateScript} onChange={(e) => setS({ ...s, autoGenerateScript: e.target.checked })} />
          השלמת האפיון מפעילה אוטומטית כתיבת תסריט
        </label>
        <label className="check">
          <input type="checkbox" checked={s.autoGenerateStoryboard} onChange={(e) => setS({ ...s, autoGenerateStoryboard: e.target.checked })} />
          אישור לקוח על התסריט מפעיל אוטומטית יצירת סטורי בורד
        </label>
        <label className="check">
          <input type="checkbox" checked={s.autoQa !== false} onChange={(e) => setS({ ...s, autoQa: e.target.checked })} />
          Claude בודק לבד כל תמונה וקליפ חדשים, לפני שאתה מסתכל
        </label>
        <p className="small muted">אוטומציות פועלות רק אחרי נקודות האישור — אף שלב לא מתקדם בלי אישור.</p>
      </section>

      <section className="card">
        <h2>הפקה (05–09)</h2>
        <Field label="מי מייצר תמונות וקליפים" hint="Higgsfield: Claude מריץ בשבילך (Unlimited בדפדפן, או קרדיטים דרך MCP — רק באישורך) או שאתה מעלה ידנית. KIE: אוטומטי לגמרי, בתשלום לפי שימוש.">
          <select value={s.generator} onChange={(e) => setS({ ...s, generator: e.target.value as ProjectSettings['generator'] })}>
            <option value="higgsfield">Higgsfield (דרך Claude / העלאה ידנית)</option>
            <option value="kie">KIE (אוטומטי)</option>
          </select>
        </Field>
        <div className="grid-2">
          <Field label="מודל תמונות">
            <select value={s.imageModel} onChange={(e) => setS({ ...s, imageModel: e.target.value })}>
              {IMAGE_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} · ~${(m.credits * KIE_USD_PER_CREDIT).toFixed(2)} לתמונה
                </option>
              ))}
            </select>
          </Field>
          <Field label="מודל הנפשה (ברירת מחדל)" hint="שוט שהסטורי בורד המליץ לו על מודל אחר — ייווצר במודל שהומלץ.">
            <select value={s.videoModel} onChange={(e) => setS({ ...s, videoModel: e.target.value, defaultAnimationModel: VIDEO_MODELS.find((v) => v.id === e.target.value)?.label.split(' · ')[0] ?? s.defaultAnimationModel })}>
              {VIDEO_MODELS.filter((m) => !m.unlimitedOnly).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.hfOnly ? m.label : `${m.label} · ~$${(m.creditsPerSec * m.durations[0] * KIE_USD_PER_CREDIT).toFixed(2)} לקליפ של ${m.durations[0]} ש׳`}
                </option>
              ))}
            </select>
          </Field>
          <Field label="קריינות ומוזיקה" hint="ElevenLabs: ישירות מהחשבון שלך, כולל קולות משובטים. KIE: רשימת קולות קבועה.">
            <select value={s.audioProvider} onChange={(e) => setS({ ...s, audioProvider: e.target.value as ProjectSettings['audioProvider'] })}>
              <option value="elevenlabs">ElevenLabs (החשבון שלי)</option>
              <option value="kie">KIE</option>
            </select>
          </Field>
          {s.audioProvider === 'elevenlabs' ? (
            <>
              <Field label="קול הקריינות" hint={voices.data?.connected === false ? 'חבר ElevenLabs ב"מפתחות" כדי לבחור קול מהחשבון' : 'הקולות מהחשבון שלך ב-ElevenLabs'}>
                <select value={s.elevenVoiceId} onChange={(e) => setS({ ...s, elevenVoiceId: e.target.value })}>
                  <option value="">— בחר קול —</option>
                  {(voices.data?.voices ?? []).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                      {v.category ? ` · ${v.category}` : ''}
                    </option>
                  ))}
                  {s.elevenVoiceId && !(voices.data?.voices ?? []).some((v) => v.id === s.elevenVoiceId) && <option value={s.elevenVoiceId}>{s.elevenVoiceId}</option>}
                </select>
              </Field>
              <Field label="מודל קריינות" hint="eleven_v3 תומך בעברית">
                <input dir="ltr" value={s.elevenModel} onChange={(e) => setS({ ...s, elevenModel: e.target.value }, 700)} />
              </Field>
            </>
          ) : (
            <Field label="קול הקריינות" hint="קריינות בעברית נוצרת ב-ElevenLabs v3 דרך KIE.">
              <select value={s.voiceId} onChange={(e) => setS({ ...s, voiceId: e.target.value })}>
                {VOICES.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} — {v.vibe}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="תקרת עלות לפרויקט ($)" hint="יצירה שתעבור את התקרה נחסמת עם הסבר — אפשר להגדיל כאן.">
            <input type="number" min={0} step={1} value={s.budgetUsd} onChange={(e) => setS({ ...s, budgetUsd: Number(e.target.value) || 0 }, 700)} />
          </Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={s.music} onChange={(e) => setS({ ...s, music: e.target.checked })} />
          מוזיקת רקע ({s.audioProvider === 'elevenlabs' ? 'ElevenLabs Music' : 'Suno, ~$0.05'})
        </label>
        <label className="check">
          <input type="checkbox" checked={s.autoAdvance} onChange={(e) => setS({ ...s, autoAdvance: e.target.checked })} />
          אישור שלב מפעיל מיד את השלב הבא (העלות מוצגת על כפתור האישור)
        </label>
        <p className="small muted">הקריינות והעריכה נלקחות מהתסריט המאושר. אם בבריף סומן שאין קריינות — נוצרת רק מוזיקה.</p>
      </section>

      <section className="card stack">
        <h2>מיתוג הקבצים ללקוח</h2>
        <Field label="הלקוח שייך ל" hint="Genesis: הלוגו של Genesis בגדול והשם שלך בקטן, בלי הלוגו של הסטודיו. הסטודיו שלי: המיתוג המקורי שלך.">
          <select value={s.brand} onChange={(e) => setS({ ...s, brand: e.target.value as ProjectSettings['brand'] })}>
            <option value="genesis">Genesis</option>
            <option value="studio">הסטודיו שלי (Ohad Alfi)</option>
          </select>
        </Field>
        {s.brand === 'genesis' && !isCloud() && <GenesisLogo />}
      </section>

      <InlineError error={act.error} onClose={act.clearError} />
      <div className="row end gap-s">
        {saved ? <Tag tone="ok">נשמר <Icon n="check" /></Tag> : <span className="muted small">ההגדרות נשמרות אוטומטית</span>}
        <button className="btn btn-primary" disabled={act.busy}>
          שמור שם ולקוח
        </button>
      </div>
      {!isCloud() && <DeleteProject id={project.id} name={project.name} />}
    </form>
  );
}

/** מחיקת פרויקט שנפתח בטעות — השרת מאשר רק פרויקט ריק */
function DeleteProject({ id, name }: { id: string; name: string }) {
  const del = useAction();
  const navigate = useNavigate();
  return (
    <section className="card stack danger-zone">
      <div className="row between wrap gap-s">
        <div>
          <strong>מחיקת הפרויקט</strong>
          <div className="small muted">רק לפרויקט ריק שנפתח בטעות — בלי תסריטים, סטורי בורד או קבצים. פרויקט עם עבודה לא יימחק.</div>
        </div>
        <ConfirmButton
          className="btn btn-danger-ghost"
          confirmLabel={`למחוק את "${name}"? לחץ שוב`}
          disabled={del.busy}
          onConfirm={async () => {
            const r = await del.run(() => api.del(`/api/projects/${id}`));
            if (r) navigate('/');
          }}
        >
          <Icon n="trash" /> מחק פרויקט
        </ConfirmButton>
      </div>
      <InlineError error={del.error} onClose={del.clearError} />
    </section>
  );
}

/** הלוגו של Genesis — אחד לכל המערכת, משמש בכל פרויקט שממותג Genesis */
function GenesisLogo() {
  const st = useApi<{ genesisLogo: { width: number; height: number } | null }>('/api/settings/brand');
  const act = useAction();
  const input = useRef<HTMLInputElement>(null);
  const [v, setV] = useState(0);
  const has = !!st.data?.genesisLogo;
  const upload = async (f: File) => {
    const r = await act.run(() => api.upload('/api/settings/brand/genesis-logo', f));
    if (r) {
      setV((x) => x + 1);
      await st.reload();
    }
  };
  return (
    <div className="stack">
      {has ? (
        <div className="brand-logo-preview">
          <img src={`/api/settings/brand/genesis-logo?v=${v}`} alt="Genesis" />
        </div>
      ) : (
        <div className="notice small">עוד לא הועלה לוגו של Genesis — בינתיים בקבצים יופיע השם GENESIS בטקסט.</div>
      )}
      <div className="row gap-s">
        <button type="button" className="btn btn-sm" disabled={act.busy} onClick={() => input.current?.click()}>
          {has ? 'החלף לוגו Genesis' : 'העלה לוגו Genesis (PNG)'}
        </button>
        <span className="small muted">לוגו אחד לכל הפרויקטים של Genesis · מוצג על פס כהה בראש הקובץ</span>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void upload(f);
          }}
        />
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}
