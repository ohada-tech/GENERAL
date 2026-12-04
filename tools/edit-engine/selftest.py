# -*- coding: utf-8 -*-
"""
בדיקה עצמית של מנוע העריכה, בלי שום קובץ חיצוני: מייצרת קליפים, קריינות (flite), מוזיקה, אפקט ולוגו,
מרנדרת סרט 9:16 של כ-12 שניות עם כתוביות בעברית, מעברים, כרטיס סיום וגרסת 1:1, ובודקת את הדוח.
אחר כך מרנדרת עריכה עם פגמים מכוונים (שוט קצר, קליפ קפוא, קריינות חתוכה, כתובית ארוכה, שוט כפול)
ומוודאת שהבדיקות תופסות כל אחד מהם. זנב מוזיקה רועש נבדק ישירות על אות מסונתז.

  python -X utf8 tools/edit-engine/selftest.py [--work C:\\ap-edit\\selftest] [--tour] [--skip-good] [--skip-defects]

קוד יציאה 0 = כל הבדיקות עברו. התוצאה גם ב-<work>/selftest.json, ופריימים לעיניים ב-<work>/look/*.jpg.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from ee import audio, bidi, qc  # noqa: E402
from ee.asr import align  # noqa: E402
from ee.common import ffmpeg, read_json, write_json  # noqa: E402

SR = audio.SR
FPS = 30
LINES = ['Book your appointment in thirty seconds', 'No calls and no waiting', 'Your clients will love it', 'Download the app today']
# כתוביות: שתיים לכל שורה, עד 3 מילים, עם מספרים, אנגלית ופיסוק מותר
CAPTIONS = [['קובעים תור', 'ב-30 שניות!'], ['בלי שיחות', 'ובלי המתנה'], ['הלקוחות שלכם', 'יאהבו את Pro'], ['חיסכון של 40%', 'הורידו היום']]
CHECKS = []


def check(name, ok, detail=''):
    CHECKS.append({'name': name, 'ok': bool(ok), 'detail': detail})
    print(('PASS ' if ok else 'FAIL ') + name + (f'  ({detail})' if detail else ''), flush=True)
    return ok


# ---------- מקורות סינתטיים ----------

def lavfi_clip(path, src, sec=5.0, extra_in=(), vf='', audio_map=False):
    if os.path.isfile(path):
        return path
    args = ['-f', 'lavfi', '-i', src, *extra_in]
    if vf:
        args += ['-vf', vf]
    args += ['-t', f'{sec}', '-map', '0:v']
    if audio_map:
        args += ['-map', '1:a', '-c:a', 'aac', '-b:a', '128k']
    args += ['-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', path]
    ffmpeg(args, 'ייצור קליפ ' + os.path.basename(path), timeout=600)
    return path


def frozen_clip(path, png, sec=5.0):
    """תמונה אחת שחוזרת: קליפ קפוא"""
    if os.path.isfile(path):
        return path
    from PIL import Image, ImageDraw
    rng = np.random.default_rng(3)
    im = Image.new('RGB', (1280, 720), (40, 44, 60))
    d = ImageDraw.Draw(im)
    for _ in range(26):
        x, y, r = int(rng.integers(0, 1280)), int(rng.integers(0, 720)), int(rng.integers(20, 120))
        d.ellipse((x - r, y - r, x + r, y + r), fill=tuple(int(v) for v in rng.integers(60, 255, 3)))
    im.save(png)
    ffmpeg(['-loop', '1', '-framerate', '30', '-i', png, '-t', f'{sec}', '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', path], 'קליפ קפוא')
    return path


def dup_clip(path, src):
    """אותו קליפ בזום 1.25 ובקידוד אחר: שוט כפול שהבדיקה צריכה לזהות"""
    if not os.path.isfile(path):
        ffmpeg(['-i', src, '-vf', 'crop=iw/1.25:ih/1.25,scale=1280:720:flags=lanczos', '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', path], 'קליפ כפול')
    return path


def tts_word(word, path):
    if not os.path.isfile(path):
        ffmpeg(['-f', 'lavfi', '-i', f"flite=text='{word}':voice=slt", '-ar', str(SR), '-ac', '1', path], 'קריינות')
    x = audio.load(path, channels=1)
    r = 20 * np.log10(np.maximum(audio.frame_rms(x), 1e-9))
    on = np.where(r > r.max() - 38)[0]
    if not len(on):
        return x[:0]
    a, b = max(0, on[0] - 1) * audio.HOP, min(len(x), (on[-1] + 2) * audio.HOP)
    return audio.fade(x[a:b], 0.004, 0.012)


def make_voice(work):
    """קריינות מילה-מילה: זמני המילים ידועים בדיוק"""
    path = os.path.join(work, 'voice.wav')
    meta = os.path.join(work, 'voice.json')
    if os.path.isfile(path) and os.path.isfile(meta):
        return path, read_json(meta)
    parts, words, t = [], [], 0.25
    parts.append(np.zeros((int(t * SR), 2)))
    for li, line in enumerate(LINES):
        for wi, w in enumerate(line.split()):
            x = tts_word(w, os.path.join(work, 'tts', f'{li}_{wi}.wav'))
            words.append({'text': w, 'start': round(t, 4), 'end': round(t + len(x) / SR, 4), 'line': li})
            parts.append(x)
            t += len(x) / SR
            gap = 0.06 if wi < len(line.split()) - 1 else 0.38
            parts.append(np.zeros((int(gap * SR), 2)))
            t += int(gap * SR) / SR
    v = np.concatenate(parts)
    v *= 0.5 / max(1e-6, np.abs(v).max())
    audio.write_wav(path, v)
    write_json(meta, words)
    return path, words


def make_music(path, sec=22.0, tail_loud=False):
    """בד מוזיקלי: אקורדים, בס ותוף עדין"""
    if os.path.isfile(path):
        return path
    t = np.arange(int(sec * SR)) / SR
    chords = [(220.0, 261.63, 329.63), (174.61, 220.0, 261.63), (196.0, 246.94, 293.66), (164.81, 207.65, 246.94)]
    x = np.zeros_like(t)
    for k, ch in enumerate(chords * int(sec // 8 + 1)):
        m = (t >= 2 * k) & (t < 2 * k + 2)
        u = t[m] - 2 * k
        env = np.minimum(1, u / 0.05) * np.exp(-0.4 * u)
        for f in ch:
            x[m] += 0.09 * env * (np.sin(2 * np.pi * f * u) + 0.3 * np.sin(4 * np.pi * f * u))
        x[m] += 0.22 * np.sin(2 * np.pi * ch[0] / 4 * u) * np.exp(-3 * (u % 0.5))
    kick = np.sin(2 * np.pi * 55 * (t % 0.5)) * np.exp(-18 * (t % 0.5))
    x += 0.25 * kick
    st = np.stack([x, np.roll(x, 240)], 1)
    audio.write_wav(path, 0.5 * st / np.abs(st).max())
    return path


def make_hit(path):
    if os.path.isfile(path):
        return path
    rng = np.random.default_rng(9)
    n = int(0.6 * SR)
    x = rng.normal(0, 1, n) * np.exp(-np.arange(n) / SR * 9)
    from scipy import signal
    x = signal.lfilter(*signal.butter(2, 1800 / (SR / 2)), x)
    x = np.concatenate([np.zeros(int(0.05 * SR)), x])
    audio.write_wav(path, np.stack([x, x], 1) * 0.6 / np.abs(x).max())
    return path


def make_logo(path):
    if os.path.isfile(path):
        return path
    from PIL import Image, ImageDraw, ImageFont
    from ee.text import find_font
    im = Image.new('RGBA', (900, 300), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((10, 40, 230, 260), 48, fill=(24, 96, 220, 255))
    d.ellipse((70, 100, 170, 200), fill=(255, 255, 255, 255))
    p, _ = find_font('Heebo', 'extrabold')
    f = ImageFont.truetype(p, 150) if p else ImageFont.load_default()
    d.text((270, 230), 'STUDIO', font=f, fill=(20, 24, 32, 255), anchor='ls')
    im.save(path)
    return path


def sources(work):
    os.makedirs(os.path.join(work, 'tts'), exist_ok=True)
    s = {
        'c1': lavfi_clip(os.path.join(work, 'c1.mp4'), 'testsrc2=size=1280x720:rate=30'),
        'c2': lavfi_clip(os.path.join(work, 'c2.mp4'), 'mandelbrot=size=1280x720:rate=24:end_scale=0.6'),
        'c3': lavfi_clip(os.path.join(work, 'c3.mp4'), 'gradients=size=1280x720:rate=30:speed=0.04:n=5:seed=11'),
        'c4': lavfi_clip(os.path.join(work, 'c4.mp4'), 'life=size=640x360:rate=30:mold=10:ratio=0.4:death_color=#1a2a40:life_color=#f0a040:seed=4',
                         extra_in=('-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.08:seed=2'), vf='scale=1280:720:flags=neighbor', audio_map=True),
        'c5': lavfi_clip(os.path.join(work, 'c5.mp4'), 'cellauto=size=540x960:rate=30:rule=110:seed=7', vf='scale=1080:1920:flags=neighbor'),
    }
    s['frozen'] = frozen_clip(os.path.join(work, 'frozen.mp4'), os.path.join(work, 'frozen.png'))
    s['dup'] = dup_clip(os.path.join(work, 'dup.mp4'), s['c3'])
    s['music'] = make_music(os.path.join(work, 'music.wav'))
    s['hit'] = make_hit(os.path.join(work, 'hit.wav'))
    s['logo'] = make_logo(os.path.join(work, 'logo.png'))
    s['voice'], words = make_voice(work)
    return s, words


# ---------- EDL ----------

def snap(t):
    return round(round(t * FPS) / FPS, 4)


def line_bounds(words):
    out = []
    for li in range(len(LINES)):
        ws = [w for w in words if w['line'] == li]
        out.append((ws[0]['start'], ws[-1]['end']))
    return out


def captions_for(words):
    caps = []
    for li, pair in enumerate(CAPTIONS):
        ws = [w for w in words if w['line'] == li]
        h = (len(ws) + 1) // 2
        for k, grp in enumerate((ws[:h], ws[h:])):
            caps.append({'start': grp[0]['start'], 'end': grp[-1]['end'], 'text': pair[k]})
    for a, b in zip(caps, caps[1:]):
        if 0 < b['start'] - a['end'] < 0.5:
            a['end'] = b['start']
    return caps


def base_edl(words, voice_sec):
    lines = line_bounds(words)
    last = words[-1]['end']
    card0 = snap(last + 0.3)
    dur = snap(card0 + 3.4)
    return {'version': 1, 'projectId': 'selftest', 'title': 'selftest', 'language': 'en', 'width': 1080, 'height': 1920, 'fps': FPS, 'durationSec': dur,
            'voice': {'src': 'media:voice', 'startSec': 0, 'durationSec': voice_sec, 'gainDb': 0, 'words': [{'text': w['text'], 'start': w['start'], 'end': w['end']} for w in words], 'pieces': []},
            'music': {'src': 'asset:music', 'underVoiceDb': 16, 'duckDb': 6, 'startSec': 0, 'fadeInSec': 0.4, 'fadeOutSec': 2},
            'captionMode': 'burn', 'captions': captions_for(words),
            'endCard': {'startSec': card0, 'durationSec': round(dur - card0, 3), 'overlapSec': 0.6, 'fadeSec': 0.5, 'background': '#FFFFFF', 'color': '#111111', 'logo': 'asset:logo',
                        'lines': ['קובעים תור בקליק', 'www.example.co.il']},
            'grade': {'preset': 'subtle', 'contrast': 1.03, 'saturation': 1.03, 'gamma': 1, 'grain': 3, 'vignette': 0.3},
            'brandColor': '#1860DC', 'loudness': {'lufs': -14, 'peakDb': -1}}, lines, card0, dur


def good_edl(words, voice_sec):
    e, lines, card0, dur = base_edl(words, voice_sec)
    cut = [0.0] + [snap(a - 0.1) for a, _ in lines[1:]] + [snap(card0 + 0.6)]
    srcs = ['media:c1', 'media:c2', 'media:c5', 'media:c4']
    trans = [None, ('smooth', 0.6), ('whip', 0.5), ('wipe', 0.64)]
    clips = []
    for i in range(4):
        c = {'shotId': f's{i + 1}', 'shotNumber': i + 1, 'src': srcs[i], 'inSec': 0.6, 'start': cut[i], 'end': cut[i + 1], 'kind': 'clip', 'narration': LINES[i], 'sourceSec': 5.0}
        if trans[i]:
            c['transition'] = {'type': trans[i][0], 'sec': trans[i][1], 'sfx': ''}
        clips.append(c)
    clips[0]['zoom'] = {'from': 1.0, 'to': 1.06}
    clips[0]['focus'] = [0.35, 0.5]
    clips[2]['grade'] = {'matchTo': 'shot:1', 'strength': 0.7}
    clips[3]['audio'] = {'role': 'ambience', 'gainDb': -30, 'env': []}
    e['clips'] = clips
    e['sfx'] = [{'src': 'asset:hit', 'atSec': round(cut[3] + 0.4, 3), 'role': 'foley', 'label': 'hit'}]
    e['variants'] = [{'id': '1x1', 'width': 1080, 'height': 1080}]
    e['exports'] = ['master', 'phone', 'nomusic', 'stems', 'srt', 'sheets']
    return e


def defect_edl(words, voice_sec):
    e, lines, card0, dur = base_edl(words, voice_sec)
    # שוט קצר (1.2), קליפ קפוא, שוט כפול (אותו קליפ בזום), קריינות שנחתכת באמצע מילה, כתובית ארוכה שלא נכנסת
    cuts = [0.0, 2.2, 3.4, 5.6, 7.8, snap(card0 + 0.6)]
    srcs = ['media:c1', 'media:c2', 'media:frozen', 'media:c3', 'media:dup']
    e['clips'] = [{'shotId': f'd{i + 1}', 'shotNumber': i + 1, 'src': srcs[i], 'inSec': 0.5, 'start': cuts[i], 'end': cuts[i + 1], 'kind': 'clip', 'sourceSec': 5.0} for i in range(5)]
    w = [x for x in words if x['line'] == 2][1]
    mid = round((w['start'] + w['end']) / 2, 4)
    e['voice']['pieces'] = [[0, mid, 0]]
    e['captions'] = [{'start': 0.3, 'end': 1.9, 'text': 'זוהי כתובית ארוכה מדי שממשיכה עוד ועוד ועוד ולא נכנסת בשום אופן בשתי שורות על המסך של הטלפון גם אחרי הקטנה של הגופן'}]
    e['exports'] = ['master', 'srt', 'sheets']
    return e, w['text']


def tour_edl(words, voice_sec):
    """כל המעברים בסרט אחד (תצוגה מקדימה) לבדיקה בעיניים"""
    e, _, _, _ = base_edl(words, voice_sec)
    kinds = ['dissolve', 'fadeblack', 'fadewhite', 'slideleft', 'slideup', 'zoom', 'flash', 'split']
    srcs = ['media:c1', 'media:c2', 'media:c3', 'media:c4', 'media:c5'] * 2
    e['clips'] = []
    for i in range(9):
        c = {'shotNumber': i + 1, 'src': srcs[i], 'inSec': 0.3 if i < 5 else 2.6, 'start': 2.0 * i, 'end': 2.0 * (i + 1) if i < 8 else 18.8, 'kind': 'clip', 'sourceSec': 5.0}
        if i:
            c['transition'] = {'type': kinds[i - 1], 'sec': 0.6}
        e['clips'].append(c)
    e['durationSec'] = 21.6
    e['voice'] = None
    e['captions'] = []
    e['cards'] = [{'start': 4.2, 'end': 7.6, 'text': 'מעברים\nבקצב של 30', 'yPct': 40, 'sizePct': 6}]
    e['endCard'] = {'startSec': 18.2, 'durationSec': 3.4, 'fadeSec': 0.5, 'background': '#1860DC', 'color': '#FFFFFF', 'lines': ['כל המעברים', 'בבדיקה אחת']}
    e['exports'] = ['master', 'sheets']
    return e


# ---------- הרצה ----------

def files_map(s):
    return {'media:c1': s['c1'], 'media:c2': s['c2'], 'media:c3': s['c3'], 'media:c4': s['c4'], 'media:c5': s['c5'], 'media:frozen': s['frozen'], 'media:dup': s['dup'],
            'media:voice': s['voice'], 'asset:music': s['music'], 'asset:hit': s['hit'], 'asset:logo': s['logo']}


def run_engine(work, name, edl, files, preview=False):
    out = os.path.join(work, name)
    job = {'run': {'id': name, 'projectId': 'selftest', 'round': 1, 'edlHash': name, 'attempt': 1}, 'project': {'id': 'selftest', 'name': 'selftest'}, 'edl': edl, 'files': files}
    os.makedirs(out, exist_ok=True)
    jp = os.path.join(out, 'job.json')
    write_json(jp, job)
    t = time.time()
    r = subprocess.run([sys.executable, '-X', 'utf8', os.path.join(HERE, 'engine.py'), 'run', '--job', jp, '--out', out] + (['--preview'] if preview else []),
                       capture_output=True, timeout=3600)
    err = r.stderr.decode('utf-8', 'replace')
    print(f'[{name}] exit {r.returncode} in {time.time() - t:.0f}s', flush=True)
    if r.returncode == 1:
        print(err[-3000:])
    with open(os.path.join(out, 'engine.log'), 'w', encoding='utf-8') as f:
        f.write(err)
    return r.returncode, read_json(os.path.join(out, 'report.json'), {}) or {}, out, time.time() - t


def grab(video, t, path, width=540):
    ffmpeg(['-ss', f'{max(0.0, t):.3f}', '-i', video, '-frames:v', '1', '-vf', f'scale={width}:-2:flags=lanczos', '-q:v', '3', path], 'פריים')


def look(work, out, edl, rep):
    """פריימים לעיניים: כתוביות, אמצע כל מעבר, כרטיס הסיום, הגרסה הריבועית"""
    d = os.path.join(work, 'look')
    os.makedirs(d, exist_ok=True)
    final = os.path.join(out, 'final.mp4')
    for k, c in enumerate(edl['captions'][:8]):
        grab(final, (c['start'] + c['end']) / 2, os.path.join(d, f'cap_{k + 1}.jpg'))
    for c in edl['clips'][1:]:
        if c.get('transition'):
            grab(final, c['start'] - 0.02, os.path.join(d, f'trans_{c["shotNumber"]}_{c["transition"]["type"]}.jpg'))
    ec = edl['endCard']
    grab(final, ec['startSec'] + 0.25, os.path.join(d, 'end_fade.jpg'))
    grab(final, edl['durationSec'] - 0.1, os.path.join(d, 'end_final.jpg'), 720)
    sq = os.path.join(out, 'final_1x1.mp4')
    if os.path.isfile(sq):
        grab(sq, edl['captions'][2]['start'] + 0.2, os.path.join(d, 'square_cap.jpg'))
        grab(sq, edl['durationSec'] - 0.1, os.path.join(d, 'square_end.jpg'))
    for f in ('cuts_01.jpg', 'overview_01.jpg', 'endcard.jpg', 'text_01.jpg', 'transitions_01.jpg'):
        p = os.path.join(out, 'sheets', f)
        if os.path.isfile(p):
            shutil.copy(p, os.path.join(d, 'sheet_' + f))


def unit_checks():
    """בדיקות קטנות בלי רינדור: סדר עברית, יישור מילים, זנב מוזיקה"""
    vis = lambda s: bidi.display(s)
    check('bidi: עברית הפוכה לתצוגה', vis('שלום עולם') == 'םלוע םולש', vis('שלום עולם'))
    check('bidi: מספר נשאר משמאל לימין', vis('ב-30 שניות') == 'תוינש 30-ב', vis('ב-30 שניות'))
    check('bidi: אחוז ומספר', vis('חיסכון של 40%') == '40% לש ןוכסיח', vis('חיסכון של 40%'))
    check('bidi: מילה באנגלית בתוך עברית', vis('יאהבו את Pro') == 'Pro תא ובהאי', vis('יאהבו את Pro'))
    check('bidi: סימן קריאה בסוף משפט עברי', vis('הורידו היום!') == '!םויה ודירוה', vis('הורידו היום!'))
    check('bidi: סוגריים במראה', vis('מבצע (רק היום)') == '(םויה קר) עצבמ', vis('מבצע (רק היום)'))
    check('bidi: כתובת אתר בכרטיס', vis('www.example.co.il') == 'www.example.co.il')
    r = align('עשרים וארבע שעות ביממה'.split(), ['24', 'שעות', 'ביממה'])
    check('asr: מספר במילים מול ספרות', r['score'] > 0.95 and not r['missing'], str(r['score']))
    r = align('הורידו את האפליקציה היום'.split(), 'הורידו את האפליקציה'.split())
    check('asr: מילה חסרה בסוף מזוהה', r['missing'] == [3], str(r['missing']))
    # זנב: מוזיקה בלי פייד נכשלת, עם פייד עוברת
    t = np.arange(int(6 * SR)) / SR
    x = 0.3 * np.stack([np.sin(2 * np.pi * 220 * t)] * 2, 1)
    from ee.common import Issues
    plan = {'fps': FPS, 'N': 6 * FPS, 'endcard': None}
    edl = {'loudness': {'lufs': -14, 'peakDb': -1}, 'voice': None, 'music': {'src': 'x'}}
    iss = Issues()
    qc.audio_checks(x, plan, edl, None, iss)
    check('qc: זנב מוזיקה רועש נתפס', 'music_tail' in iss.codes('fail'), ','.join(iss.codes()))
    iss = Issues()
    qc.audio_checks(x * audio.fade_curve(len(x), 2.0)[:, None], plan, edl, None, iss)
    check('qc: זנב עם פייד של 2 שניות עובר', 'music_tail' not in iss.codes(), ','.join(iss.codes()))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--work', default=os.environ.get('EDIT_SELFTEST') or (r'C:\ap-edit\selftest' if os.name == 'nt' else '/tmp/ap-edit-selftest'))
    ap.add_argument('--tour', action='store_true')
    ap.add_argument('--skip-good', action='store_true')
    ap.add_argument('--skip-defects', action='store_true')
    a = ap.parse_args()
    work = os.path.abspath(a.work)
    os.makedirs(work, exist_ok=True)
    os.environ.setdefault('EDIT_CACHE', os.path.join(work, '_cache'))
    unit_checks()
    s, words = sources(work)
    vsec = audio.load(s['voice']).shape[0] / SR
    files = files_map(s)
    summary = {}
    if not a.skip_good:
        edl = good_edl(words, vsec)
        code, rep, out, sec = run_engine(work, 'good', edl, files)
        m = rep.get('measured') or {}
        fails = [i for i in rep.get('issues', []) if i['severity'] == 'fail']
        summary['good'] = {'exit': code, 'sec': round(sec, 1), 'measured': m, 'fails': fails, 'warns': [i['code'] for i in rep.get('issues', []) if i['severity'] == 'warn']}
        check('good: יציאה 0 ודוח ok', code == 0 and rep.get('ok') is True, f'exit {code}; ' + '; '.join(f'{i["code"]}: {i["message"]}' for i in fails[:6]))
        check('good: משך מדויק', abs((m.get('durationSec') or 0) - edl['durationSec']) < 1.5 / FPS, str(m.get('durationSec')))
        check('good: 1080x1920 30fps', (m.get('width'), m.get('height'), m.get('fps')) == (1080, 1920, 30.0), str((m.get('width'), m.get('height'), m.get('fps'))))
        check('good: עוצמה -14 ±0.5', m.get('lufs') is not None and abs(m['lufs'] + 14) <= 0.5, str(m.get('lufs')))
        check('good: שיא אמת עד -1', m.get('truePeak') is not None and m['truePeak'] <= -1.0, str(m.get('truePeak')))
        check('good: זנב מתחת ל-35-', m.get('musicTailDb') is not None and m['musicTailDb'] < -35, str(m.get('musicTailDb')))
        check('good: קריינות תואמת למילים', m.get('voiceMatch') is not None and m['voiceMatch'] >= 0.8, str(m.get('voiceMatch')))
        check('good: בלי שחור וקפיאה', (m.get('blackSec') or 0) < 0.1 and (m.get('frozenSec') or 0) < 0.5, f'{m.get("blackSec")} / {m.get("frozenSec")}')
        kinds = {f['kind'] for f in rep.get('files', [])}
        check('good: כל הקבצים', {'master', 'phone', 'nomusic', 'stems', 'srt', 'sheet', 'variant'} <= kinds, ','.join(sorted(kinds)))
        srt = os.path.join(out, 'final.srt')
        body = open(srt, encoding='utf-8').read() if os.path.isfile(srt) else ''
        check('good: SRT עם הכתוביות', all(c['text'] in body for c in edl['captions']))
        stage = read_json(os.path.join(out, 'stage.json'), {})
        check('good: stage.json סגור', all(stage.get('stages', {}).get(n, {}).get('status') == 'done' for n in ('fetch', 'probe', 'lint', 'proxy', 'render', 'mix', 'mux', 'qc', 'package')))
        look(work, out, edl, rep)
        # המשך: אותה עבודה שוב = בלי רינדור מחדש
        code2, rep2, _, sec2 = run_engine(work, 'good', edl, files)
        check('good: ריצה חוזרת ממשיכה מהשמור', code2 == code and sec2 < max(20.0, sec * 0.5), f'{sec2:.0f}s מול {sec:.0f}s')
        summary['good']['rerunSec'] = round(sec2, 1)
    if not a.skip_defects:
        edl, cut_word = defect_edl(words, vsec)
        code, rep, out, sec = run_engine(work, 'defects', edl, files, preview=True)
        got = {i['code'] for i in rep.get('issues', []) if i['severity'] == 'fail'}
        summary['defects'] = {'exit': code, 'sec': round(sec, 1), 'fails': sorted(got), 'measured': rep.get('measured')}
        check('defects: יציאה 2', code == 2, f'exit {code}')
        for want, what in (('short_shot', 'שוט קצר'), ('frozen_clip', 'קליפ קפוא'), ('duplicate_shot', 'שוט כפול'), ('caption_overflow', 'כתובית שלא נכנסת')):
            check(f'defects: {what} נתפס', want in got, ','.join(sorted(got)))
        check('defects: קריינות חתוכה נתפסת', bool({'voice_cut_not_silent', 'word_cut'} & got), ','.join(sorted(got)))
        check('defects: חסר סוף הקריינות בתמלול', bool({'voice_tail_missing', 'voice_mismatch', 'voice_words_missing'} & got),
              f'voiceMatch {(rep.get("measured") or {}).get("voiceMatch")}')
    if a.tour:
        code, rep, out, sec = run_engine(work, 'tour', tour_edl(words, vsec), files, preview=True)
        summary['tour'] = {'exit': code, 'sec': round(sec, 1), 'fails': [i['code'] for i in rep.get('issues', []) if i['severity'] == 'fail']}
        check('tour: רונדר', code in (0, 2), f'exit {code}')
        d = os.path.join(work, 'look')
        os.makedirs(d, exist_ok=True)
        for f in sorted(os.listdir(os.path.join(out, 'sheets'))) if os.path.isdir(os.path.join(out, 'sheets')) else []:
            if f.startswith('transitions') or f.startswith('text'):
                shutil.copy(os.path.join(out, 'sheets', f), os.path.join(d, 'tour_' + f))
    ok = all(c['ok'] for c in CHECKS)
    write_json(os.path.join(work, 'selftest.json'), {'ok': ok, 'checks': CHECKS, 'summary': summary})
    print(json.dumps({'ok': ok, 'passed': sum(c['ok'] for c in CHECKS), 'total': len(CHECKS)}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
