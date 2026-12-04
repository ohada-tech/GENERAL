# -*- coding: utf-8 -*-
"""
מנוע העריכה: EDL ← סרט גמור, גרסאות, סטמים, SRT, גיליונות ודוח בדיקות.

  python -X utf8 tools/edit-engine/engine.py run --job job.json --out <dir> [--from stage] [--preview]
  python -X utf8 tools/edit-engine/engine.py version

job.json = התשובה של GET /api/edit/next ועוד "files": {"<src>": "<נתיב מקומי>"}.
קוד יציאה: 0 רונדר והבדיקות עברו, 2 רונדר והבדיקות נכשלו (report.json אומר מה), 1 שגיאה, 3 בוטל (קובץ cancel בתיקייה).
כל שלב נרשם ב-stage.json; ריצה חוזרת על אותה תיקייה ממשיכה מאיפה שעצרה (סגמנטים שמורים לפי גיבוב התוכן).
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from ee import VERSION  # noqa: E402
from ee import audio, encode, plan as P, qc, sheets  # noqa: E402
from ee.common import (EXIT_CANCELLED, EXIT_ERROR, EXIT_OK, EXIT_QC, Cancelled, EngineError, Hashes, Issues, Stages, check_cancel,  # noqa: E402
                       code_hash, digest, drain, log, proc_flags, read_json, sha256_file, tool, write_json)
from ee.edl import norm_edl, resolve_src, source_list  # noqa: E402
from ee.lint import lint, lint_words  # noqa: E402
from ee.probe import probe_any  # noqa: E402

CONTRACT_KINDS = ('master', 'phone', 'nomusic', 'stems', 'srt', 'sheet', 'report')
LOCK_STALE_SEC = 600


# ---------- נעילה: שתי ריצות על אותה תיקייה ----------

def pid_alive(pid):
    """האם התהליך עדיין חי (תהליך שקרס משאיר נעילה; לא מחכים לה 10 דקות)"""
    if pid <= 0:
        return True
    if pid == os.getpid():
        return True
    if os.name == 'nt':
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x1000, False, pid)
        if not h:
            return ctypes.GetLastError() == 5  # אין הרשאה = קיים
        try:
            code = ctypes.c_ulong()
            return bool(k.GetExitCodeProcess(h, ctypes.byref(code))) and code.value == 259
        finally:
            k.CloseHandle(h)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


class Lock:
    """קובץ .lock עם pid; נעילה שלא עודכנה 10 דקות נחשבת יתומה (תהליך שמת)"""

    def __init__(self, out):
        self.path = os.path.join(out, '.lock')
        self.stop = threading.Event()
        for _ in range(2):
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, str(os.getpid()).encode())
                os.close(fd)
                break
            except FileExistsError:
                try:
                    age = time.time() - os.path.getmtime(self.path)
                    with open(self.path, 'rb') as f:
                        pid = int((f.read().decode('ascii', 'replace').strip() or '0').split()[0])
                except (OSError, ValueError, IndexError):
                    age, pid = 0, 0
                if age < LOCK_STALE_SEC and pid_alive(pid):
                    raise EngineError('ריצה אחרת של המנוע עובדת כבר על התיקייה הזו')
                try:
                    os.remove(self.path)
                except OSError:
                    pass
        else:
            raise EngineError('לא הצלחתי לנעול את תיקיית הריצה')
        self.t = threading.Thread(target=self._touch, daemon=True)
        self.t.start()

    def _touch(self):
        while not self.stop.wait(30):
            try:
                os.utime(self.path)
            except OSError:
                pass

    def release(self):
        self.stop.set()
        try:
            os.remove(self.path)
        except OSError:
            pass


# ---------- רינדור סגמנטים ----------

def jobs_for(W, H):
    env = os.environ.get('EDIT_JOBS', '')
    if env.isdigit() and int(env) > 0:
        return int(env)
    cpu = os.cpu_count() or 4
    per = 1 if W * H <= 1920 * 1088 else 3  # 4K לוקח בערך פי 3 זיכרון
    return max(1, min(6, cpu // 3, 8 // per))


def render_segments(plan, plan_path, cache, out, st, frac=(0.0, 1.0)):
    """כל סגמנט שאין לו קובץ שמור מרונדר בתהליך נפרד. מחזיר [{'id','path','n'}] לפי הסדר"""
    seg_dir = os.path.join(cache, 'seg')
    os.makedirs(seg_dir, exist_ok=True)
    todo, out_list = [], []
    for s in plan['segments']:
        p = os.path.join(seg_dir, s['key'] + '.mkv')
        out_list.append({'id': s['id'], 'path': p, 'n': s['f1'] - s['f0']})
        if not (os.path.isfile(p) and os.path.getsize(p) > 0):
            todo.append((s, p))
    total = sum(s['f1'] - s['f0'] for s, _ in todo) or 1
    done = {}
    procs = set()
    lock = threading.Lock()
    env = {**os.environ, 'PYTHONPATH': HERE + os.pathsep + os.environ.get('PYTHONPATH', ''), 'PYTHONIOENCODING': 'utf-8'}

    def one(item):
        s, p = item
        check_cancel(out)
        pr = subprocess.Popen([sys.executable, '-X', 'utf8', '-m', 'ee.compose', plan_path, str(s['id']), p], cwd=HERE, env=env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **proc_flags())
        with lock:
            procs.add(pr)
        err = drain(pr.stderr)
        for line in iter(pr.stdout.readline, b''):
            t = line.strip()
            if t[:1] == b'f' and t[1:].isdigit():
                with lock:
                    done[s['id']] = int(t[1:])
                    st.progress(frac[0] + (frac[1] - frac[0]) * sum(done.values()) / total)
        code = pr.wait()
        with lock:
            procs.discard(pr)
        if code != 0:
            check_cancel(out)
            raise EngineError(f'רינדור סגמנט {s["id"]} נכשל: ' + err().strip()[-400:])
        with lock:
            done[s['id']] = s['f1'] - s['f0']

    if todo:
        log(f'render {plan["ident"]}: {len(todo)}/{len(plan["segments"])} segments, {total} frames')
        stop = threading.Event()

        def watch():
            while not stop.wait(0.5):
                if os.path.exists(os.path.join(out, 'cancel')):
                    with lock:
                        for pr in list(procs):
                            pr.kill()
                    return

        w = threading.Thread(target=watch, daemon=True)
        w.start()
        try:
            with ThreadPoolExecutor(jobs_for(plan['W'], plan['H'])) as ex:
                for f in [ex.submit(one, it) for it in todo]:
                    f.result()
        finally:
            stop.set()
            with lock:
                for pr in list(procs):
                    pr.kill()
    return out_list


# ---------- עבודה ----------

def file_sig(edl, files):
    """חתימה זולה של הקבצים (גודל + זמן): קובץ שהוחלף באותו שם מבטל את ההמשך"""
    sig = {}
    for src, _, _ in source_list(edl):
        p = resolve_src(src, files)
        try:
            st = os.stat(p)
            sig[src] = [st.st_size, st.st_mtime_ns]
        except (OSError, TypeError):
            sig[src] = None
    return sig


def fetch(edl, files, cache, issues):
    """כל מקור ← נתיב + sha256. מקור חובה שחסר עוצר; מועמדת מוזיקה שחסרה רק מדווחת"""
    hs = Hashes(cache)
    media = {}
    missing = []
    for src, kind, role in source_list(edl):
        p = resolve_src(src, files)
        if not p or not os.path.isfile(p) or os.path.getsize(p) == 0:
            if role == 'candidate':
                issues.warn('candidate_missing', f'מועמדת מוזיקה חסרה ({src})', level='music')
                continue
            missing.append(src)
            continue
        media[src] = {'path': p, 'sha': hs.get(p), 'kind': kind, 'role': role}
    if missing:
        raise EngineError('חסרים קבצים לעריכה: ' + ', '.join(missing[:8]))
    return media


def probe_all(media, cache, edl, issues):
    with ThreadPoolExecutor(4) as ex:
        res = dict(zip(media, ex.map(lambda m: probe_any(m['path'], m['sha'], os.path.join(cache)), media.values())))
    for src, pr in res.items():
        media[src]['probe'] = pr
    for c in edl['clips']:
        pr = media[c['src']]['probe']
        if c['kind'] == 'still':
            if pr['kind'] != 'image' and not pr.get('video'):
                raise EngineError(f'שוט {c["shotNumber"]}: הקובץ אינו תמונה או וידאו')
        elif not pr.get('video'):
            raise EngineError(f'שוט {c["shotNumber"]}: בקובץ אין וידאו ({os.path.basename(media[c["src"]]["path"])})')
    for role, obj in (('voice', edl['voice']), ('music', edl['music'])):
        if obj and not media[obj['src']]['probe'].get('audio'):
            raise EngineError(('בקובץ הקריינות' if role == 'voice' else 'בקובץ המוזיקה') + ' אין סאונד')
    if edl['voice'] and edl['voice']['durationSec'] is None:
        edl['voice']['durationSec'] = media[edl['voice']['src']]['probe']['audio']['sec'] or None
    return media


def file_entry(out, kind, path):
    return {'kind': kind, 'path': os.path.relpath(path, out).replace('\\', '/'), 'bytes': os.path.getsize(path), 'sha256': sha256_file(path)}


def clean_issue(i):
    return {k: i[k] for k in ('code', 'severity', 'message', 'atSec', 'shotNumber', 'level') if k in i}


def preflight():
    """בדיקת סביבה לפני עבודה: Pillow ישן (9.x) על Python 3.12 קורס בקוד נייטיב על כל אות לא-ASCII,
    ולכן עוצרים מראש עם הודעה ברורה במקום קריסה שקטה באמצע שלב proxy"""
    import PIL
    try:
        major = int(PIL.__version__.split('.')[0])
    except ValueError:
        major = 0
    if major < 10:
        raise EngineError(f'Pillow {PIL.__version__} ישן מדי למנוע (נדרש 10 ומעלה): בגרסה הזו טקסט בעברית קורס. יש להריץ על מחשב הרינדור או לעדכן Pillow')


def run_job(job, out, restart=None, preview=False):
    t0 = time.time()
    out = os.path.abspath(out)
    os.makedirs(out, exist_ok=True)
    lock = Lock(out)
    st = None
    try:
        try:
            os.remove(os.path.join(out, 'cancel'))
        except OSError:
            pass
        preflight()
        edl = norm_edl((job or {}).get('edl'))
        files = (job or {}).get('files') or {}
        cache = os.environ.get('EDIT_CACHE') or os.path.join(os.path.dirname(out), '_cache')
        os.makedirs(cache, exist_ok=True)
        work = os.path.join(out, 'work')
        os.makedirs(work, exist_ok=True)
        mods = [f[:-3] for f in os.listdir(os.path.join(HERE, 'ee')) if f.endswith('.py')]
        jh = digest({'engine': VERSION, 'code': code_hash(*mods), 'edl': edl, 'files': file_sig(edl, files), 'preview': bool(preview)})
        st = Stages(out, jh, restart)
        issues = Issues()
        fps = edl['fps']

        # fetch
        st.start('fetch', 'בדיקת קבצים')
        media = fetch(edl, files, cache, issues)
        st.done('fetch', sources=len(media))
        check_cancel(out)

        # probe
        st.start('probe', 'בדיקת מקורות')
        media = probe_all(media, cache, edl, issues)
        st.done('probe')
        check_cancel(out)

        # lint
        st.start('lint', 'בדיקות לפני רינדור')
        clips, N = P.build_clips(edl, media)
        if not clips:
            raise EngineError('אין שוטים שנכנסים לסרט')
        windows = P.build_windows(edl, clips, issues)
        lint(edl, clips, windows, N, media, issues)
        st.done('lint', fails=issues.codes('fail'))
        check_cancel(out)

        # proxy: ניתוח, צבע, בדיקות מקור
        st.start('proxy', 'ניתוח שוטים')
        with ThreadPoolExecutor(int(os.environ.get("EDIT_ANALYZE_THREADS") or min(6, os.cpu_count() or 2))) as pool:
            ans = P.analyze_clips(clips, windows, fps, cache, pool, on=st.progress)
        P.describe_modes(clips)
        _, curve = P.grade_clips(edl, clips, ans, issues)
        P.source_resolution(clips, windows, edl['width'], edl['height'], issues)
        qc.source_checks(clips, ans, fps, issues)
        plans = [P.base_plan(edl, media, clips, windows, N, ans, curve, work, issues, edl['width'], edl['height'], 'main')]
        if not preview:
            for v in edl['variants']:
                if (v['width'], v['height']) != (edl['width'], edl['height']):
                    plans.append(P.base_plan(edl, media, clips, windows, N, ans, curve, work, issues, v['width'], v['height'], 'v_' + v['id']))
            if '4k' in edl['exports'] and edl['width'] * edl['height'] < 3000 * 2000:
                plans.append(P.base_plan(edl, media, clips, windows, N, ans, curve, work, issues, edl['width'] * 2, edl['height'] * 2, '4k', report=False))
        for pl in plans:
            pl['path'] = os.path.join(work, f'plan_{pl["ident"]}.json')
            write_json(pl['path'], {k: v for k, v in pl.items() if k != 'path'}, indent=None)
        st.done('proxy', plans=[p['ident'] for p in plans])
        check_cancel(out)

        # render
        st.start('render', 'רינדור תמונה')
        segs = {}
        k = len(plans)
        for j, pl in enumerate(plans):
            segs[pl['ident']] = render_segments(pl, pl['path'], cache, out, st, (j / k, (j + 1) / k))
        st.done('render', segments=sum(len(v) for v in segs.values()))
        check_cancel(out)

        # mix
        st.start('mix', 'מיקס סאונד')
        want_c = 'stems' in edl['exports'] and not preview
        mx = audio.mix(edl, clips, windows, media, N, fps, issues, want_candidates=want_c)
        aac = os.path.join(work, 'mix.m4a')
        stems, mixed, minfo = audio.finish(mx, edl['loudness'], aac)
        lint_words(edl, mx['words'], clips, N / fps, issues)
        extra_audio = {}
        if 'nomusic' in edl['exports'] and not preview and 'music' in stems:
            nm = sum(v for kk, v in stems.items() if kk != 'music')
            extra_audio['nomusic'] = os.path.join(work, 'nomusic.m4a')
            audio.ffmpeg(['-f', 'f32le', '-ar', str(audio.SR), '-ac', '2', '-i', '-', '-c:a', 'aac', '-b:a', '320k', extra_audio['nomusic']], 'קידוד AAC', input=nm.astype('<f4').tobytes())
        stem_files = []
        if want_c:
            sd = os.path.join(out, 'stems')
            os.makedirs(sd, exist_ok=True)
            for name, x in stems.items():
                if name == 'silence':
                    continue
                p = os.path.join(sd, f'{name}.wav')
                audio.write_wav(p, x)
                stem_files.append(p)
            g = 10 ** (minfo.get('gainDb', 0.0) / 20)
            for label, x in mx['cands']:
                p = os.path.join(sd, f'music_{"".join(ch for ch in label if ch.isalnum())[:12] or "alt"}.wav')
                audio.write_wav(p, x * (mx['fades']['music'] * g)[:, None] if 'music' in mx['fades'] else x * g)
                stem_files.append(p)
        st.done('mix', lufs=round(minfo['lufs'], 2), truePeak=round(minfo['truePeak'], 2), aacTruePeak=minfo.get('aacTruePeak'), gainDb=minfo.get('gainDb'), reductionDb=minfo.get('reductionDb'))
        check_cancel(out)

        # mux
        final = os.path.join(out, 'final.mp4')
        outputs = {'master': final}
        main = plans[0]
        W, H = main['W'], main['H']
        sec = N / fps
        if not preview:
            if 'phone' in edl['exports']:
                outputs['phone'] = os.path.join(out, 'phone.mp4')
            if 'nomusic' in extra_audio:
                outputs['nomusic'] = os.path.join(out, 'nomusic.mp4')
            for pl in plans[1:]:
                outputs[pl['ident']] = os.path.join(out, 'final_4k.mp4' if pl['ident'] == '4k' else f'final_{pl["ident"][2:]}.mp4')
        have = all(os.path.isfile(p) for p in outputs.values())
        if st.is_done('mux') and have:
            log('[mux] כבר קיים')
        else:
            st.start('mux', 'קידוד')
            steps = [('master', main)] + [(k2, None) for k2 in ('phone', 'nomusic') if k2 in outputs] + [(pl['ident'], pl) for pl in plans[1:]]
            vid = os.path.join(work, 'video_master.mp4')
            for j, (name, pl) in enumerate(steps):
                on = (lambda p, j=j: st.progress((j + p) / len(steps)))
                if name == 'master':
                    if preview:
                        encode.one_pass(segs['main'], W, H, fps, vid, out, 20, 'veryfast', on)
                    else:
                        encode.one_pass(segs['main'], W, H, fps, vid, out, 16, 'slow', on)
                    encode.mux(vid, aac, final, sec)
                elif name == 'phone':
                    v2 = os.path.join(work, 'video_phone.mp4')
                    encode.one_pass(segs['main'], W, H, fps, v2, out, 21, 'medium', on, extra=('-maxrate', '7M', '-bufsize', '14M'))
                    a2 = os.path.join(work, 'phone.m4a')
                    audio.ffmpeg(['-i', aac, '-c:a', 'aac', '-b:a', '192k', a2], 'קידוד AAC')
                    encode.mux(v2, a2, outputs['phone'], sec)
                elif name == 'nomusic':
                    encode.mux(vid, extra_audio['nomusic'], outputs['nomusic'], sec)
                else:
                    v3 = os.path.join(work, f'video_{name}.mp4')
                    if name == '4k':
                        encode.one_pass(segs[name], pl['W'], pl['H'], fps, v3, out, 17, 'medium', on, extra=('-maxrate', '26M', '-bufsize', '52M'))
                    else:
                        encode.one_pass(segs[name], pl['W'], pl['H'], fps, v3, out, 16, 'slow', on)
                    encode.mux(v3, aac, outputs[name], sec)
                check_cancel(out)
            for f in os.listdir(work):
                if f.startswith('video_'):
                    try:
                        os.remove(os.path.join(work, f))
                    except OSError:
                        pass
            st.done('mux', files=list(outputs))
        check_cancel(out)

        # qc
        qd = st.data('qc')
        if st.is_done('qc') and qd.get('measured') and os.path.isdir(os.path.join(out, 'sheets')):
            for i in qd.get('issues', []):
                issues.add(i['code'], i['severity'], i['message'], at=i.get('atSec'), shot=i.get('shotNumber'), level=i.get('level', 'edit'))
            measured = qd['measured']
        else:
            st.start('qc', 'בדיקות')
            before = len(issues.items)
            small = sheets.decode_small(final, W, H)
            st.progress(0.2)
            measured = qc.run_qc(final, main, edl, mx, small, issues)
            st.progress(0.8)
            sd = os.path.join(out, 'sheets')
            shutil.rmtree(sd, ignore_errors=True)
            sheets.make_all(small, main, sd)
            for pl in plans[1:]:
                if pl['ident'].startswith('v_'):
                    sm = sheets.decode_small(outputs[pl['ident']], pl['W'], pl['H'])
                    qc.stream_checks(outputs[pl['ident']], pl, len(sm), issues)
                    sheets.grid([(sm[f], f'{pl["ident"][2:]} {f / fps:.1f}', (190, 190, 196)) for f in range(0, len(sm), max(1, fps))], 6, os.path.join(sd, f'variant_{pl["ident"][2:]}.jpg'))
            st.done('qc', measured=measured, issues=issues.items[before:])

        # package
        st.start('package', 'אריזה')
        srt = os.path.join(out, 'final.srt')
        encode.write_srt(srt, encode.srt_lines(edl, mx['words']))
        files_out = [file_entry(out, 'master', final), file_entry(out, 'srt', srt)]
        for name in ('phone', 'nomusic'):
            if name in outputs:
                files_out.append(file_entry(out, name, outputs[name]))
        for pl in plans[1:]:
            files_out.append(file_entry(out, '4k' if pl['ident'] == '4k' else 'variant', outputs[pl['ident']]))
        for p in stem_files:
            files_out.append(file_entry(out, 'stems', p))
        sd = os.path.join(out, 'sheets')
        for f in sorted(os.listdir(sd)) if os.path.isdir(sd) else []:
            files_out.append(file_entry(out, 'sheet', os.path.join(sd, f)))
        for x in edl['exports']:
            if x == 'capcut':
                issues.warn('export_unsupported', 'ייצוא לפרויקט CapCut עדיין לא נתמך במנוע; השכבות (סטמים ו-SRT) מצורפות')
        report = {
            'ok': issues.ok, 'issues': [clean_issue(i) for i in issues.sorted()], 'measured': measured, 'files': files_out,
            'engine': VERSION, 'jobHash': jh, 'preview': bool(preview), 'elapsedSec': round(time.time() - t0, 1),
            'shots': qc.shot_lengths(main), 'mix': {k: v for k, v in minfo.items() if isinstance(v, (int, float, bool))},
            'run': {k: (job.get('run') or {}).get(k) for k in ('id', 'projectId', 'round', 'edlHash', 'attempt')},
        }
        rp = os.path.join(out, 'report.json')
        write_json(rp, report)
        st.done('package', ok=report['ok'], fails=len([i for i in report['issues'] if i['severity'] == 'fail']))
        st.finish('הסתיים' if report['ok'] else 'הסתיים עם ממצאים')
        log(f'done in {time.time() - t0:.0f}s ok={report["ok"]} fails={[i["code"] for i in report["issues"] if i["severity"] == "fail"]}')
        return EXIT_OK if report['ok'] else EXIT_QC
    except Cancelled:
        if st:
            st.finish('בוטל', 'בוטל')
        return EXIT_CANCELLED
    except EngineError as e:
        if st:
            st.finish('נכשל', str(e))
        write_error(out, str(e))
        log('error:', e)
        return EXIT_ERROR
    except Exception as e:  # כל תקלה אחרת: מדווחים בעברית עם הסוף של ה-traceback
        import traceback
        tb = traceback.format_exc()
        log(tb)
        msg = f'שגיאה פנימית במנוע: {type(e).__name__}: {str(e)[:300]}'
        if st:
            st.finish('נכשל', msg)
        write_error(out, msg, tb[-1500:])
        return EXIT_ERROR
    finally:
        lock.release()


def run_status(run):
    """מצב ריצה לעובד (גם דרך ssh בפקודה אחת): קוד יציאה אם הסתיימה, האם המנוע חי, ושלב/התקדמות מ-stage.json"""
    out = os.path.join(run, 'out')
    ex = None
    try:
        with open(os.path.join(run, 'exit.txt'), encoding='ascii', errors='replace') as f:
            ex = int(f.read().strip() or '1')
    except (OSError, ValueError):
        ex = None
    alive = False
    lp = os.path.join(out, '.lock')
    try:
        age = time.time() - os.path.getmtime(lp)
        with open(lp, 'rb') as f:
            pid = int((f.read().decode('ascii', 'replace').strip() or '0').split()[0])
        alive = age < 120 and pid_alive(pid)
    except (OSError, ValueError, IndexError):
        alive = False
    sj = read_json(os.path.join(out, 'stage.json'), None) or {}
    return {'exit': ex, 'running': alive, 'stage': sj.get('stage'), 'progress': sj.get('progress'), 'note': sj.get('note'),
            'started': os.path.exists(os.path.join(run, 'started.txt'))}


def write_error(out, msg, tb=''):
    """report.json גם כשנכשל: העובד שולח את ההודעה לשרת"""
    try:
        write_json(os.path.join(out, 'report.json'), {'ok': False, 'error': msg, 'trace': tb, 'issues': [{'code': 'engine_error', 'severity': 'fail', 'message': msg, 'level': 'edit'}],
                                                      'measured': {}, 'files': [], 'engine': VERSION})
    except OSError:
        pass


def main(argv=None):
    ap = argparse.ArgumentParser(prog='engine.py', description='מנוע העריכה')
    sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('run')
    r.add_argument('--job', required=True)
    r.add_argument('--out', required=True)
    r.add_argument('--from', dest='frm', default=None, choices=Stages.NAMES)
    r.add_argument('--preview', action='store_true')
    sub.add_parser('version')
    s = sub.add_parser('status')
    s.add_argument('--run', required=True)
    sub.add_parser('check')
    a = ap.parse_args(argv)
    if a.cmd == 'version':
        print(VERSION)
        return EXIT_OK
    if a.cmd == 'check':  # העובד בודק לפני שהוא לוקח ריצה למחשב הזה
        try:
            preflight()
            for t in ('ffmpeg', 'ffprobe'):
                tool(t)
            print(json.dumps({'ok': True, 'engine': VERSION}))
            return EXIT_OK
        except Exception as e:  # noqa: BLE001
            print(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))
            return EXIT_ERROR
    if a.cmd == 'status':
        print(json.dumps(run_status(a.run), ensure_ascii=False))
        return EXIT_OK
    job = read_json(a.job, None)
    if not isinstance(job, dict):
        log('job.json לא נקרא')
        return EXIT_ERROR
    try:
        return run_job(job, a.out, a.frm, a.preview)
    except EngineError as e:  # נעילה
        log('error:', e)
        return EXIT_ERROR


if __name__ == '__main__':
    sys.exit(main())

