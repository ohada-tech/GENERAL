import { describe, expect, it } from 'vitest';
import { storyboardHtml } from '../src/services/storyboard-html.js';

const shot = (n: number, o: Record<string, unknown> = {}) =>
  ({ id: `s${n}`, storyboardId: 'sb', projectId: 'p', number: n, sceneIndex: 0, narration: `קריינות ${n}`, durationSec: 2, action: 'מה רואים', shotType: 'קלוז', cameraAngle: '', composition: '', movement: '', lens: '', lighting: '', colorMood: '', character: '', wardrobe: '', consistencyNotes: '', imagePrompt: 'סודי פנימי', animationPrompt: '', imageModel: 'nb-pro', animationModel: '', animationModelReason: '', lipsync: false, approval: 'pending', revisionNote: null, previewAssetId: null, updatedAt: '', ...o }) as any;

describe('storyboard client view', () => {
  it('one full page per shot, right to left, without internal prompts or models', () => {
    const html = storyboardHtml({
      shots: [{ shot: shot(1), imageUrl: '/api/assets/a1/file' }, { shot: shot(2), imageUrl: null }],
      script: { title: 'סרטון', logline: '', scenes: [{ storyRole: 'hook', narration: '', onScreenText: 'טקסט על המסך', visualAction: '', estDurationSec: 4 }] } as any,
      projectName: 'פרויקט', clientName: 'לקוח', version: 3, createdAt: '2026-12-20T10:00:00Z', aspectRatio: '9:16',
    });
    expect(html).toContain('dir="rtl"');
    expect(html.match(/class="sheet shot v"/g)).toHaveLength(2);
    expect(html).toContain('src="/api/assets/a1/file"');
    expect(html).toContain('התמונה תתווסף בהמשך');
    expect(html).toContain('טקסט על המסך');
    expect(html).toContain('קריינות 2');
    expect(html).not.toContain('סודי פנימי');
    expect(html).not.toContain('nb-pro');
  });
});
