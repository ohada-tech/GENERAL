/** מיגרציות לפי סדר. לעולם לא לשנות מיגרציה קיימת — רק להוסיף חדשה. */
export const MIGRATIONS: string[] = [
  /* v1 */ `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    client_name TEXT NOT NULL DEFAULT '',
    brief TEXT NOT NULL DEFAULT '{}',
    brief_completed_at TEXT,
    settings TEXT NOT NULL DEFAULT '{}',
    pipeline_state TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE script_versions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    parent_id TEXT,
    source TEXT NOT NULL,
    provider TEXT,
    model TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    content TEXT NOT NULL,
    change_note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, version)
  );

  CREATE TABLE storyboards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    script_version_id TEXT NOT NULL REFERENCES script_versions(id),
    source TEXT NOT NULL,
    provider TEXT,
    model TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    approved_at TEXT,
    approved_by TEXT,
    UNIQUE (project_id, version)
  );

  CREATE TABLE shots (
    id TEXT PRIMARY KEY,
    storyboard_id TEXT NOT NULL REFERENCES storyboards(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    fields TEXT NOT NULL,
    approval TEXT NOT NULL DEFAULT 'pending',
    revision_note TEXT NOT NULL DEFAULT '',
    preview_asset_id TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_shots_storyboard ON shots(storyboard_id, number);

  CREATE TABLE refs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    image_url TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'other',
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'candidate',
    verification TEXT NOT NULL DEFAULT 'unverified',
    match_score REAL,
    quality_score REAL,
    rights_note TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_refs_shot ON refs(shot_id);

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    decision TEXT NOT NULL,
    by TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_approvals_subject ON approvals(subject_type, subject_id);

  CREATE TABLE comments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    actor TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_events_project ON events(project_id, created_at);

  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    mode TEXT NOT NULL DEFAULT 'automatic',
    payload TEXT NOT NULL DEFAULT '{}',
    result TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    last_error TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    triggered_by TEXT,
    run_after TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    heartbeat_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_jobs_status ON jobs(status, run_after);

  CREATE TABLE job_attempts (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    ok INTEGER,
    error TEXT
  );

  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link TEXT NOT NULL DEFAULT '',
    dedupe_key TEXT UNIQUE,
    read_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE blockers (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    reason TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    dedupe_key TEXT UNIQUE,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    stored_path TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'file',
    created_at TEXT NOT NULL
  );
  `,
  /* v2 — מעקב זמן עבודה */ `
  CREATE TABLE time_entries (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    stage TEXT NOT NULL DEFAULT 'brief',
    started_at TEXT NOT NULL,
    ended_at TEXT,
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'timer',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_time_project ON time_entries(project_id, started_at);
  -- לכל היותר טיימר אחד רץ בכל רגע
  CREATE UNIQUE INDEX idx_time_single_running ON time_entries((1)) WHERE ended_at IS NULL;
  `,
  /* v3 — הפקה אוטומטית (05–09): תוצרי מדיה ואישורי שלבים */ `
  CREATE TABLE media (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT REFERENCES shots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'generating',
    provider TEXT NOT NULL DEFAULT 'kie',
    model TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    params TEXT NOT NULL DEFAULT '{}',
    asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    duration_sec REAL,
    cost_credits REAL,
    error TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_media_project ON media(project_id, kind, created_at);
  CREATE INDEX idx_media_shot ON media(shot_id, kind, version);

  CREATE TABLE stage_gates (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    started_at TEXT,
    approved_at TEXT,
    approved_by TEXT,
    note TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (project_id, stage)
  );
  `,
  /* v4 — למידה: הערות ואישורים → כללים שנכנסים לפרומפטים */ `
  CREATE TABLE feedback (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    client TEXT NOT NULL DEFAULT '',
    area TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'revision',
    text TEXT NOT NULL,
    distilled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_feedback_pending ON feedback(distilled, created_at);

  CREATE TABLE lessons (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL DEFAULT 'global',
    area TEXT NOT NULL DEFAULT 'general',
    text TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'learned',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  /* v5 — ספר הידע: הסקילים שלימדת את Claude, מזוקקים להנחיות הפקה */ `
  CREATE TABLE skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    digest TEXT NOT NULL DEFAULT '',
    areas TEXT NOT NULL DEFAULT '[]',
    clients TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL DEFAULT 50,
    active INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'claude',
    digest_status TEXT NOT NULL DEFAULT 'pending',
    digest_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  /* v6 — מספור גרסאות תסריט major.minor (v6.1 לשינוי קטן) */ `
  ALTER TABLE script_versions ADD COLUMN major INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE script_versions ADD COLUMN minor INTEGER NOT NULL DEFAULT 0;
  `,
  /* v7 — דגלים לתיקונים חד-פעמיים */ `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  /* v8 — צ'אט "שינויים במערכת": בקשות שלך ותשובות של Claude (המפתח) */ `
  CREATE TABLE dev_messages (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    attachments TEXT NOT NULL DEFAULT '[]',
    reply_to TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_dev_messages_created ON dev_messages(created_at);
  `,
  /* v9 — ייבוא הערות לקוח (Google Doc / Word / טקסט) ← תיקון תסריט */ `
  CREATE TABLE client_feedback (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    base_version_id TEXT NOT NULL,
    result_version_id TEXT,
    source TEXT NOT NULL,
    source_name TEXT NOT NULL DEFAULT '',
    detected_label TEXT,
    items TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_client_feedback_project ON client_feedback(project_id, created_at);
  `,
  /* v10 — תרגום תסריט לתצוגה (נשמר לפי גרסה ושפה) */ `
  CREATE TABLE script_translations (
    version_id TEXT NOT NULL,
    lang TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (version_id, lang)
  );
  `,
  /* v11 — מחיקת גרסת תסריט = הסתרה (ניתן לשחזר; ההיסטוריה וההפניות נשמרות) */ `
  ALTER TABLE script_versions ADD COLUMN deleted_at TEXT;
  `,
  /* v12 — דעה של ChatGPT על הערות הלקוח, לפני שמשנים את התסריט (JSON) */ `
  ALTER TABLE client_feedback ADD COLUMN review TEXT;
  `,
  /* v13 — שיחות עם הלקוח: הקלטה ← תמלול (Scribe) ← הערות לתסריט */ `
  CREATE TABLE client_calls (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    language TEXT NOT NULL DEFAULT '',
    duration_sec REAL NOT NULL DEFAULT 0,
    transcript TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_client_calls_project ON client_calls(project_id, created_at);
  ALTER TABLE client_feedback ADD COLUMN call_id TEXT;
  `,
  /* v14 — "שלח ללקוח": קישור פרטי לתסריט (בלי התחברות), עם מעקב צפיות */ `
  CREATE TABLE share_links (
    token TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    script_version_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    lang TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    view_count INTEGER NOT NULL DEFAULT 0,
    last_viewed_at TEXT
  );
  CREATE INDEX idx_share_links_version ON share_links(script_version_id, created_at);
  CREATE INDEX idx_share_links_project ON share_links(project_id, created_at);
  `,
  /* v15 — "נמסר ללקוח": פרויקט שההפקה שלו נעשתה מחוץ למערכת (סשן Claude, קאפקאט) והסרטון אושר */ `
  ALTER TABLE projects ADD COLUMN delivered_at TEXT;
  ALTER TABLE projects ADD COLUMN delivered_note TEXT NOT NULL DEFAULT '';
  `,
  /* v16 — אוהד ביקש להסיר את חסמי "אין התקדמות מאז…": סוגרים את כל הקיימים ואת ההתראות שלהם */ `
  UPDATE blockers SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE source = 'stalled' AND resolved_at IS NULL;
  UPDATE notifications SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE dedupe_key LIKE 'project.stalled:%' AND read_at IS NULL;
  `,
  /* v17 — עלות לכל פרויקט: קרדיטים בהיגספילד וטוקנים של Claude Code (מסונכרן מהמחשב של אוהד) */ `
  CREATE TABLE project_usage (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    hf_credits REAL NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    week_weight REAL NOT NULL DEFAULT 0,
    sessions INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  `,
  /* v18 — סבבי תיקונים אחרי מסירה ללקוח */ `
  CREATE TABLE revision_rounds (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    items TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT '',
    opened_at TEXT NOT NULL,
    closed_at TEXT,
    close_note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX idx_revision_rounds_project ON revision_rounds(project_id, number);
  `,
  /* v19 — הרצה בהיגספילד בלחיצת כפתור (העובד המקומי מריץ את ה-CLI) */ `
  CREATE TABLE hf_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    scope TEXT NOT NULL,
    status TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    credits REAL NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    requested_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX idx_hf_runs_status ON hf_runs(status, requested_at);
  `,
  /* v20 — משימות ל-Claude Code במחשב של אוהד, מכפתור במערכת */ `
  CREATE TABLE agent_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    stage TEXT NOT NULL,
    scope TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    log TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '',
    requested_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX idx_agent_tasks_status ON agent_tasks(status, requested_at);
  `,
  /* v21 — הרצה בהיגספילד לשוטים נבחרים ובכמה טייקים (תיקון / וריאציות) */ `
  ALTER TABLE hf_runs ADD COLUMN shot_ids TEXT;
  ALTER TABLE hf_runs ADD COLUMN variants INTEGER NOT NULL DEFAULT 1;
  `,
  /* v22 — הנפשת שוטי פנים לחוד בקרדיטים, עם מודל הנפשה שנבחר בכפתור */ `
  ALTER TABLE hf_runs ADD COLUMN faces INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE hf_runs ADD COLUMN model TEXT;
  `,
  /* v23 — הנפשה מותאמת: קבוצת שוטים (הכל / פנים / שאר) ומודל נפרד לשוטי פנים ולשאר */ `
  ALTER TABLE hf_runs ADD COLUMN shot_group TEXT;
  ALTER TABLE hf_runs ADD COLUMN face_model TEXT;
  ALTER TABLE hf_runs ADD COLUMN other_model TEXT;
  `,
  /* v24 — איכות הנפשה לבחירה (720p / 1080p / 2K / 4K), לכל הקבוצה ולפנים / שאר לחוד */ `
  ALTER TABLE hf_runs ADD COLUMN resolution TEXT;
  ALTER TABLE hf_runs ADD COLUMN face_resolution TEXT;
  ALTER TABLE hf_runs ADD COLUMN other_resolution TEXT;
  `,
  /* v25 — חדר תיקונים: הערות על גרסת סרטון — לפי שוט, פריים (זמן), קריינות או טקסט, ומשם לסבב תיקונים */ `
  CREATE TABLE review_notes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    media_id TEXT,
    shot_id TEXT,
    shot_number INTEGER,
    kind TEXT NOT NULL,
    at_sec REAL,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    revision_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_review_notes_project ON review_notes(project_id, created_at);
  `,
  /* v26 — משימת Claude לשוטים נבחרים: אילו שוטים (JSON) והאם זו תמונת סטורי בורד — כדי להראות "תמונה חדשה בדרך" ולצרף שוטים לתור */ `
  ALTER TABLE agent_tasks ADD COLUMN shot_ids TEXT;
  ALTER TABLE agent_tasks ADD COLUMN preview INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agent_tasks ADD COLUMN note TEXT NOT NULL DEFAULT '';
  `,
  /* v27 — שוט שתוקן והתמונה החדשה שלו לא נשלחה (הרצה אחרת כבר רצה) — נשלח לבד ברגע שאפשר, לא נשכח */ `
  CREATE TABLE shot_image_retry (
    shot_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    preview INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  `,
  /* v28 — ה-DNA הקריאטיבי: כללי שיקול הדעת של הבעלים (נטענים ב-API, אף פעם לא מהקוד), הראיות לכל כלל, ומסמכים (persona, סוגי סרטונים, הגייה) */ `
  CREATE TABLE dna_rules (
    id TEXT PRIMARY KEY,
    stage TEXT NOT NULL,
    area TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT 'studio',
    strength TEXT NOT NULL DEFAULT 'prefer',
    rule TEXT NOT NULL,
    why TEXT NOT NULL DEFAULT '',
    evidence TEXT NOT NULL DEFAULT '',
    evidence_count INTEGER NOT NULL DEFAULT 1,
    check_text TEXT NOT NULL DEFAULT '',
    check_how TEXT NOT NULL DEFAULT 'text',
    fix TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'review',
    status TEXT NOT NULL DEFAULT 'active',
    owner_edited INTEGER NOT NULL DEFAULT 0,
    conflicts_with TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_dna_rules_stage ON dna_rules(stage, status);
  CREATE TABLE dna_docs (key TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE dna_evidence (
    id TEXT PRIMARY KEY,
    rule_id TEXT NOT NULL REFERENCES dna_rules(id) ON DELETE CASCADE,
    project_id TEXT,
    feedback_id TEXT,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_dna_evidence_rule ON dna_evidence(rule_id);
  ALTER TABLE feedback ADD COLUMN dna_seen INTEGER NOT NULL DEFAULT 0;
  UPDATE feedback SET dna_seen = 1;
  CREATE TABLE lessons_history (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    old_count INTEGER NOT NULL,
    new_count INTEGER NOT NULL,
    old TEXT NOT NULL
  );
  `,
  /* v29 — הטייס האוטומטי: שאלות מקדימות, הרצות, יומן, דוחות איכות, דופק של העובדים המקומיים והרצות עריכה */ `
  CREATE TABLE preflight (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    answers TEXT NOT NULL DEFAULT '{}',
    gaps TEXT NOT NULL DEFAULT '[]',
    gaps_at TEXT,
    policy TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE autopilot_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    step TEXT NOT NULL,
    waiting_for TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    policy TEXT NOT NULL,
    question TEXT,
    state TEXT NOT NULL DEFAULT '{}',
    spent_credits REAL NOT NULL DEFAULT 0,
    waiting_since TEXT,
    next_tick_at TEXT,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_autopilot_runs_project ON autopilot_runs(project_id, started_at);
  CREATE UNIQUE INDEX uq_autopilot_active ON autopilot_runs(project_id) WHERE status IN ('running','waiting','paused');
  CREATE TABLE autopilot_log (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    step TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    action_key TEXT,
    data TEXT
  );
  CREATE INDEX idx_autopilot_log_run ON autopilot_log(run_id, at);
  CREATE UNIQUE INDEX uq_autopilot_action ON autopilot_log(run_id, action_key) WHERE action_key IS NOT NULL;
  CREATE TABLE autopilot_decisions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    key TEXT NOT NULL,
    gate TEXT NOT NULL,
    type TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    recommended TEXT NOT NULL DEFAULT '',
    why TEXT NOT NULL DEFAULT '',
    chosen TEXT NOT NULL DEFAULT '',
    by_whom TEXT NOT NULL DEFAULT '',
    chips TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    agreed INTEGER,
    critical INTEGER NOT NULL DEFAULT 0,
    asked_at TEXT NOT NULL,
    answered_at TEXT
  );
  CREATE INDEX idx_autopilot_decisions_gate ON autopilot_decisions(gate, asked_at);
  CREATE INDEX idx_autopilot_decisions_run ON autopilot_decisions(run_id, asked_at);
  CREATE TABLE quality_reports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    subject_id TEXT NOT NULL DEFAULT '',
    round INTEGER NOT NULL DEFAULT 1,
    passed INTEGER NOT NULL DEFAULT 0,
    verdict TEXT NOT NULL DEFAULT 'fail',
    artifact TEXT NOT NULL DEFAULT '',
    rules_checked TEXT NOT NULL DEFAULT '[]',
    score REAL,
    issues TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL DEFAULT '',
    by_whom TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_quality_reports_subject ON quality_reports(project_id, subject, created_at);
  CREATE TABLE worker_beats (name TEXT PRIMARY KEY, at TEXT NOT NULL, info TEXT NOT NULL DEFAULT '');
  ALTER TABLE agent_tasks ADD COLUMN data TEXT;
  ALTER TABLE agent_tasks ADD COLUMN requested_by TEXT NOT NULL DEFAULT '';
  ALTER TABLE agent_tasks ADD COLUMN input TEXT;
  ALTER TABLE agent_tasks ADD COLUMN beat_at TEXT;
  ALTER TABLE agent_tasks ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agent_tasks ADD COLUMN autopilot_run TEXT;
  ALTER TABLE hf_runs ADD COLUMN requested_by TEXT NOT NULL DEFAULT '';
  ALTER TABLE hf_runs ADD COLUMN autopilot_run TEXT;
  ALTER TABLE hf_runs ADD COLUMN beat_at TEXT;
  ALTER TABLE hf_runs ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE hf_run_items (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES hf_runs(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    shot_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    variant INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'queued',
    provider_job_id TEXT,
    result_url TEXT,
    media_id TEXT,
    est_credits REAL NOT NULL DEFAULT 0,
    credits REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    submitted_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(run_id, shot_id, variant)
  );
  CREATE INDEX idx_hf_run_items_project ON hf_run_items(project_id, status);
  ALTER TABLE media ADD COLUMN source_key TEXT;
  CREATE UNIQUE INDEX uq_media_source_key ON media(project_id, kind, source_key) WHERE source_key IS NOT NULL;
  CREATE TABLE edit_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 1,
    edl TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    log TEXT NOT NULL DEFAULT '',
    report TEXT,
    media_id TEXT,
    error TEXT NOT NULL DEFAULT '',
    edl_hash TEXT NOT NULL DEFAULT '',
    worker TEXT NOT NULL DEFAULT '',
    requeued INTEGER NOT NULL DEFAULT 0,
    autopilot_run TEXT,
    requested_by TEXT NOT NULL DEFAULT '',
    requested_at TEXT NOT NULL,
    started_at TEXT,
    beat_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX idx_edit_runs_status ON edit_runs(status, requested_at);
  CREATE TABLE sound_effects (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    seconds REAL NOT NULL DEFAULT 2,
    status TEXT NOT NULL DEFAULT 'queued',
    asset_id TEXT,
    shot_id TEXT,
    offset_sec REAL NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_sound_effects_project ON sound_effects(project_id, created_at);
  CREATE TABLE action_log (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    project_id TEXT,
    ref TEXT NOT NULL DEFAULT '',
    status INTEGER NOT NULL
  );
  CREATE INDEX idx_action_log_at ON action_log(at);
  CREATE INDEX idx_action_log_project ON action_log(project_id, at);
  `,
  /* v30 — "מחכה לך" לפי סשן: התראה נסגרת לבד כשאוהד עונה באותו סשן */ `
  ALTER TABLE notifications ADD COLUMN session TEXT;
  `,
  /* v31 — המודל של כל פריט ביומן ההוצאות של היגספילד: תקרה לכל משפחת מודלים (Seedance / Kling / תמונה) */ `
  ALTER TABLE hf_run_items ADD COLUMN model TEXT;
  UPDATE hf_run_items SET model = 'image' WHERE model IS NULL AND kind = 'frame';
  UPDATE hf_run_items SET model = (SELECT NULLIF(TRIM(json_extract(s.fields, '$.animationModel')), '') FROM shots s WHERE s.id = hf_run_items.shot_id)
    WHERE model IS NULL AND kind = 'clip';
  ALTER TABLE autopilot_decisions ADD COLUMN stop TEXT;
  `,
  /* v32 — קרדיטים של KIE שנוצלו בסשנים (מחוץ למערכת), לפי פרויקט — מגיע מ-usage-sync */ `
  ALTER TABLE project_usage ADD COLUMN kie_credits REAL NOT NULL DEFAULT 0;
  `,
  /* v33 — זמן עבודה בסשנים (צ'אט) לכל פרויקט: רצפי פעילות [התחלה, סוף] מהיומנים — מגיע מ-usage-sync */ `
  ALTER TABLE project_usage ADD COLUMN activity TEXT NOT NULL DEFAULT '[]';
  `,
  /* v34 — הזמן של אוהד בסשנים (רק הודעות שהוא כתב), בנפרד מזמן ש-Claude עבד לבד */ `
  ALTER TABLE project_usage ADD COLUMN human_activity TEXT NOT NULL DEFAULT '[]';
  `,
  /* v35 — חדר תיקונים: אישור שוט בגרסה של הסרטון (media_id '' = בלי גרסה) */ `
  CREATE TABLE review_approvals (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    media_id TEXT NOT NULL DEFAULT '',
    shot_id TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    PRIMARY KEY (project_id, media_id, shot_id)
  );
  `,
  /* v36 — משימה שנפלה באמצע ממשיכה מהשלב שנפל: תשובות שכבר התקבלו נשמרות לניסיון החוזר (ראו step-cache.ts) */ `
  CREATE TABLE job_step_cache (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (job_id, key)
  );
  `,
  /* v37 — טייק שנמחק מהסטורי בורד: מה שהוא עלה נשאר בחשבון התקציב והעלות, הגרסה שלו לא חוזרת, והקובץ שלו לא חוזר לספרייה */ `
  CREATE TABLE deleted_media (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT,
    kind TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    provider TEXT NOT NULL,
    asset_id TEXT,
    spent_credits REAL NOT NULL DEFAULT 0,
    cost_credits REAL,
    deleted_at TEXT NOT NULL
  );
  CREATE INDEX idx_deleted_media_project ON deleted_media(project_id, kind);
  `,
  /* לייק על טייק (אוהד 14.12: "סימון לייק על טייקים שאהבתי") — סימון אישי, לא משנה סטטוס או בחירה */ `
  ALTER TABLE media ADD COLUMN liked INTEGER NOT NULL DEFAULT 0;
  `,
  /* מעקב מול הלקוח (אוהד 14.12): "נשלח ללקוח" שסומן ידנית — וואטסאפ, Word, מייל — בנוסף לקישורים של "שלח ללקוח" */ `
  CREATE TABLE script_sends (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    script_version_id TEXT NOT NULL,
    via TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    sent_at TEXT NOT NULL
  );
  CREATE INDEX idx_script_sends_project ON script_sends(project_id, sent_at);
  `,
  /* מילים של הלקוח (אוהד 20.12): מתי כתב/הקליט, ועל איזו גרסה — כשזה ידוע במפורש */ `
  ALTER TABLE client_feedback ADD COLUMN received_at TEXT;
  ALTER TABLE client_feedback ADD COLUMN about_version_id TEXT;
  `,
  /* לב אדום על תסריט (אוהד 23.12: "לסמן תסריט כמועדף") — סימון אישי, לא משנה סטטוס או אישור */ `
  ALTER TABLE script_versions ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;
  `,
  /* קישור לתסריט ב-Google Docs (אוהד 23.12: "לשלוח קישור ישיר לתסריט בדוקס ולסמן שנשלח") */ `
  ALTER TABLE script_versions ADD COLUMN doc_url TEXT NOT NULL DEFAULT '';
  `,
  /* עמוד אחד לכל לקוח (25.12): קישור קבוע לפרויקט, עם מה שאוהד פרסם. author בהערה = כתב אותה הלקוח בעמוד */ `
  CREATE TABLE client_pages (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL,
    approvals TEXT NOT NULL DEFAULT '{}',
    active INTEGER NOT NULL DEFAULT 1,
    view_count INTEGER NOT NULL DEFAULT 0,
    last_viewed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE review_notes ADD COLUMN author TEXT NOT NULL DEFAULT '';
  `,
  /* הסתרת שוט (אוהד 27.12: "תוסיף הסתר לשוטים") — יוצא מהסטורי בורד ומההפקה בלי להימחק */ `
  ALTER TABLE shots ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  `,
  /* חדר עריכה (אוהד 31.12: "כמו שעשינו לרול מרקט"): כמה פריימים כל שוט מופיע. draft = בעבודה, sent = לפי זה מרכיבים */ `
  CREATE TABLE edit_cuts (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    draft TEXT,
    sent TEXT,
    sent_at TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  /* פרומפטי הנפשה (אוהד 31.12: תקציר בעברית שאפשר לתקן, והפרומפט משתנה בהתאם; לסרט המלא ולכל שוט). shot_id ריק = הסרט המלא */ `
  CREATE TABLE motion_plans (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    base_summary TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT '',
    seconds REAL NOT NULL DEFAULT 0,
    credits REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ready',
    error TEXT NOT NULL DEFAULT '',
    changed TEXT NOT NULL DEFAULT '[]',
    run TEXT NOT NULL DEFAULT '',
    first_run TEXT NOT NULL DEFAULT '',
    fixed_at TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, shot_id)
  );
  `,
  /* לאיזו תמונה נכתב פרומפט ההנפשה (31.12: פיילוט של 40 קרדיטים רץ על טייק שכבר הוחלף). בשוט: מזהה הקובץ; בסרט המלא: JSON של שוט ← קובץ */ `
  ALTER TABLE motion_plans ADD COLUMN image_key TEXT NOT NULL DEFAULT '';
  `,
];
