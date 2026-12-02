import { ANIMATION_MODEL_OPTIONS, clipDuration, isCodeMotionShot, kieVideoModel, videoModel, videoModelForShot } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { storyboardSystemPrompt } from '../src/providers/prompts.js';

describe('video models', () => {
  it('routes storyboard recommendations to the current KIE models', () => {
    expect(videoModelForShot('Kling 3.0', 'kling-3.0').apiModel).toBe('kling-3.0/video');
    expect(videoModelForShot('Seedance 2.0', 'kling-3.0').apiModel).toBe('bytedance/seedance-2');
    // Mini לא נבלע ב-Seedance 2.0
    expect(videoModelForShot('Seedance 2.0 Mini', 'kling-3.0').apiModel).toBe('bytedance/seedance-2-mini');
  });

  it('keeps old projects working', () => {
    // שוטים ישנים מנותבים לפי מילת המפתח, מזהה ישן נופל לברירת המחדל
    expect(videoModelForShot('Kling 2.6', 'kling-2.6').id).toBe('kling-3.0');
    expect(videoModelForShot('Seedance 1.5 Pro', 'kling-2.6').id).toBe('seedance-2');
    // Seedance 2.5 / Draft: storyboard options; automated runs use Seedance 2.0 until their IDs are verified
    expect(videoModelForShot('Seedance 2.5', 'kling-3.0').id).toBe('seedance-2');
    expect(videoModelForShot('Seedance 2.5 Draft', 'kling-3.0').id).toBe('seedance-2');
    // Kling 4 is Higgsfield only: KIE runs fall back to Kling 3.0
    expect(videoModelForShot('Kling 4', 'kling-3.0').id).toBe('kling-4.0');
    expect(kieVideoModel(videoModel('kling-4.0')).apiModel).toBe('kling-3.0/video');
    expect(videoModelForShot('Hailuo 2.3', 'kling-2.6').id).toBe('kling-3.0');
    expect(videoModel('hailuo-2.3').id).toBe('kling-3.0');
  });

  it('orders the shortest supported duration that covers the shot', () => {
    expect(clipDuration(videoModel('kling-3.0'), 3)).toBe(3);
    expect(clipDuration(videoModel('seedance-2'), 2.5)).toBe(4);
    expect(clipDuration(videoModel('seedance-2'), 20)).toBe(15);
  });

  it('every storyboard option except manual and code motion maps to its own model', () => {
    // Seedance 2.5 (+ Draft) deliberately shares Seedance 2.0 in automated runs until its model ID is verified
    const ids = ANIMATION_MODEL_OPTIONS.filter((o) => o !== 'ידני / אחר' && o !== 'מושן גרפיק בקוד' && !/seedance 2\.5/i.test(o)).map((o) => videoModelForShot(o, 'kling-3.0').id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('code motion shots never go to a video model queue', () => {
    expect(isCodeMotionShot({ animationModel: 'מושן גרפיק בקוד' })).toBe(true);
    expect(isCodeMotionShot({ imageModel: 'Nano Banana 2', animationModel: 'Kling 3.0' })).toBe(false);
  });

  it('storyboard prompt recommends only current models', () => {
    const p = storyboardSystemPrompt({ imageModel: 'Nano Banana 2', animationModel: 'Kling 2.6' });
    expect(p).toContain('Default "Kling 3.0"');
    expect(p).not.toMatch(/Kling 2\.6"|Seedance 1\.5|Hailuo/);
  });
});
