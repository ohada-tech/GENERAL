import { HTML_ICON } from './html-icons.js';
/**
 * העריכה הידנית בדף התסריט של הלקוח: אותו מסמך, והתאים בטבלה נפתחים לכתיבה.
 * הטקסט נשמר בדפדפן של הלקוח בזמן שהוא כותב, ונשלח רק בלחיצה.
 */
const HE = {
  edit: 'עריכת התסריט',
  hint: 'אפשר לשנות כל טקסט בתסריט. שום דבר לא נשלח עד הלחיצה על "שליחת השינויים".',
  send: 'שליחת השינויים',
  sending: 'שולח…',
  close: 'סגירה בלי לשלוח',
  reset: 'חזרה לנוסח המקורי',
  none: 'עוד אין שינויים',
  one: 'שינוי אחד',
  many: '{n} שינויים',
  name: 'שם',
  note: 'הערה כללית (לא חובה)',
  sent: 'השינויים נשלחו, תודה! מוצג כאן הנוסח שערכת.',
  drop: 'למחוק את השינויים שעוד לא נשלחו?',
  fail: 'השליחה לא הצליחה. הטקסט שמור כאן, אפשר לנסות שוב.',
};
const EN: typeof HE = {
  edit: 'Edit the script',
  hint: 'You can change any text in the script. Nothing is sent until you press “Send changes”.',
  send: 'Send changes',
  sending: 'Sending…',
  close: 'Close without sending',
  reset: 'Back to the original text',
  none: 'No changes yet',
  one: '1 change',
  many: '{n} changes',
  name: 'Name',
  note: 'General note (optional)',
  sent: 'Your changes were sent, thank you! This page shows your edited text.',
  drop: 'Discard the changes that were not sent?',
  fail: 'Sending failed. Your text is saved here, please try again.',
};

export const EDIT_CSS = `
  .bar button.alt { background: transparent; color: #f2f1f4; border: 1px solid #55545f; }
  .ed-only, .ed-sent { display: none; }
  body.editing .ed-only { display: block; }
  body.editing .ed-off, body.editing .approve { display: none; }
  body.was-sent:not(.editing) .ed-sent { display: block; }
  .ed-sent, .ed-hint { margin: 14px 0 0; padding: 10px 14px; border-radius: 8px; background: var(--head); font-size: 14px; }
  [data-f].changed { background: #f7f4ff; box-shadow: inset 0 0 0 1px var(--accent); }
  [data-f] textarea, .ed-extra textarea, .ed-extra input { width: 100%; font: inherit; color: var(--ink); background: #fff; border: 1px solid #b9b3d6; border-radius: 6px; padding: 6px 8px; }
  [data-f] textarea { display: block; resize: none; overflow: hidden; min-height: 60px; line-height: 1.5; }
  [data-f] textarea:focus, .ed-extra :focus { outline: 2px solid var(--accent); outline-offset: 0; }
  .ed-extra { margin-top: 22px; }
  .ed-extra label { display: block; margin-bottom: 12px; font-weight: 700; font-size: 14px; }
  .ed-extra label > * { margin-top: 4px; font-weight: 400; }
  .ed-foot { position: sticky; bottom: 0; z-index: 3; background: #141418; color: #f2f1f4; padding: 10px 16px; }
  .ed-foot > div { display: flex; gap: 10px; align-items: center; justify-content: center; flex-wrap: wrap; }
  .ed-foot button { font: inherit; font-weight: 700; border: 1px solid #55545f; border-radius: 999px; padding: 9px 20px; cursor: pointer; background: transparent; color: #f2f1f4; }
  .ed-foot button.go { border: 0; background: linear-gradient(115deg,#7ee6e6,#a9bef7 45%,#c8a6ff); color: #0a0a0b; }
  .ed-foot button:disabled { opacity: .45; cursor: default; }
  .ed-err { color: #ffb4b4; text-align: center; margin: 0 0 8px; font-size: 14px; }
  .ed-err:empty { display: none; }
  @media (max-width: 700px) {
    body.editing table, body.editing tbody, body.editing tr { display: block; }
    body.editing colgroup, body.editing thead, body.editing td.dur { display: none; }
    body.editing td { display: block; width: auto; border: 0; padding: 6px 10px; }
    body.editing td[data-f]::before { content: attr(data-label); display: block; color: var(--accent); font-size: 12px; font-weight: 700; margin-bottom: 3px; }
    body.editing tr { border: 1px solid var(--line); border-radius: 8px; margin-bottom: 14px; padding: 6px 0; }
    [data-f] textarea, .ed-extra textarea, .ed-extra input { font-size: 16px; }
  }
  @media print { .ed-only, .ed-sent, body.editing .ed-only, body.was-sent .ed-sent { display: none; } [data-f].changed { background: none; box-shadow: none; } }
`;

/** רץ בדפדפן של הלקוח. בלי תלויות; ערכים נכתבים רק כ-textContent / value */
function client(T: typeof HE, version: string) {
  type V = Record<string, string>;
  const $ = (id: string) => document.getElementById(id)!;
  const path = location.pathname.replace(/\/$/, '');
  const store = `apos-edit:${path}:${version}`;
  const cells = Array.from(document.querySelectorAll<HTMLElement>('[data-f]'));
  const key = (c: HTMLElement) => `${c.dataset.i}|${c.dataset.f}`;
  const orig: V = {};
  for (const c of cells) orig[key(c)] = c.dataset.o ?? '';
  let vals: V = {};
  let sent: V = {};
  const name = $('ed-name') as HTMLInputElement;
  const note = $('ed-note') as HTMLTextAreaElement;
  const go = $('ed-go') as HTMLButtonElement;
  let sentNote = '';
  let busy = false;
  try {
    const s = JSON.parse(localStorage.getItem(store) || '{}');
    vals = s.vals || {};
    sent = s.sent || {};
    sentNote = s.sentNote || '';
    name.value = s.name || '';
    note.value = s.note || '';
  } catch {
    /* אין אחסון בדפדפן: העריכה עובדת, רק לא נשמרת בין פתיחות */
  }
  const save = () => {
    try {
      localStorage.setItem(store, JSON.stringify({ vals, sent, sentNote, name: name.value, note: note.value }));
    } catch {
      /* כנ"ל */
    }
  };
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
  const cur = (k: string) => vals[k] ?? orig[k];
  const last = (k: string) => sent[k] ?? orig[k];
  const pending = () => cells.filter((c) => flat(cur(key(c))) !== flat(last(key(c))));
  const noteNew = () => !!note.value.trim() && note.value.trim() !== sentNote;
  const fit = (t: HTMLTextAreaElement) => {
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + 2}px`;
  };
  const mark = (c: HTMLElement) => c.classList.toggle('changed', flat(cur(key(c))) !== flat(orig[key(c)]));
  const count = () => {
    const n = pending().length + (noteNew() ? 1 : 0);
    $('ed-count').textContent = n === 0 ? T.none : n === 1 ? T.one : T.many.replace('{n}', String(n));
    go.disabled = busy || n === 0;
  };
  const show = () => {
    for (const c of cells) {
      c.textContent = '';
      c.dir = 'auto';
      const lines = (cur(key(c)).trim() || '—').split('\n');
      lines.forEach((l, i) => {
        if (i) c.appendChild(document.createElement('br'));
        c.appendChild(document.createTextNode(l));
      });
      mark(c);
    }
  };
  const open = () => {
    document.body.classList.add('editing');
    for (const c of cells) {
      const t = document.createElement('textarea');
      t.value = cur(key(c));
      t.dir = 'auto';
      t.setAttribute('aria-label', `${c.dataset.label} ${Number(c.dataset.i) + 1}`);
      t.maxLength = 3000;
      t.addEventListener('input', () => {
        vals[key(c)] = t.value;
        fit(t);
        mark(c);
        save();
        count();
      });
      c.textContent = '';
      c.dir = document.documentElement.dir;
      c.appendChild(t);
      mark(c);
    }
    cells.forEach((c) => fit(c.firstChild as HTMLTextAreaElement));
    count();
  };
  const close = () => {
    document.body.classList.remove('editing');
    show();
  };
  $('ed-open').addEventListener('click', open);
  const drop = () => (!pending().length && !noteNew()) || confirm(T.drop);
  $('ed-close').addEventListener('click', () => {
    if (!drop()) return;
    vals = { ...sent };
    note.value = sentNote;
    $('ed-err').textContent = '';
    save();
    close();
  });
  $('ed-reset').addEventListener('click', () => {
    if (!drop()) return;
    vals = {};
    save();
    open();
  });
  for (const el of [name, note]) el.addEventListener('input', () => (save(), count()));
  addEventListener('resize', () => {
    if (document.body.classList.contains('editing')) cells.forEach((c) => fit(c.firstChild as HTMLTextAreaElement));
  });
  go.addEventListener('click', async () => {
    const list = pending();
    busy = true;
    count();
    go.textContent = T.sending;
    $('ed-err').textContent = '';
    try {
      const r = await fetch(`${path}/edits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.value,
          note: noteNew() ? note.value : '',
          edits: list.map((c) => ({ i: Number(c.dataset.i), id: c.dataset.id, field: c.dataset.f, value: (c.dataset.p ?? '') + cur(key(c)) })),
        }),
      });
      if (!r.ok) {
        const b = await r.json().catch(() => null);
        throw new Error(b && b.message ? b.message : T.fail);
      }
      for (const c of list) sent[key(c)] = cur(key(c));
      sentNote = note.value.trim();
      save();
      document.body.classList.add('was-sent');
      close();
      scrollTo({ top: 0 });
    } catch (e) {
      $('ed-err').textContent = e instanceof TypeError ? T.fail : (e as Error).message;
    }
    busy = false;
    go.textContent = T.send;
    count();
  });
  if (Object.keys(sent).length || sentNote) document.body.classList.add('was-sent');
  show();
  // טיוטה שלא נשלחה: ממשיכים מאותו מקום
  if (pending().length || noteNew()) open();
}

export function editParts(en: boolean, version: string) {
  const T = en ? EN : HE;
  const data = JSON.stringify(T).replace(/</g, '\\u003c');
  return {
    button: `<button type="button" id="ed-open" class="ed-off alt">${HTML_ICON.pen} ${T.edit}</button>`,
    top: `<div class="ed-sent" role="status">${HTML_ICON.check} ${T.sent}</div><div class="ed-hint ed-only">${T.hint}</div>`,
    extra: `<section class="ed-extra ed-only"><label>${T.note}<textarea id="ed-note" rows="3" maxlength="4000" dir="auto"></textarea></label><label>${T.name}<input id="ed-name" maxlength="80" autocomplete="name" dir="auto"></label></section>`,
    foot: `<div class="ed-foot ed-only"><p class="ed-err" id="ed-err" role="alert"></p><div><span id="ed-count"></span><button type="button" class="go" id="ed-go">${T.send}</button><button type="button" id="ed-close">${T.close}</button><button type="button" id="ed-reset">${T.reset}</button></div></div>`,
    script: `<script>const __name=(f)=>f;(${client.toString()})(${data},${JSON.stringify(version)});</script>`,
  };
}
