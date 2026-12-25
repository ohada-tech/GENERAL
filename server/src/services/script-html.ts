/**
 * תסריט כדף לצפייה בדפדפן ולשמירה כ-PDF: אותו תוכן ומיתוג כמו קובץ ה-Word, בלי מידע פנימי.
 * נפתח בכל מחשב וטלפון; "שמור כ-PDF" משתמש בהדפסה של הדפדפן (A4, בלי סרגל הכלים).
 */
import { HTML_ICON } from './html-icons.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeTiming, hookOptions, isEnglishScript, sectionNumber, STORY_ROLE_LABELS, STORY_ROLE_LABELS_EN, type ScriptVersion } from '@apos/shared';
import { REPO_ROOT } from '../config.js';
import type { BrandImage } from './branding.js';
import { EDIT_CSS, editParts } from './script-html-edit.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const lines = (s: string) => (s.trim() ? esc(s).replace(/\r?\n/g, '<br>') : '—');
const dataUri = (img: { type: string; data: Buffer }) => `data:image/${img.type === 'jpg' ? 'jpeg' : img.type};base64,${img.data.toString('base64')}`;

function studioLogo() {
  const p = path.join(REPO_ROOT, 'web', 'public', 'icons', 'icon-192.png');
  return fs.existsSync(p) ? dataUri({ type: 'png', data: fs.readFileSync(p) }) : null;
}

const fmtDate = (iso: string, en = false) => new Date(iso).toLocaleDateString(en ? 'en-GB' : 'he-IL', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jerusalem' });

export function scriptHtml(input: {
  version: ScriptVersion;
  projectName: string;
  clientName: string;
  language: string;
  targetSec: number | null;
  brand?: 'genesis' | 'studio';
  genesisLogo?: BrandImage | null;
  ownerName?: string;
  /** נפתח מקישור ששלחו ללקוח: סרגל השמירה בשפת התסריט */
  forClient?: boolean;
  /** הלקוח יכול לערוך את הנוסח בדף ולשלוח (רק מקישור אמיתי) */
  editable?: boolean;
  /** מספר הגרסה שהלקוח רואה (1, 2…) במקום המספור הפנימי של המערכת */
  versionLabel?: string;
}): string {
  const { version: v } = input;
  const shownLabel = input.versionLabel ?? `v${v.label}`;
  const c = v.content;
  const timing = computeTiming(c, input.language, input.targetSec);
  const total = timing.totalSec || timing.narrationSec;
  const genesis = input.brand === 'genesis';
  // תסריט באנגלית: הדף כולו משמאל לימין עם תוויות באנגלית (מה שהלקוח רואה ושומר כ-PDF)
  const en = isEnglishScript(c);
  const L = en
    ? { project: 'Project', client: 'Client', version: 'Version', date: 'Date', length: 'Est. length', seconds: 'seconds', head: ['#', 'Narration', 'On-screen text', 'Visual', 'Sec'], approval: 'Client notes &amp; approval', notes: 'Notes', name: 'Name', approved: 'Approved', changes: 'Changes needed', script: 'Script' }
    : { project: 'פרויקט', client: 'לקוח', version: 'גרסה', date: 'תאריך', length: 'אורך משוער', seconds: 'שניות', head: ['#', 'קריינות', 'טקסט על המסך', 'מה רואים', 'שניות'], approval: 'הערות ואישור הלקוח', notes: 'הערות', name: 'שם', approved: 'מאושר', changes: 'נדרשים שינויים', script: 'תסריט' };
  const roles = en ? STORY_ROLE_LABELS_EN : STORY_ROLE_LABELS;
  const showProject = !en || !/[\u0590-\u05FF]/.test(input.projectName);
  const dirAttr = en ? 'ltr' : 'rtl';
  const docTitle = `${input.projectName} - ${L.script} ${input.versionLabel ? `${L.version} ${shownLabel}` : shownLabel}`;

  // המפתח לטיוטה בדפדפן של הלקוח: תוכן אחר = טיוטה אחרת
  const edit = input.editable ? editParts(en, crypto.createHash('sha1').update(JSON.stringify(c.scenes)).digest('hex').slice(0, 12)) : null;
  const cell = (i: number, f: 'narration' | 'onScreenText' | 'visualAction', label: string, prefix = '') =>
    edit ? ` data-i="${i}" data-id="${esc(c.scenes[i].id)}" data-f="${f}" data-label="${esc(label)}" data-o="${esc(c.scenes[i][f].slice(prefix.length))}"${prefix ? ` data-p="${esc(prefix)}"` : ''}` : '';

  const brandBlock = genesis
    ? `<div class="band">${input.genesisLogo ? `<img src="${dataUri(input.genesisLogo)}" alt="Genesis">` : '<span class="band-word">GENESIS</span>'}</div>
       <div class="maker">${esc(input.ownerName || 'Ohad Alfi')}</div>`
    : `${studioLogo() ? `<img class="studio-logo" src="${studioLogo()}" alt="">` : ''}<div class="maker">Ohad Alfi · AI Production Studio</div>`;

  // כמה הוקים לבחירה: אזור נפרד מעל הטבלה, כרטיס לכל אפשרות
  const options = hookOptions(c);
  const optSec = options[0]?.scene.estDurationSec;
  const T = en
    ? { title: `First, choose an opening: ${options.length} options`, sub: `Alternatives for the same${optSec ? ` ${optSec}-second` : ''} opening. Only one goes into the video.`, option: 'Option', rest: 'The rest of the script', restSub: 'The same with every opening.' }
    : { title: `קודם בוחרים פתיחה: ${options.length} אפשרויות`, sub: `אלה חלופות לאותה פתיחה${optSec ? ` של ${optSec} שניות` : ''}. רק אחת מהן תיכנס לסרטון.`, option: 'אפשרות', rest: 'המשך התסריט', restSub: 'זהה בכל אחת מהפתיחות.' };
  const hooksBlock = options.length
    ? `<section class="hooks">
      <h2>${T.title}</h2><p class="sub">${T.sub}</p>
      <div class="cards" style="grid-template-columns:repeat(${options.length},1fr)">${options
        .map(
          (o) => `<article><header><span>${T.option} ${o.n}</span><b dir="auto">${esc(o.name)}</b></header>
        <small>${L.head[1]}</small><p class="say" dir="auto"${cell(o.index, 'narration', L.head[1], o.prefix)}>${lines(o.narration)}</p>
        <small>${L.head[3]}</small><p class="see" dir="auto"${cell(o.index, 'visualAction', L.head[3])}>${lines(o.scene.visualAction)}</p></article>`,
        )
        .join('')}</div>
    </section>
    <h2 class="rest">${T.rest}</h2><p class="sub">${T.restSub}</p>`
    : '';

  const rows = c.scenes
    .slice(options.length)
    .map(
      (s, i) => `<tr>
        <td class="n"><b>${sectionNumber(options, i + options.length)}</b><span>${esc(roles[s.storyRole] ?? '')}</span></td>
        <td dir="auto" class="vo"${cell(i + options.length, 'narration', L.head[1])}>${lines(s.narration)}</td>
        <td dir="auto" class="ost"${cell(i + options.length, 'onScreenText', L.head[2])}>${lines(s.onScreenText)}</td>
        <td dir="auto" class="vis"${cell(i + options.length, 'visualAction', L.head[3])}>${lines(s.visualAction)}</td>
        <td class="dur">${s.estDurationSec || '—'}</td>
      </tr>`,
    )
    .join('');

  return `<!doctype html>
<html lang="${en ? 'en' : 'he'}" dir="${dirAttr}">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(docTitle)}</title>
<style>
  :root { --ink: #1a1a1f; --muted: #6b6b78; --accent: #7a5cfa; --head: #f1eeff; --line: #d9d6e6; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #ecebf1; color: var(--ink); font-family: Arial, 'Assistant', sans-serif; font-size: 14px; line-height: 1.5; }
  .bar { position: sticky; top: 0; z-index: 2; display: flex; gap: 10px; align-items: center; justify-content: center; flex-wrap: wrap; padding: 10px 16px; background: #141418; color: #f2f1f4; font-size: 14px; }
  .bar button { font: inherit; font-weight: 700; border: 0; border-radius: 999px; padding: 8px 20px; cursor: pointer; background: linear-gradient(115deg,#7ee6e6,#a9bef7 45%,#c8a6ff); color: #0a0a0b; }
  .bar span { color: #a5a4ae; }
  .page { max-width: 210mm; margin: 24px auto; background: #fff; padding: 16mm 14mm; box-shadow: 0 10px 40px -20px rgba(0,0,0,.4); }
  .band { background: #111114; padding: 22px 16px; display: flex; justify-content: center; align-items: center; margin-bottom: 6px; }
  .band img { max-width: 230px; max-height: 70px; }
  .band-word { color: #fff; font-weight: 800; font-size: 30px; letter-spacing: .08em; font-family: Arial, sans-serif; }
  .studio-logo { width: 56px; height: 56px; display: block; margin-bottom: 4px; }
  .maker { color: var(--muted); font-size: 11px; margin-bottom: 18px; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  .logline { color: var(--muted); font-style: italic; font-size: 15px; margin: 0 0 12px; }
  .meta { font-size: 12.5px; margin: 2px 0; }
  .meta b { font-weight: 700; }
  table { width: 100%; border-collapse: collapse; margin-top: 18px; table-layout: fixed; }
  th { background: var(--head); color: var(--accent); font-size: 12.5px; text-align: start; }
  th, td { border: 1px solid var(--line); padding: 7px 8px; vertical-align: top; overflow-wrap: anywhere; }
  td.n { width: 8%; } td.n b { display: block; font-size: 15px; } td.n span { color: var(--muted); font-size: 10.5px; }
  td.vo { font-size: 13.5px; } td.ost { font-weight: 700; font-size: 12.5px; } td.vis { color: var(--muted); font-size: 12.5px; } td.dur { width: 8%; text-align: center; }
  tr { break-inside: avoid; }
  .hooks { margin-top: 22px; }
  .hooks h2, h2.rest { font-size: 18px; margin: 0 0 2px; }
  h2.rest { margin-top: 28px; break-after: avoid; }
  .sub { color: var(--muted); font-size: 13px; margin: 0 0 12px; }
  .cards { display: grid; gap: 12px; }
  .cards article { border: 2px solid var(--accent); border-radius: 12px; overflow: hidden; padding-bottom: 12px; break-inside: avoid; }
  .cards header { background: var(--head); padding: 10px 12px; margin-bottom: 10px; }
  .cards header span { display: block; color: var(--accent); font-weight: 700; font-size: 12px; }
  .cards header b { font-size: 16px; }
  .cards small { display: block; padding: 0 12px; color: var(--accent); font-size: 11px; font-weight: 700; }
  .cards p { margin: 0 0 10px; padding: 0 12px; }
  .cards .say { font-weight: 700; font-size: 14.5px; }
  .cards .see { color: var(--muted); font-size: 12px; margin-bottom: 0; }
  .approve { margin-top: 26px; }
  .approve h2 { font-size: 16px; margin: 0 0 10px; }
  .approve .fill { color: var(--muted); border-bottom: 1px solid var(--line); height: 26px; margin-bottom: 10px; }
  .approve .sign { display: flex; gap: 24px; flex-wrap: wrap; color: var(--muted); font-size: 13px; margin-top: 14px; }
  .approve .sign b { color: var(--ink); font-weight: 400; }
  @media (max-width: 700px) { .page { margin: 0; padding: 18px 14px; box-shadow: none; } table { table-layout: auto; font-size: 12px; } .cards { grid-template-columns: 1fr !important; } }
${edit ? EDIT_CSS : ''}  @page { size: A4; margin: 12mm; }
  @media print {
    body { background: #fff; }
    .bar { display: none; }
    .page { margin: 0; padding: 0; max-width: none; box-shadow: none; }
    .band, th, .cards header { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
  <div class="bar"><button type="button" onclick="window.print()">${HTML_ICON.download} ${en ? 'Save as PDF' : 'שמור כ-PDF'}</button>${edit?.button ?? ''}<span class="ed-off">${en ? 'In the print window choose “Save as PDF”' : 'בחלון שנפתח: יעד ← "שמירה כ-PDF"'}</span></div>
  <main class="page">
    ${brandBlock}
    <h1 dir="auto">${esc(c.title || input.projectName)}</h1>
    ${c.logline ? `<p class="logline" dir="auto">${esc(c.logline)}</p>` : ''}
    <div class="meta">${showProject ? `<b>${L.project}:</b> <bdi dir="auto">${esc(input.projectName)}</bdi>` : ''}${input.clientName ? `${showProject ? ' &nbsp;·&nbsp; ' : ''}<b>${L.client}:</b> <bdi dir="auto">${esc(input.clientName)}</bdi>` : ''}</div>
    <div class="meta"><b>${L.version}:</b> ${esc(shownLabel)} &nbsp;·&nbsp; <b>${L.date}:</b> ${fmtDate(v.createdAt, en)}${total ? ` &nbsp;·&nbsp; <b>${L.length}:</b> ${Math.round(total)} ${L.seconds}` : ''}</div>
    ${edit?.top ?? ''}
    ${hooksBlock}
    <table>
      <colgroup><col style="width:8%"><col style="width:36%"><col style="width:20%"><col style="width:28%"><col style="width:8%"></colgroup>
      <thead><tr>${L.head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${edit?.extra ?? ''}
    <section class="approve">
      <h2>${L.approval}</h2>
      <div class="fill">${L.notes}:</div>
      <div class="fill"></div>
      <div class="sign"><span>${L.name}: ____________________</span><span>${L.date}: ____________</span><b>☐ ${L.approved} &nbsp; ☐ ${L.changes}</b></div>
    </section>
  </main>
  ${edit ? `${edit.foot}${edit.script}` : ''}
</body>
</html>`;
}
