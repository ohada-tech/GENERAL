import { describe, expect, it } from 'vitest';
import { getProject } from '../src/db/repo.js';
import { postProgressUpdate } from '../src/services/progress.js';
import { allKeyStatus, setClaudeLogin } from '../src/services/secrets.js';
import { dismissStageHint, stageOfUpdate } from '../src/services/stage-hint.js';
import { dashboard } from '../src/services/views.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

describe('שלב אמיתי מתוך עדכוני הסשנים', () => {
  it('מזהה את השלב מניסוחים אמיתיים, ולא מבקשות או מתיקונים צדדיים', () => {
    expect(stageOfUpdate('הסרטון הסופי נשלח ללקוח, גרסת דסקטופ וגרסת מובייל, בתיקיית הדרייב שלו')).toBe('delivery');
    expect(stageOfUpdate('שוט הסיום תוקן וגרסה 2 המלאה בחדר התיקונים, מחכה להערות של אוהד')).toBe('editing');
    expect(stageOfUpdate('הסטוריבורד נסגר עם 24 שוטים, הקריינות מוקלטת וההנפשה התחילה')).toBe('animation');
    expect(stageOfUpdate('כל 26 הפריימים הסטטיים מוכנים, עברו בדיקה כפולה ועלו לסטוריבורד, מחכים לאישור של אוהד לפני הנפשה')).toBe('storyboard');
    expect(stageOfUpdate('⏳ מחכה לך: לאשר הנפשה של 11 הפריימים, ואז הסרטון נשלח ללקוח')).toBeNull();
    expect(stageOfUpdate('התסריט נשלח לבדיקה של ChatGPT')).toBeNull();
    expect(stageOfUpdate('הוחלף האודיו בשוט העברית, מיושר לקצב ההנפשה המקורית')).toBeNull();
    expect(stageOfUpdate('הסטוריבורד נשלח ללקוח לאישור')).not.toBe('delivery');
    expect(stageOfUpdate('התסריט נשלח ללקוח')).not.toBe('delivery');
  });

  it('מציע רק קדימה, לא משנה כלום לבד, ונעלם אחרי עדכון או "לא נכון"', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    const hint = () => dashboard(ctx).projects.find((x) => x.id === p.id)!.stageHint;
    expect(hint()).toBeNull();
    postProgressUpdate(ctx, p.id, { text: 'גרסה 2 המלאה בחדר התיקונים', by: 'Claude' });
    expect(hint()).toMatchObject({ stage: 'editing' });
    expect(getProject(ctx.db, p.id)!.settings.externalStage).toBe('');
    dismissStageHint(ctx, p.id, 'editing');
    expect(hint()).toBeNull();
    ctx.advance(60);
    postProgressUpdate(ctx, p.id, { text: 'הסרטון הסופי נשלח ללקוח', by: 'Claude' });
    expect(hint()).toMatchObject({ stage: 'delivery' });
    cmd.updateProject(ctx, p.id, { settings: { externalStage: 'delivery' } as never });
    expect(hint()).toBeNull();
  });
});

it('התחברות Claude שפגה מדווחת בנורית, ודיווח תקין מנקה', () => {
  const ctx = makeCtx();
  setClaudeLogin(false);
  expect(allKeyStatus(ctx.config).anthropic.loginLost).toBe(true);
  setClaudeLogin(true);
  expect(allKeyStatus(ctx.config).anthropic.loginLost).toBe(false);
  setClaudeLogin(false, Date.now() - 11 * 60_000);
  expect(allKeyStatus(ctx.config).anthropic.loginLost).toBe(false);
  setClaudeLogin(true);
});
