# -*- coding: utf-8 -*-
"""
קידוד סופי: הסגמנטים ללא אובדן מפוענחים ברצף לתוך מקודד אחד (אף פעם לא concat -c copy), שני מעברים, רק וידאו וסאונד,
בלי chapters, נתונים ומטא. העותק לטלפון נעשה מאותו מקור ולא מהמאסטר. כתוביות SRT.
"""
import os
import subprocess

from .common import EngineError, check_cancel, drain, ffmpeg, ffprobe_json, proc_flags, tool, write_atomic

COLOR = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv']


def feed(segments, W, H, fps, args, out_dir, on=None):
    """מזרים את כל הסגמנטים כ-yuv420p גולמי לתהליך ffmpeg אחד; סופר פריימים"""
    size = W * H * 3 // 2
    enc = subprocess.Popen([tool('ffmpeg'), '-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
                            '-s', f'{W}x{H}', '-r', str(fps), '-i', '-', *args], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, **proc_flags())
    err = drain(enc.stderr)
    total = sum(s['n'] for s in segments)
    done = 0
    try:
        for s in segments:
            check_cancel(out_dir)
            dec = subprocess.Popen([tool('ffmpeg'), '-hide_banner', '-nostdin', '-v', 'error', '-i', s['path'], '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=1 << 22, **proc_flags())
            got = 0
            buf = memoryview(bytearray(size))
            while True:
                have = 0
                while have < size:
                    n = dec.stdout.readinto(buf[have:])
                    if not n:
                        break
                    have += n
                if have < size:
                    break
                enc.stdin.write(buf)
                got += 1
                done += 1
                if on and done % 30 == 0:
                    on(done / total)
            dec.stdout.close()
            dec.wait(30)
            if got != s['n']:
                raise EngineError(f'בסגמנט {s["id"]} יש {got} פריימים במקום {s["n"]}')
        enc.stdin.close()
        if enc.wait(1800) != 0:
            raise EngineError('הקידוד הסופי נכשל: ' + err().strip()[-300:])
    except BaseException as e:
        if enc.poll() is None:
            enc.kill()
        if isinstance(e, (BrokenPipeError, OSError)) and not isinstance(e, EngineError):
            raise EngineError('הקידוד הסופי נכשל: ' + err().strip()[-300:])
        raise
    return done


def scaled_rate(W, H, fps, base):
    """קצב סיביות לפי מספר הפיקסלים ביחס ל-1080x1920 ב-30"""
    k = (W * H * fps) / (1080 * 1920 * 30)
    return max(0.35, min(2.0, k ** 0.75)) * base


def two_pass(segments, W, H, fps, out, out_dir, mbps, maxrate, preset='slow', on=None, extra=()):
    """וידאו בלבד בשני מעברים, ל-out"""
    log_ = os.path.join(out_dir, f'pass_{os.path.basename(out)}')
    common = ['-an', '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-b:v', f'{mbps:.2f}M', '-maxrate', f'{maxrate:.2f}M', '-bufsize', f'{maxrate * 2:.2f}M',
              '-g', str(fps * 2), '-bf', '3', '-passlogfile', log_, *COLOR, *extra]
    feed(segments, W, H, fps, [*common, '-preset', 'medium' if preset == 'slow' else preset, '-pass', '1', '-f', 'null', os.devnull], out_dir, (lambda p: on(p * 0.4)) if on else None)
    feed(segments, W, H, fps, [*common, '-preset', preset, '-pass', '2', '-movflags', '+faststart', out], out_dir, (lambda p: on(0.4 + p * 0.6)) if on else None)
    for s in ('-0.log', '-0.log.mbtree'):
        try:
            os.remove(log_ + s)
        except OSError:
            pass


def one_pass(segments, W, H, fps, out, out_dir, crf, preset, on=None, extra=()):
    feed(segments, W, H, fps, ['-an', '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-crf', str(crf), '-preset', preset, '-g', str(fps * 2), *extra, *COLOR,
                               '-movflags', '+faststart', out], out_dir, on)


def mux(video, audio, out, sec):
    """וידאו + סאונד בלי קידוד חוזר; רק שני זרמים, בלי chapters / מטא / נתונים"""
    tmp = out + '.tmp.mp4'
    ffmpeg(['-i', video, '-i', audio, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-dn', '-sn', '-map_chapters', '-1', '-map_metadata', '-1', '-t', f'{sec:.6f}',
            '-movflags', '+faststart', tmp], 'חיבור וידאו וסאונד')
    os.replace(tmp, out)


def encode_aac(wav, out, bitrate):
    ffmpeg(['-i', wav, '-c:a', 'aac', '-b:a', bitrate, '-movflags', '+faststart', out], 'קידוד AAC')


# ---------- SRT ----------

def stamp(t):
    ms = int(round(max(0.0, t) * 1000))
    return f'{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}'


def srt_lines(edl, words):
    """כתוביות ל-SRT: אלה של ה-EDL, ואם אין — מהמילים, בקבוצות קצרות שנשברות בפיסוק ובהפסקות"""
    dur = edl['durationSec']
    if edl['captions']:
        return [(c['start'], min(c['end'], dur), c['text']) for c in edl['captions'] if c['end'] > c['start'] and c['start'] < dur]
    out, cur = [], []
    top = max(3, edl['captionStyle']['maxWords'])
    ws = [w for w in words if w['start'] >= 0]
    for i, w in enumerate(ws):
        cur.append(w)
        nxt = ws[i + 1] if i + 1 < len(ws) else None
        gap = nxt['start'] - w['end'] if nxt else 9
        end = w['text'].rstrip()[-1:] in '.!?…' or (w['text'].rstrip()[-1:] in ',;:' and len(cur) >= 2)
        if nxt is None or end or gap > 0.35 or len(cur) >= top or len(' '.join(x['text'] for x in cur)) > 30:
            out.append((cur[0]['start'], cur[-1]['end'], ' '.join(x['text'] for x in cur)))
            cur = []
    # בלי רווחים בזמן דיבור: כתובית נמשכת עד הבאה כשהפער קטן
    for i in range(len(out) - 1):
        if 0 < out[i + 1][0] - out[i][1] < 0.5:
            out[i] = (out[i][0], out[i + 1][0], out[i][2])
    return out


def write_srt(path, lines):
    body = []
    for i, (a, b, t) in enumerate(lines, 1):
        body.append(f'{i}\n{stamp(a)} --> {stamp(max(b, a + 0.2))}\n{t.strip()}\n')
    write_atomic(path, '\n'.join(body))


def media_summary(path):
    j = ffprobe_json(path, '-show_streams', '-show_format', '-show_chapters')
    v = [s for s in j.get('streams', []) if s.get('codec_type') == 'video']
    a = [s for s in j.get('streams', []) if s.get('codec_type') == 'audio']
    rest = [s for s in j.get('streams', []) if s.get('codec_type') not in ('video', 'audio')]
    return {'video': v, 'audio': a, 'other': rest, 'chapters': j.get('chapters') or [], 'format': j.get('format') or {}}
