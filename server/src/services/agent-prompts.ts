/**
 * ההוראות ל-Claude Code במחשב של אוהד, לכל סוג משימה. באנגלית לדיוק; התשובה לאוהד בעברית.
 * כל משימה מסתיימת בשורת RESULT_JSON אחת: השרת קורא אותה (parseAgentResult) ומוריד אותה מהתשובה שמוצגת.
 * סוכן שמייצר לא שופט את עצמו: בדיקת האיכות היא תמיד משימה נפרדת.
 */
import { videoModel, videoResLabel, type DnaStage, type ScriptVersion, type VideoRes } from '@apos/shared';
import type { Ctx } from '../context.js';
import { currentStoryboard, getProject, listRefsForStoryboard, listShots } from '../db/repo.js';
import { externalRequests, latestMedia, productionScript } from '../workflow/production.js';
import { dnaChecklist } from './dna.js';
import { decisionsText } from './preflight.js';

export const AGENT_KINDS = ['hf_unlimited', 'qa', 'look', 'motion', 'final_qa', 'edit_fix', 'flight', 'realism'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];
export type AgentStage = 'images' | 'animation' | 'lipsync' | 'look' | 'motion' | 'editing' | 'flight';
/** סוגים שהשלב שלהם קבוע (בשאר: תמונות או הנפשה, לפי הבקשה) */
export const KIND_STAGE: Partial<Record<AgentKind, AgentStage>> = { look: 'look', motion: 'motion', final_qa: 'editing', edit_fix: 'editing', flight: 'flight', realism: 'images' };
export const STAGE_HE: Record<AgentStage, string> = { images: 'תמונות', animation: 'הנפשה', lipsync: 'ליפסינק', look: 'דמויות ולוק', motion: 'מושן גרפיק', editing: 'עריכה', flight: 'מוכנות' };
/** למה משימה נעצרה (blockedBy.code) */
export const BLOCK_CODES = ['upgrade_required', 'not_logged_in', 'no_unlimited', 'credits_button', 'captcha', 'chrome_offline', 'disk', 'other'] as const;

/** הנפשה מותאמת: אילו שוטים ובאיזה מודל — אוהד בחר בכפתור */
export interface AnimPlanItem {
  shotId: string;
  shotNumber: number;
  face: boolean;
  model: string;
  /** איכות ההנפשה שתרוץ בפועל במודל (720p / 1080p / 4k) */
  resolution: VideoRes;
}

export interface PromptTarget {
  shotIds?: string[];
  variants?: number;
  plan?: AnimPlanItem[];
  preview?: boolean;
  /** הקלט של המשימה (final_qa / edit_fix / motion redo) */
  input?: Record<string, unknown>;
}

const modelName = (id: string) => videoModel(id).label.split(' · ')[0];

/** התמונה הנוכחית של כל שוט שמתקנים — הבסיס לעריכה */
function currentTakes(ctx: Ctx, projectId: string, shotIds: string[]) {
  const { latest } = latestMedia(ctx, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  const nums = new Map((sb ? listShots(ctx.db, sb.id) : []).map((x) => [x.id, x.number]));
  return shotIds
    .map((id) => {
      const m = latest.get(`frame:${id}`);
      return m && m.status !== 'failed' && m.status !== 'generating' ? `shot ${nums.get(id) ?? '?'} (id ${id}) → /api/media/${m.id}/file` : '';
    })
    .filter(Boolean)
    .join('; ');
}

/** מתוך השוטים שנשלחו: אלה שאין להם עדיין שום תמונה — נוצרים מאפס ולא נערכים */
export function newShotIds(ctx: Ctx, projectId: string, shotIds: string[]) {
  const { latest } = latestMedia(ctx, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  const shots = new Map((sb ? listShots(ctx.db, sb.id) : []).map((x) => [x.id, x]));
  return shotIds.filter((id) => shots.has(id) && !shots.get(id)!.previewAssetId && !latest.has(`frame:${id}`));
}

/** תמונות שאוהד צירף לתיקון השוטים (📎 בתיבת "מה לתקן בשוט") — רפרנסים מאושרים בקטגוריה fix */
function fixImages(ctx: Ctx, projectId: string, shotIds: string[]) {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || !shotIds.length) return '';
  const nums = new Map(listShots(ctx.db, sb.id).map((x) => [x.id, x.number]));
  const want = new Set(shotIds);
  const byShot = new Map<string, string[]>();
  for (const r of listRefsForStoryboard(ctx.db, sb.id)) {
    if (!want.has(r.shotId) || r.category !== 'fix' || r.status !== 'approved' || !r.imageUrl) continue;
    byShot.set(r.shotId, [r.imageUrl, ...(byShot.get(r.shotId) ?? [])]);
  }
  if (!byShot.size) return '';
  const list = [...byShot].map(([id, urls]) => `shot ${nums.get(id) ?? '?'} (id ${id}) → ${urls.join(', ')}`).join('; ');
  return `Ohad ATTACHED reference images to his fix (download each with the auth header and add it as a reference right after the current image; the fix note says what to take from it): ${list}`;
}

/* ---------- בלוקים משותפים ---------- */

/** אילו כללי DNA בודקים בכל סוג משימה */
function dnaStages(kind: AgentKind, stage: AgentStage): DnaStage[] {
  if (kind === 'hf_unlimited') return stage === 'animation' ? ['motion'] : ['image'];
  if (kind === 'qa') return stage === 'animation' || stage === 'lipsync' ? ['image', 'motion'] : ['image'];
  if (kind === 'realism') return ['image'];
  if (kind === 'look') return ['storyboard', 'image'];
  if (kind === 'motion') return ['motion', 'edit'];
  if (kind === 'final_qa') return ['script', 'voice', 'audio', 'edit', 'delivery'];
  if (kind === 'edit_fix') return ['edit', 'audio'];
  return [];
}

/** רשימת ה-DNA וההחלטות של אוהד. תקלה כאן לא מפילה את המשימה — היא פשוט יוצאת בלי הבלוק */
function guidance(ctx: Ctx, projectId: string, stages: DnaStage[], maxChars: number): string[] {
  const safe = (fn: () => string) => {
    try {
      return fn().trim();
    } catch {
      return '';
    }
  };
  const dna = stages.length ? safe(() => dnaChecklist(ctx, projectId, stages, maxChars)) : '';
  const decisions = safe(() => decisionsText(ctx, projectId));
  return [dna, decisions ? `OWNER DECISIONS FOR THIS PROJECT (binding, they win over your own taste):\n${decisions}` : ''];
}

const NEVER =
  'Never delete, reject or approve anything in the system or in Higgsfield, and never spend money or credits in any way. Upload each result the moment it passes your check — do not keep them for the end.';
const RETAKE =
  'RE-TAKE CHECK (for every shot whose "feedback" is not empty, or that you were asked to fix): put the new take next to the previous one and verify BOTH (1) the requested fix is really done, and (2) nothing else changed — same place, set and its condition, people, faces, wardrobe, props, framing, light and style. If either fails, make it again (at most twice); if it still fails, upload the best take with a note that says exactly what is still wrong.';
const STRANGER = 'You did not make what you judge here. Judge it like a stranger would: only what you can see or hear in the file counts as evidence. What you could not verify is "unsure", never a pass.';

function blockedKey() {
  return `"blockedBy":[{"code":"${BLOCK_CODES.join('|')}","detail":"<Hebrew, one line>"}] (empty array when nothing stopped you)`;
}

/** חוזה התוצאה למכונה: שורה אחרונה אחת */
export function resultContract(kind: AgentKind): string {
  const head =
    'MACHINE RESULT (the system reads it, Ohad does not see it): the very last line of your final answer must be RESULT_JSON: followed by ONE JSON object on the same line — no code fence and nothing after it. Count only what you verified (a take counts only when the upload API answered with its media id); never round up.';
  const keys: Record<AgentKind, string> = {
    hf_unlimited: `{"produced":[{"shotId":"…","mediaId":"…"}],"expected":<number of takes you were asked for>,${blockedKey()},"notes":"<Hebrew, short>"}`,
    qa: `{"judged":[{"mediaId":"…","shotNumber":n,"verdict":"pass|fail|unsure","rules":["<DNA rule ids you checked>"],"evidence":"<second / crop that shows it>"}],"passed":n,"failed":n,"unsure":n,${blockedKey()},"notes":"…"}`,
    look: `{"characters":[{"name":"…","source":"existing|new","refs":n}],"product":{"refs":n},"shotsCovered":["<shotId>"],"missing":[{"shotId":"…","what":"<Hebrew>"}],"needsOwner":"<Hebrew, empty when nothing>",${blockedKey()}}`,
    motion: `{"shots":[{"shotId":"…","ok":true|false,"frameMediaId":"…","clipMediaId":"…","issue":"<Hebrew, when not ok>"}],"produced":[{"shotId":"…","mediaId":"<clip media id>"}],"expected":n,"issues":["…"],${blockedKey()}}`,
    final_qa: `{"passed":true|false,"score":0-100,"summary":"<Hebrew, 2 lines>","rulesChecked":["<every DNA rule id you actually checked>"],"issues":[{"shotNumber":n|null,"atSec":x|null,"ruleId":"","severity":"fail|warn","level":"edit|shot|voice|music","issue":"<Hebrew>","fix":"<Hebrew, concrete>"}],${blockedKey()}}`,
    edit_fix: `{"editRunId":"<id from POST /edit, empty if nothing was submitted>","changes":[{"issue":"…","change":"<what you changed in the EDL>"}],"unfixable":[{"issue":"…","why":"<Hebrew>"}],${blockedKey()}}`,
    realism: `{"judged":[{"mediaId":"…","shotNumber":n,"verdict":"keep|upgrade|redo","severity":0-10,"issues":n}],${blockedKey()},"notes":"…"}`,
    flight: `{"checks":[{"id":"chrome|higgsfield|unlimited|chatgpt|disk|ram|elevenlabs","ok":true|false,"detail":"<what you saw>"}],${blockedKey()}}`,
  };
  return `${head}\nRESULT_JSON: ${keys[kind]}`;
}

/** משימה שחזרה לתור כי העובד נעלם: מה שכבר נעשה לא נעשה שוב */
export function restartNote(startedAt: string | null) {
  return `RESTARTED TASK: an earlier run of this exact task stopped without reporting${startedAt ? ` (it started at ${startedAt} UTC)` : ''}. Before you make anything, check what is already in the system (GET /api/projects/:id/production and the requests endpoint): every shot or item that already got a new upload since then is DONE — do not make it again; count it in your result.`;
}

/** רשימת הריאליזם (photoreal): מה בודקים ב-100% בכל תמונה שכבר אושרה */
export const REALISM_CHECKLIST = [
  'characters or mascots look plastic / CG against the scene light (they must take the same light, colour and grain as the plate)',
  'waxy skin or waxy fur (no pores, no fine hairs, no micro-contrast)',
  'painterly foliage (leaves and grass smeared like a painting instead of photographed)',
  'fake portrait bokeh (cut-out blur, halo around the subject, blur that ignores depth)',
  'HDR halos (bright rims along edges, crushed local contrast)',
  'render-like architecture (too clean, perfect lines, no wear, CG materials)',
  'finger count and hand shape against the character reference',
  'small text — read it letter by letter (gibberish or melted letters)',
  'contact shadows (feet, hands, objects must sit on surfaces with a real shadow)',
  'scale (people, mascots, products and furniture in believable size to each other)',
];

/** הטייקים האחרונים של ליפסינק לשוטים (לבדיקת האיכות) */
function lipsyncTakes(ctx: Ctx, projectId: string, shotIds?: string[]) {
  const { latest } = latestMedia(ctx, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  const shots = sb ? listShots(ctx.db, sb.id) : [];
  return shots
    .filter((x) => !shotIds?.length || shotIds.includes(x.id))
    .map((x) => {
      const m = latest.get(`lipsync:${x.id}`);
      const f = latest.get(`frame:${x.id}`);
      return m && m.status === 'ready' ? `shot ${x.number} (id ${x.id}) → lipsync take /api/media/${m.id}/file (media ${m.id})${f ? `, approved frame /api/media/${f.id}/file` : ''}` : '';
    })
    .filter(Boolean)
    .join('; ');
}

/** הקריינות של התסריט של ההפקה, שורה לכל סצנה */
function narration(s: ScriptVersion | null) {
  if (!s) return '';
  return s.content.scenes
    .map((x) => x.narration.trim())
    .filter((x) => x && !['—', '-', '–'].includes(x))
    .join('\n')
    .slice(0, 5000);
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/* ---------- ההוראות ---------- */

/** ההוראות ל-Claude Code. באנגלית לדיוק; התוצאה לאוהד — בעברית */
export function buildAgentPrompt(ctx: Ctx, projectId: string, kind: AgentKind, stage: AgentStage, scope: 'pilot' | 'all', note: string, target: PromptTarget = {}) {
  const p = getProject(ctx.db, projectId)!;
  const api = `API base: ${process.env.PUBLIC_URL || 'https://ai-production-ap.onrender.com'} — every request needs the header "Authorization: Bearer <token>", token = contents of ~/.apos-operator-token (strip whitespace; never print it).`;
  // תיקון ממוקד (שוטים מסוימים, טייק אחד): מהיר — בלי טעינת סקילים, כל השוטים במקביל, העלאה מיד כשמוכן
  const quickFix = kind === 'hf_unlimited' && stage === 'images' && !!target.shotIds?.length && (target.variants ?? 1) <= 1;
  const common = [
    `You are working for Ohad's AI video studio on project "${p.name}" (id ${projectId}) in the AI Production AP system. You were started by a button in the system — there is no human in this conversation; do the job end to end and do not ask questions.`,
    api,
    quickFix
      ? 'Follow the standing rules in ~/.claude/CLAUDE.md. This is a QUICK FIX that Ohad is watching live — do NOT load or read any skills, do not explore the system, do not send project updates; go straight to Higgsfield.'
      : 'Follow the standing rules in ~/.claude/CLAUDE.md and the relevant skills (video-qc, ai-video-director, ai-engine-selection) — they are part of this job.',
    note ? `Ohad's note for this run: ${note}` : '',
  ];
  const rules = guidance(ctx, projectId, dnaStages(kind, stage), quickFix ? 2500 : kind === 'qa' || kind === 'final_qa' ? 7000 : 5000);
  const join = (lines: string[]) => lines.filter(Boolean).join('\n');
  const fresh = quickFix ? newShotIds(ctx, projectId, target.shotIds!) : [];
  const newShots = fresh.length
    ? `NEW SHOTS (ids): ${fresh.join(', ')} — these have NO image yet. This is not a fix: ignore every instruction here about editing, keeping or comparing with the "current image" for them. Create the image from the shot's own prompt fields. For continuity use as references the images of the neighbouring shots (GET /api/projects/:id/storyboard) that share its people, place or product, the shot's approved references and any image Ohad attached; keep the same faces, wardrobe, product and photographic style, but do not copy their composition.`
    : '';
  const speed = quickFix
    ? [
        'SPEED (Ohad expects to see each new image within 1–2 minutes): open ONE Higgsfield tab and submit ALL the listed shots right away, one after another, without waiting for results (use every Unlimited slot). Then collect them. Upload EACH image the moment it is ready and passes a quick look — do not wait for the others. One take per shot; retry a shot at most once, only for a clear defect (broken anatomy, wrong text, the fix not applied). No long reports.',
        newShots,
        fresh.length === target.shotIds!.length ? '' : 'ACCURACY: this is an EDIT, not a new shot. Put the current image of the shot as the FIRST reference in Nano Banana Pro and write the prompt as an edit: "Keep this exact image — same place, set and its condition, people, faces, wardrobe, props, framing, light and style. Change only: <the fix>". Never redesign the location (do not make it older, poorer, dirtier or different) unless the fix says so.',
      ]
    : [];

  if (kind === 'hf_unlimited' && target.preview && target.shotIds?.length) {
    // סטורי בורד בטיוטה: התמונה של השוט היא תמונה שהועלתה לשוט (previewAssetId), לא טייק של הפקה
    const ids = target.shotIds.join(', ');
    return join([
      ...common,
      ...speed,
      fixImages(ctx, projectId, target.shotIds),
      fresh.length === target.shotIds.length ? 'TASK: the storyboard is still a draft. Ohad asked for these NEW shots. Make the first storyboard image of each in Higgsfield (higgsfield.ai), UNLIMITED ONLY.' : "TASK: the storyboard is still a draft. These shots were corrected (Claude rewrote their prompts from Ohad's notes), but the image on each shot is the OLD one. Make a NEW storyboard image for each of them in Higgsfield (higgsfield.ai) in Ohad's Chrome, UNLIMITED ONLY.",
      `ONLY these shots (ids): ${ids}. GET /api/projects/:id/storyboard → "shots": for each listed shot use its corrected "imagePrompt" (plus character / wardrobe / composition), and "revisionNote" is what Ohad asked to change. Download the current image (GET /api/assets/<previewAssetId>/file with the auth header) and use it as a reference: change ONLY what the note asks for and keep everything else (characters, faces, framing, light, style) — Ohad said the rest is good. Use the approved references in "references" for that shot when there are any.`,
      `Model: Nano Banana Pro at 2K unless the project says otherwise (project imageModel: ${p.settings.imageModel}). Aspect ratio = the project's (GET /api/projects/:id → brief.aspectRatio).`,
      ...rules,
      'HARD RULES: before every click on Generate, read the button — it must say "Unlimited". NEVER click a button that shows credits. If Unlimited is not available for this model, stop and report it.',
      RETAKE,
      'For each result: QA it at full resolution (anatomy, hands, faces/eyes, text letter by letter, the note was really fixed). Then upload it: POST /api/projects/:id/assets?kind=shot_image (multipart field "file") → {id}, and set it on the shot: PATCH /api/shots/<shotId> {"previewAssetId": <id>}. Do NOT use /media endpoints (the storyboard is not approved yet) and do not change any other shot field.',
      'Close the Chrome tabs you opened when done.',
      'FINAL ANSWER (it is shown to Ohad in the system): Hebrew, short — which shots got a new image, what changed in each, and anything that blocked you.',
      resultContract(kind),
    ]);
  }

  if (kind === 'hf_unlimited') {
    const what =
      stage === 'images'
        ? 'GET /api/projects/:id/production/requests → "images": one still per shot (prompt, aspect, characters, visualStyle, feedback from a rejected version).'
        : 'GET /api/projects/:id/production/requests → "animation": one clip per shot with an approved frame (approvedFrame.fileUrl — download it with the auth header and use it as the start frame).';
    const takes = quickFix ? currentTakes(ctx, projectId, target.shotIds!) : '';
    return join([
      ...common,
      ...speed,
      `TASK: generate ${STAGE_HE[stage]} in Higgsfield (higgsfield.ai) in Ohad's Chrome, UNLIMITED ONLY.`,
      what,
      takes ? `Current image of each shot (download with the auth header and use it as the first reference): ${takes}` : '',
      stage === 'images' && target.shotIds?.length ? fixImages(ctx, projectId, target.shotIds) : '',
      target.plan
        ? `ONLY these shots, each in the animation model Ohad chose for it (do NOT switch models): ${target.plan
            .map((i) => `shot ${i.shotNumber} (id ${i.shotId}, ${i.face ? 'face shot' : 'no face'}) → ${modelName(i.model)} at ${videoResLabel(i.resolution)}`)
            .join('; ')}. Set the resolution / quality in Higgsfield to the one listed for each shot. If Unlimited is not available for a listed model, skip those shots and report it — never fall back to credits. If Unlimited is not available at the listed resolution, use the highest resolution that Unlimited allows for that model and say so in your report.`
        : target.shotIds
          ? `ONLY these shots (ids): ${target.shotIds.join(', ')} — call GET /api/projects/:id/production/requests?shotIds=${target.shotIds.join(',')} to get them even if they already have a take. "feedback" is what must be fixed — fix only that and keep everything else.`
          : scope === 'pilot'
            ? 'PILOT: do only the FIRST pending shot, then stop.'
            : 'Do ALL pending shots, one after another (open Unlimited slots in parallel when Higgsfield allows).',
      (target.variants ?? 1) > 1 ? `Make ${target.variants} different takes per shot and upload ALL of them with "variant": true (Ohad compares and picks).` : '',
      target.plan
        ? ''
        : `Model: images — Nano Banana Pro at 2K unless the project says otherwise (project imageModel: ${p.settings.imageModel}); animation — the shot's animation model (Kling 3.0 default). Aspect ratio from the requests response.`,
      ...rules,
      'HARD RULES: before every click on Generate, read the button — it must say "Unlimited". NEVER click a button that shows credits. If Unlimited is not available for this model, stop and report it. Use approved references attached to the shot when there are any.',
      NEVER,
      RETAKE,
      'For each result: QA it at full resolution (anatomy, hands, faces/eyes, product text read letter by letter, matches the shot prompt). Upload every take you keep with POST /api/projects/:id/media/from-url {"url": <result url>, "kind": "' +
        (stage === 'images' ? 'frame' : 'clip') +
        '", "shotId": <shotId>, "source": "higgsfield-unlimited", "model": <model>, "prompt": <prompt>, "note": <your QA finding in Hebrew, one line>}. If the URL needs login, download the file and use POST /api/projects/:id/media/upload?kind=..&shotId=..&source=higgsfield-unlimited (multipart field "file").',
      'Your own look is not the quality check: do NOT write a verdict on your own takes (no POST /api/media/:mid/qa) — a separate check judges them.',
      'Close the Chrome tabs you opened when done.',
      'FINAL ANSWER (it is shown to Ohad in the system): Hebrew, short — how many shots were generated and uploaded, QA problems per shot, and anything that blocked you. If Higgsfield shows "Upgrade Required", no Unlimited option, a captcha or a login page, stop and say so (blockedBy) — do not count it as done.',
      resultContract(kind),
    ]);
  }

  if (kind === 'qa' && stage === 'lipsync') {
    const takes = lipsyncTakes(ctx, projectId, target.shotIds);
    return join([
      ...common,
      'TASK: quality check of LIPSYNC takes (Higgsfield Intone) that wait for Ohad. These are paid takes — judge them strictly.',
      takes ? `Takes to judge: ${takes}` : 'GET /api/projects/:id/production/media and judge every lipsync media with status "ready".',
      'For every take: download it (GET /api/media/:mid/file with the auth header). Extract frames with ffmpeg every 1/8 second and the audio track. Check: (1) LIPS IN SYNC — mouth opens on the syllables and closes on silence, no lag; (2) MOUTH SHAPE — believable vowels and consonants, teeth and tongue not smeared, no rubber lips; (3) IDENTITY against the approved frame and the character reference — same face, eyes, hair, wardrobe; (4) NO FACE DRIFT — the face does not morph, slide or change age across the take; eyes per the 1/8-second rule (smeared, half or double blink fails).',
      STRANGER,
      ...rules,
      'Write your verdict on each lipsync media: POST /api/media/:mid/qa {"verdict": "pass" | "fail" | "unsure", "note": "<Hebrew, one line: what is wrong, where (second) and how to fix>", "rules": ["<DNA rule ids you checked>"]}. Do NOT approve or reject anything yourself — Ohad decides.',
      'FINAL ANSWER (shown to Ohad): Hebrew, short — which takes passed, which failed and why.',
      resultContract(kind),
    ]);
  }

  if (kind === 'realism') {
    const ids = target.shotIds ?? [];
    const takes = ids.length ? currentTakes(ctx, projectId, ids) : '';
    return join([
      ...common,
      'TASK: REALISM PASS on stills that were already approved or are ready. They passed the normal QA; now judge only whether each one reads as a REAL PHOTOGRAPH (photoreal-ai skill), and propose how to fix it. You do NOT generate anything and you do NOT approve, reject or redo anything — Ohad picks per shot.',
      takes ? `Stills to judge: ${takes}` : 'GET /api/projects/:id/production → stages[stage="images"].items: judge each item.media that is "approved" or "ready".',
      "CHARACTER REFERENCES: GET /api/projects/:id/storyboard → \"references\" per shot (approved character / product / location images) and GET /api/projects/:id (brief.characters). Download them with the auth header — finger count, face and proportions are judged against them.",
      `For every still: download it at full size and inspect it at 100% in crops (faces, hands, every character or mascot, foliage, background architecture, every piece of text, the ground under feet and objects). CHECKLIST — check each one and name the ones that fail:\n${REALISM_CHECKLIST.map((x, i) => `${i + 1}. ${x}`).join('\n')}`,
      'VERDICT per still: "keep" = reads as a real photo, nothing worth a new take; "upgrade" = the composition is right but realism fails — an EDIT of this exact image fixes it (the current still becomes the first reference); "redo" = the problem is structural (anatomy, scale, wrong layout) and needs a new still. severity 0–10 = how much it would hurt a viewer who looks for AI.',
      'PROPOSAL: one English paragraph that is ready to use as the edit note for the image model — concrete and visual (what to change and what to keep exactly as is), not a list of the defects.',
      'Write it on each media: POST /api/media/:mid/realism {"verdict": "keep" | "upgrade" | "redo", "severity": 0-10, "issues": ["<Hebrew, short: what and where>"], "proposal": "<English edit note>"}. Nothing else — never call /qa, /approve, /fix or any generation.',
      STRANGER,
      ...rules,
      'FINAL ANSWER (shown to Ohad): Hebrew, short — per shot: verdict, the main issue, and what you propose.',
      resultContract(kind),
    ]);
  }

  if (kind === 'qa') {
    const only = target.shotIds?.length ? `ONLY the takes of these shots (ids): ${target.shotIds.join(', ')} — judge each one from scratch, and ignore any earlier verdict.` : '';
    return join([
      ...common,
      `TASK: quality check of the ${STAGE_HE[stage]} that wait for Ohad's approval.`,
      'GET /api/projects/:id/production → stages[stage="' +
        stage +
        '"].items: each item.media with status "ready" is a candidate. Download each file (GET /api/media/:mid/file with the auth header) and check it at full resolution per the video-qc skill: anatomy, hands, faces and eyes, product shape/size/text letter by letter, set continuity against the other shots, match to the shot prompt (GET /api/projects/:id/storyboard for the shots).',
      only,
      stage === 'animation'
        ? 'For every clip: extract frames with ffmpeg every 1/8 second where a face is visible (a smeared, half or double blink, a wink or drifting eyes fails) and at least 4 frames per second elsewhere; look for morphing hands and objects, frozen stretches, jumps, flicker, text that melts. Compare the first frame with the approved still (identity and product must not drift).'
        : 'For every still: zoom to 100% on faces, eyes, hands, the product and any text; read product text letter by letter (gibberish fails).',
      'CONTINUITY: compare each take with its neighbours (shot n−1 and n+1) and with the establishing shot of the same place: set, wardrobe, props, light direction and colour must match.',
      'REFERENCES: GET /api/projects/:id/storyboard → references (approved ones first) and /api/projects/:id for the brief and the uploaded files. Compare the product with its real photos (shape, parts, size in the hand, print, how it is used) and each character with the approved face. No reference for something = say so in the note, do not guess.',
      'PHOTOGRAPHIC QUALITY against the opening shot of the film: white balance (a pink or yellow cast fails), saturation, smeared or plastic skin, soft faces at 100%.',
      STRANGER,
      ...rules,
      'THE BAR (Ohad set it): judge what a viewer sees. Look first at the whole frame at the size it is watched (about 1280 px wide, a clip at normal speed), then zoom in to explain what you saw. FAIL only for: broken anatomy or eyes, a product with a wrong shape / wrong size / used the wrong way, a wrong or gibberish logo or text that is readable at viewing size, a different person, a room / colour cast / wardrobe that visibly jumps between neighbouring shots, a missing key element of the shot. Everything smaller (text a few pixels high on a far product, a slightly different vase or branch, a measured colour difference nobody would notice, resolution under 2K, a prompt detail that does not change the story) is NOT a fail: verdict "pass", and the note starts with "הערה קטנה:". "unsure" only when you truly cannot decide.',
      'The note is read in two seconds: at most 160 characters, the main problem first and then the fix. No measurements, coordinates or file names. Put the detail in the final answer.',
      'Work in D:\\claude-tools\\qa (or ~/claude-tools/qa when D: is missing), never on C:, and reuse the same folder.',
      'Write each verdict as soon as you reach it (do not keep them for the end). Write your verdict on each media item: POST /api/media/:mid/qa {"verdict": "pass" | "fail" | "unsure", "note": "<Hebrew, one line: what is wrong, where (second / crop) and how to fix>", "rules": ["<ids of the DNA rules you checked on this item>"]}. Do NOT approve or reject anything yourself — Ohad decides.',
      'FINAL ANSWER (shown to Ohad): Hebrew, short — how many passed, which failed and why, and the one fix you recommend first.',
      resultContract(kind),
    ]);
  }

  if (kind === 'look') {
    const brand = p.clientName || p.name;
    return join([
      ...common,
      "TASK: make sure every shot that shows a person, the product or a recurring place has an APPROVED reference attached, so the stills keep the same face, product and set. Use Ohad's Chrome; generation is UNLIMITED ONLY.",
      'READ: GET /api/projects/:id (brief: characters, productOrService, website, brandImages, attachmentIds) and GET /api/projects/:id/storyboard ("shots" with character / wardrobe, and "references" already attached per shot).',
      `ORDER (existing material always wins over anything new):
1. Existing material: search the second-brain skill for "${brand}" and for each character name; open Higgsfield → Elements / Characters and look for elements of this client; look in the client's Google Drive folder and in the project attachments. Anything approved there is the reference — use it as is.
2. Only if a character truly does not exist anywhere: build ONE character book from ONE master image (Nano Banana Pro 2K, Unlimited), with an emotional range row for the emotions the shots need. Never a different face per shot.
3. Product: references only from the real product (brand website, client files, Drive) — photos of every visible side and the label. Never an AI-invented product.
4. Places: one reference per location that repeats across shots.`,
      'ATTACH, idempotent: skip a shot that already has an approved reference of the same character / product / place. For each new reference image: upload it POST /api/projects/:id/assets?kind=reference (multipart field "file") → {id}; then for every shot that shows it POST /api/shots/<shotId>/references {"url": "<source page: Drive / brand site / Higgsfield element, or the API base + /api/assets/<id>/file>", "imageUrl": "/api/assets/<id>/file", "category": "character" | "product" | "location", "description": "<name — what it shows — where it came from>", "verification": "verified_real" for real product photos else "unverified"} → {id}, then PATCH /api/references/<referenceId> {"status": "approved"}. Setting "approved" on the references you added yourself is the ONLY approval you may make.',
      'Do not change shot prompts, shots, approvals or media. If something is missing (no product photo, no logo, a character with no source), do not invent it: list it under "missing" / "needsOwner".',
      ...rules,
      'HARD RULES: before every click on Generate, read the button — it must say "Unlimited". NEVER click a button that shows credits. Never delete anything. Close every Chrome tab you opened.',
      'FINAL ANSWER (shown to Ohad): Hebrew, short — which characters were found and where, which were built new, product references, and what is missing.',
      resultContract(kind),
    ]);
  }

  if (kind === 'motion') {
    const req = externalRequests(ctx, projectId);
    const ids = target.shotIds?.length ? new Set(target.shotIds) : null;
    const shots = req.motion.filter((s) => !ids || ids.has(s.shotId));
    const redo = Array.isArray(target.input?.redo) ? (target.input!.redo as Array<Record<string, unknown>>) : [];
    return join([
      ...common,
      'TASK: build these motion-graphics shots IN CODE (HTML/CSS/Canvas or Remotion — the code-motion-graphics / hyperframes skills), render each to MP4 and upload it. Never in Higgsfield (Higgsfield and Pinterest are references only).',
      `SHOTS (aspect ${req.aspect}): ${shots
        .map((s) => `shot ${s.shotNumber} (id ${s.shotId}, ${s.durationSec}s) — narration: "${s.narration.slice(0, 200)}" — spec: ${s.spec.slice(0, 400)} — design: ${s.design.slice(0, 300)}`)
        .join(' | ')}`,
      redo.length
        ? `RE-DO (fix ONLY this, keep the rest of each shot exactly as it was; download the previous clip GET /api/media/<mediaId>/file to compare): ${redo.map((r) => `shot id ${str(r.shotId)} (previous ${str(r.mediaId)}): ${str(r.note).slice(0, 300)}`).join(' | ')}`
        : '',
      'CRAFT: exact shot length (never under 2 s), 30 fps unless the project says 24, the project aspect at full size (1080 wide minimum), After-Effects-level easing (ease in/out, overshoot only where motivated, motion blur on fast moves), no static frame held longer than 0.5 s. REAL screens only: screenshots of the real app / site / product from the brand website or client files — never hand-drawn UI mockups, never warped mockups. Hebrew is right-to-left, spelled exactly like the script, inside safe margins; brand colours and fonts from the brief.',
      'VERIFY before upload: ffprobe (duration, fps, size), then look at frames every 1/4 s — RTL order, nothing cut by the frame edge, no typos, smooth motion.',
      redo.length ? RETAKE : '',
      ...rules,
      'UPLOAD each shot when it passes: the clip POST /api/projects/:id/media/upload?kind=clip&shotId=<id>&source=code-motion (multipart field "file"), and one representative still of it POST /api/projects/:id/media/upload?kind=frame&shotId=<id>&source=code-motion. Keep your work folder under D:\\claude-tools\\motion\\<projectId> (or ~/claude-tools/motion/<projectId> if D: is missing).',
      NEVER,
      'FINAL ANSWER (shown to Ohad): Hebrew, short — which shots were built and uploaded, and anything that failed.',
      resultContract(kind),
    ]);
  }

  if (kind === 'final_qa') {
    const mediaId = str(target.input?.mediaId);
    const round = Number(target.input?.round) || 1;
    const script = narration(productionScript(ctx, projectId));
    return join([
      ...common,
      `TASK: final quality check of the rendered film (media ${mediaId}, round ${round}). Watch it and listen to it like the owner would before it goes to the client. You judge only — do not edit, render, approve or upload anything.`,
      `GET /api/media/${mediaId}/file?download=1 → the film. Also GET /api/projects/:id/edit (the EDL: shots, cut times, captions, music) when it answers, and GET /api/projects/:id/storyboard. Work in D:\\claude-tools\\final-qa\\${mediaId} (or ~/claude-tools/final-qa/${mediaId} if D: is missing) and delete the extracted frames when you finish.`,
      'PICTURE (ffmpeg): frames every 1/8 s wherever a face is on screen, at least 2 frames per second elsewhere, and every cut ±3 frames. Look at them (open the images). Check: anatomy, eyes and blinks, product and logo text letter by letter, no repeated shot (also not as crop / zoom), every shot ≥ 2 s, no frozen frame, no speed-up, no shake or handheld wobble, no black frames, the end card (solid background, logo, centered, fades in).',
      'SOUND (ffmpeg ebur128 / astats): integrated loudness about −14 LUFS and true peak ≤ −1 dB; the voice is never cut at the start or end of a line and never cut inside a word; music sits well under the voice and fades out over the last 2 s (below −35 dB in the last 0.3 s); every sound effect is motivated by something on screen.',
      `CAPTIONS AND TEXT: read every caption and on-screen word letter by letter against the script below (spelling, numbers as digits, brand name "${p.clientName || p.name}"), RTL order, at most 2 lines, inside safe margins, timed to the voice.`,
      script ? `PRODUCTION SCRIPT (narration, one line per scene):\n${script}` : 'There is no approved production script in the system: report that as an issue.',
      STRANGER,
      ...rules,
      'Severity: "fail" for anything the owner would send back; "warn" for taste. level: "edit" (cut, timing, captions, end card, mix), "shot" (the picture of one shot must be made again), "voice", "music". Every issue needs a second (atSec) or shot number and a concrete fix.',
      'FINAL ANSWER (shown to Ohad): Hebrew, short — passed or not, the score, and the 3 most important findings with their second.',
      resultContract(kind),
    ]);
  }

  if (kind === 'edit_fix') {
    const mediaId = str(target.input?.mediaId);
    const issues = JSON.stringify(Array.isArray(target.input?.issues) ? target.input!.issues : []).slice(0, 5000);
    return join([
      ...common,
      `TASK: fix ONLY the listed edit-level findings of the final check (film ${mediaId}, round ${Number(target.input?.round) || 1}) by changing the edit decision list (EDL). The edit worker renders it — do not render, cut or upload video yourself.`,
      `FINDINGS TO FIX: ${issues}`,
      'STEPS: GET /api/projects/:id/edit → the current EDL (save a copy). Change only what each finding needs. Keep everything else byte-identical: approved shots, their order and ranges, the voice, the music and the captions stay as they are unless a finding is about them. Validate with POST /api/projects/:id/edit/lint {"edl": <new EDL>} and fix every "fail" it returns. Then submit POST /api/projects/:id/edit {"edl": <new EDL>, "note": "<Hebrew, one line per change>"} → the new edit run id.',
      'VERIFY: diff the old and the new EDL — every changed key must belong to a listed finding. A finding you cannot fix inside the EDL (it needs a new shot, a new voice take or new music) goes to "unfixable" with the reason.',
      ...rules,
      'FINAL ANSWER (shown to Ohad): Hebrew, short — what you changed and what could not be fixed in the edit.',
      resultContract(kind),
    ]);
  }

  // flight
  return join([
    `You are working for Ohad's AI video studio in the AI Production AP system (project "${p.name}", id ${projectId}). You were started by the system — there is no human in this conversation; do not ask questions.`,
    api,
    'TASK: a pre-flight check of this PC before an unattended production. At most 10 minutes. CHANGE NOTHING: no generation, no uploads, no settings, no clicks on Generate or on anything that spends.',
    `CHECKS (one line each, with what you actually saw):
- chrome: Claude in Chrome is connected (list the tabs).
- higgsfield: higgsfield.ai is signed in (open it in a NEW tab; the account menu is visible, no login page).
- unlimited: open the image generator with Nano Banana Pro at 2K and READ the Generate button without clicking it — ok only if it says "Unlimited". Also note the credits balance shown on the page.
- chatgpt: the ChatGPT bridge Chrome (debug port 9333): curl http://127.0.0.1:9333/json/list — ok when a chatgpt.com tab exists that is not a login page.
- disk: free space on C: and D: (ok when the drive used for renders has at least 10 GB free).
- ram: free memory (ok at 2 GB or more).
- elevenlabs: the remaining quota if the ElevenLabs page shows it without signing in again; otherwise ok:true with detail "not checked".`,
    'Close every tab you opened.',
    'FINAL ANSWER (shown to Ohad): Hebrew, 3 short lines — what is ready and what he must fix before the run.',
    resultContract('flight'),
  ]);
}

/* ---------- קריאת התוצאה ---------- */

const LABEL = /[`*]{0,3}RESULT_JSON[`*]{0,3}\s*[:=]?[ \t]*/g;

/** אובייקט JSON שמתחיל במקום start (סוגריים מאוזנים, מחרוזות בחשבון) → סוף האובייקט, או -1 */
function objectEnd(s: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * מוציא את שורת RESULT_JSON מהתשובה של Claude: שורה אחת או בלוק מגודר, האחרונה קובעת.
 * מחזיר את הטקסט לאוהד בלי השורות האלה, את האובייקט (או null), ושגיאה כשהאחרונה פגומה.
 */
export function parseAgentResult(raw: string): { text: string; data: Record<string, unknown> | null; error: string } {
  const src = String(raw ?? '');
  const segs: Array<{ from: number; to: number; body: string | null }> = [];
  for (const m of src.matchAll(LABEL)) {
    const from = m.index!;
    let at = from + m[0].length;
    while (src[at] === '\r' || src[at] === '\n' || src[at] === ' ' || src[at] === '\t') at++;
    let body: string | null = null;
    let to = src.indexOf('\n', at);
    if (to < 0) to = src.length;
    if (src.startsWith('```', at)) {
      const open = src.indexOf('\n', at);
      const close = open < 0 ? -1 : src.indexOf('```', open);
      if (close >= 0) {
        body = src.slice(open + 1, close).trim();
        to = close + 3;
      }
    } else if (src[at] === '{') {
      const end = objectEnd(src, at);
      if (end > 0) {
        body = src.slice(at, end);
        to = end;
      }
    }
    // תווית בתוך גדר פתוחה (```json\nRESULT_JSON: {...}\n```): גם הגדר יוצאת
    const before = src.slice(0, from).match(/```[a-z]*\s*$/i);
    const after = src.slice(to).match(/^\s*```/);
    segs.push({ from: before ? from - before[0].length : from, to: before && after ? to + after[0].length : to, body });
  }
  if (!segs.length) return { text: src.trim(), data: null, error: '' };
  let text = '';
  let last = 0;
  for (const s of segs) {
    if (s.from < last) continue;
    text += src.slice(last, s.from);
    last = s.to;
  }
  text = (text + src.slice(last)).replace(/\n{3,}/g, '\n\n').trim();
  const body = segs[segs.length - 1].body;
  if (body === null) return { text, data: null, error: 'אחרי RESULT_JSON לא היה אובייקט JSON' };
  try {
    const v = JSON.parse(body) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { text, data: null, error: 'RESULT_JSON הוא לא אובייקט' };
    return { text, data: v as Record<string, unknown>, error: '' };
  } catch (e) {
    return { text, data: null, error: `RESULT_JSON לא תקין: ${e instanceof Error ? e.message.slice(0, 120) : 'JSON'}` };
  }
}
