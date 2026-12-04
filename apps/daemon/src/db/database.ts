import { Database } from "bun:sqlite";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import {
  newId,
  type AgentRecord,
  type AgentScope,
  type AgentStatus,
  type AnnotationAnchor,
  type AnnotationRecord,
  type AnnotationStatus,
  type ArtifactLeaseRecord,
  type AutonomyLevel,
  type BotEvolutionRecord,
  type BotEvolutionSnapshot,
  type BotEvolutionTriggerKind,
  type BotFeedbackRating,
  type BotFeedbackRecord,
  type BotFeedbackSourceRole,
  type BotPerformanceMetrics,
  type BotProfileRecord,
  type BudgetPolicyRecord,
  type BudgetScopeType,
  type CrewMemberSpec,
  type CrewRecord,
  type CrossTeamAuditRecord,
  type CrossTeamAuditStatus,
  type McpServerConfigRecord,
  type McpServerTransport,
  type McpToolSchemaEntry,
  type ProviderInstanceAuthMode,
  type ProviderInstanceAuthStatus,
  type ProviderInstanceConfig,
  type ProviderInstanceDriver,
  type TeamChatMessageRecord,
  type TypedEscalationOption,
  type DebateMessageRecord,
  type DebateRecord,
  type DebateStatus,
  type DecisionAssumption,
  type DecisionOption,
  type DecisionRecommendation,
  type DecisionSecondOpinion,
  type EngagementRole,
  type EscalationKind,
  type EscalationRecord,
  type EscalationResumePolicy,
  type EscalationState,
  type FailurePolicy,
  type HtirSpanRecord,
  type MemoryFactRecord,
  type MemoryKind,
  type MemoryRelation,
  type PermissionGrantRecord,
  type PermissionGrantScope,
  type ProjectEngagementRecord,
  type ProjectEngagementStatus,
  type ProjectRecord,
  type ReasoningEffort,
  type RiskTier,
  type RouteTarget,
  type RuntimeKind,
  type ScheduleKind,
  type ScheduleMisfirePolicy,
  type ScheduleOverlapPolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleRunStatus,
  type ScheduleStatus,
  type SealOrder,
  type SelfModKind,
  type SelfModProposalRecord,
  type SelfModStatus,
  type SkillEventRecord,
  type SkillRecord,
  type SkillSource,
  type TaskRecord,
  type TaskSpecNode,
  type TaskStatus,
  type TeamBlueprintRecord,
  type TimelineItem,
  type UsageLedgerRecord,
  type VerificationCheckResult,
  type VerificationReportRecord,
  type VerificationVerdict,
} from "@bot-factory/shared";
import { isPidAlive, isWindowsProcessMatchingHint } from "../utils/fsUtil";
import { expectDefined } from "../utils/assertions";

export const CURRENT_SCHEMA_VERSION = 8;

export interface PersistedTeamGoalRow {
  goalId: string;
  projectId: string;
  goal: string;
  status: "active" | "completed" | "blocked";
  autonomyLevel?: AutonomyLevel;
  reasoningEffort?: ReasoningEffort;
  taskIds: string[];
  reported: boolean;
  crewId?: string | null;
  engagementId?: string | null;
  lane?: "quick" | "crew";
  scheduleId?: string | null;
  budgetUsd?: number | null;
  failurePolicy?: FailurePolicy;
  completedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxEffectRow {
  id: string;
  effectType: string;
  payload: Record<string, unknown>;
  status: "pending" | "running" | "done" | "retired" | "dead_letter";
  attempts: number;
  nextAttemptAt: number;
  epoch: number;
  lastError: string | null;
  createdAt: number;
}

export interface SessionRecord {
  id: string;
  agentId: string;
  parentSessionId: string | null;
  systemPrompt: string;
  systemPromptHash: string;
  generation: number;
  tokenIn: number;
  tokenOut: number;
  status: "active" | "idle" | "closed";
  createdAt: number;
  updatedAt: number;
}

export interface AdmissionRow {
  id: string;
  sessionId: string;
  executionGeneration: number;
  inputText: string;
  status: "queued" | "started" | "terminal" | "unknown";
  createdAt: number;
  updatedAt: number;
}

export class StateDatabase {
  public readonly db: Database;
  public readonly epoch: number;
  public readonly instanceId: string;
  private readonly dbPath: string;
  private readonly lockPath: string;
  private ownsLock = false;
  private ftsStale = false;
  private quarantined = false;
  private closed = false;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.lockPath = `${dbPath}.writer.lock`;
    this.acquireWriterLock();

    let openedDb: Database | null = null;
    try {
      openedDb = new Database(dbPath, { create: true, strict: false });
      this.db = openedDb;
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");

      this.instanceId = newId("inst");
      this.migrate();
      this.epoch = this.bumpRuntimeEpoch();
      this.checkAndRecoverFtsOnBoot();
    } catch (err) {
      try {
        openedDb?.close(false);
      } catch {
        // ignore close failure during failed boot
      }
      this.releaseWriterLock();
      throw err;
    }
  }

  private releaseWriterLock(): void {
    if (this.ownsLock && existsSync(this.lockPath)) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
      this.ownsLock = false;
    }
  }

  private tryCreateExclusiveLock(): boolean {
    const exeHint = basename(process.execPath).replace(/\.exe$/i, "") || "bun";
    const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), exeHint });
    const tmpLock = `${this.lockPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      const fd = openSync(tmpLock, "wx");
      try {
        writeFileSync(fd, payload, "utf8");
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(tmpLock, this.lockPath);
        this.ownsLock = true;
        return true;
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") return false;
        // Fallback for filesystems without hardlink support
        const wxFd = openSync(this.lockPath, "wx");
        try {
          writeFileSync(wxFd, payload, "utf8");
        } finally {
          closeSync(wxFd);
        }
        this.ownsLock = true;
        return true;
      } finally {
        try {
          unlinkSync(tmpLock);
        } catch {
          // ignore
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") return false;
      throw err;
    }
  }

  private isLockHolderAlive(holderPid: number, holderStartedAt: number | null, exeHint: string | null): boolean {
    if (!isPidAlive(holderPid)) return false;
    if (holderPid === process.pid) return true;
    return isWindowsProcessMatchingHint(holderPid, exeHint ?? "bun", holderStartedAt, 15_000);
  }

  private acquireWriterLock(): void {
    if (this.tryCreateExclusiveLock()) return;

    // Inspect existing lock file to see if holder is still alive (or stale from an unclean crash / recycled PID)
    let holderPid: number | null = null;
    let holderStartedAt: number | null = null;
    let holderExeHint: string | null = null;
    try {
      const raw = JSON.parse(readFileSync(this.lockPath, "utf8")) as {
        pid?: unknown;
        startedAt?: unknown;
        exeHint?: unknown;
      };
      if (typeof raw.pid === "number") holderPid = raw.pid;
      if (typeof raw.startedAt === "number") holderStartedAt = raw.startedAt;
      if (typeof raw.exeHint === "string") holderExeHint = raw.exeHint;
    } catch {
      // Unreadable or empty lock file -> treat as stale if removable
    }

    if (holderPid !== null && this.isLockHolderAlive(holderPid, holderStartedAt, holderExeHint)) {
      throw new Error(`database_writer_lock_held: another daemon instance is active (pid=${holderPid})`);
    }

    // Stale lock from dead PID or recycled non-daemon PID -> clear and atomically re-acquire once
    try {
      unlinkSync(this.lockPath);
    } catch {
      // ignore race
    }
    if (!this.tryCreateExclusiveLock()) {
      throw new Error(`database_writer_lock_held: unable to acquire exclusive lock on ${this.lockPath}`);
    }
  }

  private assertWritable(): void {
    if (this.quarantined) {
      throw new Error("StateDatabase is quarantined due to SQLITE_CORRUPT");
    }
    const row = this.db.query("SELECT epoch FROM runtime_meta WHERE id = 1").get() as { epoch: number } | null;
    if (!row || row.epoch !== this.epoch) {
      throw new Error(`stale_epoch: expected ${this.epoch}, got ${row?.epoch ?? "none"}`);
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.some((r) => r.name === column);
  }

  private ensureColumn(table: string, column: string, definitionSql: string): void {
    if (!this.hasColumn(table, column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql};`);
    }
  }

  private migrate(): void {
    const metaExists = this.db
      .query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'runtime_meta'")
      .get() as { ok: number } | null;
    const prevMeta = metaExists
      ? (this.db.query("SELECT schema_version, fts_stale FROM runtime_meta WHERE id = 1").get() as {
          schema_version: number;
          fts_stale: number;
        } | null)
      : null;

    if (prevMeta && Number(prevMeta.schema_version) < CURRENT_SCHEMA_VERSION) {
      if (this.dbPath !== ":memory:" && existsSync(this.dbPath)) {
        try {
          // P2 #4: Flush WAL frames into the main database file before taking the pre-migration backup.
          this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          copyFileSync(this.dbPath, `${this.dbPath}.pre-v${CURRENT_SCHEMA_VERSION}-${Date.now()}.bak`);
        } catch {
          // best-effort pre-migration backup
        }
      }
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        epoch INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 8,
        instance_id TEXT NOT NULL,
        daemon_pid INTEGER NOT NULL,
        fts_stale INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        routing_overrides_json TEXT NOT NULL DEFAULT '{}',
        verify_checks_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        parent_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        runtime_type TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        worktree_path TEXT,
        worktree_branch TEXT,
        pid INTEGER,
        active_session_id TEXT,
        last_summary TEXT,
        turn_counter INTEGER NOT NULL DEFAULT 0,
        depth INTEGER NOT NULL DEFAULT 0,
        subagent_mode TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        system_prompt TEXT NOT NULL,
        system_prompt_hash TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        token_in INTEGER NOT NULL DEFAULT 0,
        token_out INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_admissions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
        execution_generation INTEGER NOT NULL DEFAULT 1,
        input_text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','started','terminal','unknown')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'message',
        role TEXT NOT NULL,
        sender_agent_id TEXT,
        sender_role TEXT,
        title TEXT,
        content TEXT NOT NULL,
        tool_call_id TEXT,
        tool_status TEXT,
        exit_code INTEGER,
        file_path TEXT,
        diff_preview TEXT,
        checkpoint_ref TEXT,
        duration_ms INTEGER,
        started_at INTEGER,
        finished_at INTEGER,
        active INTEGER NOT NULL DEFAULT 1,
        compacted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_agent_seq ON messages(agent_id, created_at);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        spec_md TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('backlog','ready','claimed','in_review','completed','verified','merged','blocked','awaiting_human')) DEFAULT 'ready',
        priority INTEGER NOT NULL DEFAULT 3,
        assigned_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        source_annotation_id TEXT,
        worktree_branch TEXT,
        handoff_path TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        auto_retry_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);

      CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK(target_type IN ('doc','image','model_3d','web')),
        file_path TEXT NOT NULL,
        anchor_json TEXT NOT NULL,
        comment TEXT NOT NULL,
        snapshot_data_url TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        linked_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_annotations_project ON annotations(project_id, status);

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'queued',
        dream_status TEXT NOT NULL DEFAULT 'pending',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL,
        position INTEGER NOT NULL,
        text TEXT NOT NULL,
        UNIQUE(doc_id, position)
      );

      CREATE TABLE IF NOT EXISTS memory_facts (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        namespace TEXT NOT NULL,
        doc_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
        entity TEXT NOT NULL DEFAULT 'general',
        fact_text TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','episode')),
        version INTEGER NOT NULL DEFAULT 1,
        is_latest INTEGER NOT NULL DEFAULT 1,
        is_forgotten INTEGER NOT NULL DEFAULT 0,
        is_inference INTEGER NOT NULL DEFAULT 0,
        is_static INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0.85,
        valid_from INTEGER NOT NULL,
        forget_after INTEGER,
        forget_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mem_ns_live ON memory_facts(namespace, is_latest, is_forgotten);

      CREATE TABLE IF NOT EXISTS memory_edges (
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        rel TEXT NOT NULL CHECK(rel IN ('updates','extends','derives')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(src_id, dst_id, rel)
      );

      CREATE TABLE IF NOT EXISTS memory_embeddings (
        fact_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        turn_num INTEGER NOT NULL,
        ref_name TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(scope_key, turn_num)
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        topic TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS command_receipts (
        command_id TEXT PRIMARY KEY,
        command_type TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_effects (
        id TEXT PRIMARY KEY,
        effect_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        epoch INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status_next ON outbox_effects(status, next_attempt_at);

      CREATE TABLE IF NOT EXISTS inbox_notices (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        project_id TEXT,
        agent_id TEXT,
        message TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS debates (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        topic TEXT NOT NULL,
        reason TEXT NOT NULL,
        participant_agent_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK(status IN ('open','escalated','resolved')) DEFAULT 'open',
        round_count INTEGER NOT NULL DEFAULT 0,
        max_rounds INTEGER NOT NULL DEFAULT 3,
        escalated_to_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        resolution_summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_debates_project_status ON debates(project_id, status);

      CREATE TABLE IF NOT EXISTS debate_messages (
        id TEXT PRIMARY KEY,
        debate_id TEXT NOT NULL REFERENCES debates(id) ON DELETE CASCADE,
        round_num INTEGER NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        position TEXT NOT NULL,
        evidence TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_debate_messages_debate ON debate_messages(debate_id, round_num, created_at);

      CREATE TABLE IF NOT EXISTS verifications (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        target_kind TEXT NOT NULL CHECK(target_kind IN ('task','selfmod')),
        target_id TEXT NOT NULL,
        author_agent_id TEXT,
        author_provider TEXT,
        verifier_agent_id TEXT NOT NULL,
        verifier_session_id TEXT NOT NULL,
        verifier_provider TEXT NOT NULL,
        verifier_model TEXT NOT NULL,
        cross_family INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL CHECK(verdict IN ('pass','fail','needs_human')),
        summary TEXT NOT NULL,
        checks_json TEXT NOT NULL DEFAULT '[]',
        findings_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_verifications_target ON verifications(target_kind, target_id, created_at);

      CREATE TABLE IF NOT EXISTS self_mod_proposals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('plugin','config_patch')),
        target_id TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        author_agent_id TEXT,
        staging_path TEXT NOT NULL,
        live_path TEXT NOT NULL,
        backup_path TEXT,
        content_sha256 TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('staged','verifying','verified','rejected','promoted','rolled_back')) DEFAULT 'staged',
        verification_id TEXT,
        verification_summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_selfmod_status ON self_mod_proposals(status, updated_at);

      CREATE TABLE IF NOT EXISTS team_goals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        goal TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','completed','blocked')) DEFAULT 'active',
        autonomy_level TEXT,
        reasoning_effort TEXT,
        reported INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_team_goals_project ON team_goals(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_team_goals_project_status ON team_goals(project_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_inbox_notices_dismissed_created ON inbox_notices(dismissed, created_at);
      CREATE INDEX IF NOT EXISTS idx_events_topic_type_seq ON events(topic, event_type, seq);
      CREATE INDEX IF NOT EXISTS idx_session_admissions_status ON session_admissions(session_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_agent_created ON checkpoints(agent_id, created_at);

      -- Schema v6 tables: Cost & Budget, Durable Escalations, Scheduler, Crews/Blueprints, Leases, Skills, HTIR, Tracked PIDs
      CREATE TABLE IF NOT EXISTS usage_ledger (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        runtime_kind TEXT NOT NULL,
        billing_mode TEXT,
        project_id TEXT,
        mission_id TEXT,
        schedule_id TEXT,
        task_id TEXT,
        agent_id TEXT,
        session_id TEXT,
        token_in INTEGER NOT NULL DEFAULT 0,
        token_out INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_status TEXT NOT NULL DEFAULT 'unpriced',
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_ts ON usage_ledger(ts);
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_project_ts ON usage_ledger(project_id, ts);
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_mission_ts ON usage_ledger(mission_id, ts);
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_schedule_ts ON usage_ledger(schedule_id, ts);
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_task_ts ON usage_ledger(task_id, ts);
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_billing_ts ON usage_ledger(billing_mode, ts);

      CREATE TABLE IF NOT EXISTS budget_policies (
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        soft_usd REAL,
        hard_usd REAL,
        max_turns INTEGER,
        max_byos_calls_per_hour INTEGER,
        kill_switch INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope_type, scope_id)
      );

      CREATE TABLE IF NOT EXISTS escalations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        project_id TEXT,
        mission_id TEXT,
        task_id TEXT,
        agent_id TEXT,
        session_id TEXT,
        risk_tier TEXT NOT NULL DEFAULT 'medium',
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        options_json TEXT NOT NULL DEFAULT '[]',
        steelman_json TEXT NOT NULL DEFAULT '{}',
        assumptions_json TEXT NOT NULL DEFAULT '[]',
        recommendation_json TEXT,
        second_opinion_json TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        decision TEXT,
        decided_by TEXT,
        channel TEXT,
        nonce_hash TEXT,
        resume_policy TEXT NOT NULL DEFAULT 'manual',
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        decided_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_escalations_state_exp ON escalations(state, expires_at);
      CREATE INDEX IF NOT EXISTS idx_escalations_project_state ON escalations(project_id, state, created_at);
      CREATE INDEX IF NOT EXISTS idx_escalations_agent_state ON escalations(agent_id, state);

      CREATE TABLE IF NOT EXISTS permission_grants (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        mission_id TEXT,
        agent_id TEXT,
        perm_class_key TEXT NOT NULL,
        command_hash TEXT,
        scope TEXT NOT NULL,
        granted_by TEXT,
        escalation_id TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_perm_grants_agent ON permission_grants(agent_id, perm_class_key);
      CREATE INDEX IF NOT EXISTS idx_perm_grants_mission ON permission_grants(mission_id, perm_class_key);
      CREATE INDEX IF NOT EXISTS idx_perm_grants_project ON permission_grants(project_id, perm_class_key);

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('cron','once')),
        cron_expr TEXT,
        run_at INTEGER,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        misfire_policy TEXT NOT NULL DEFAULT 'run_once_latest',
        overlap_policy TEXT NOT NULL DEFAULT 'skip_if_running',
        max_catch_up_runs INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        crew_id TEXT,
        blueprint_id TEXT,
        prompt_template TEXT NOT NULL DEFAULT '',
        budget_usd REAL,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_run_status TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(status, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_schedules_project ON schedules(project_id, status);

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        scheduled_for INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        status TEXT NOT NULL DEFAULT 'queued',
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON schedule_runs(schedule_id, scheduled_for);

      CREATE TABLE IF NOT EXISTS bot_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'peer',
        default_provider TEXT,
        default_model TEXT,
        autonomy_level TEXT,
        reasoning_effort TEXT,
        system_prompt_suffix TEXT,
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        seal_order TEXT NOT NULL DEFAULT 'round',
        seal_svg_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS crews (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        lead_profile_id TEXT,
        members_json TEXT NOT NULL DEFAULT '[]',
        default_failure_policy TEXT NOT NULL DEFAULT 'retry_then_escalate',
        default_budget_usd REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crews_project ON crews(project_id, updated_at);

      CREATE TABLE IF NOT EXISTS team_blueprints (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        crew_id TEXT,
        tasks_json TEXT NOT NULL DEFAULT '[]',
        default_failure_policy TEXT NOT NULL DEFAULT 'retry_then_escalate',
        default_budget_usd REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_blueprints_project ON team_blueprints(project_id, updated_at);

      CREATE TABLE IF NOT EXISTS artifact_leases (
        resource_key TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_artifact_leases_task ON artifact_leases(task_id);
      CREATE INDEX IF NOT EXISTS idx_artifact_leases_project_exp ON artifact_leases(project_id, expires_at);

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'general',
        content_md TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'local',
        enabled INTEGER NOT NULL DEFAULT 1,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skill_events (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        project_id TEXT,
        agent_id TEXT,
        task_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_events_skill ON skill_events(skill_id, created_at);

      CREATE TABLE IF NOT EXISTS htir_spans (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        project_id TEXT,
        mission_id TEXT,
        task_id TEXT,
        agent_id TEXT,
        session_id TEXT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'internal',
        status TEXT NOT NULL DEFAULT 'ok',
        start_ts INTEGER NOT NULL,
        end_ts INTEGER,
        attributes_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_htir_spans_trace ON htir_spans(trace_id, start_ts);
      CREATE INDEX IF NOT EXISTS idx_htir_spans_mission ON htir_spans(mission_id, start_ts);

      CREATE TABLE IF NOT EXISTS tracked_pids (
        pid INTEGER PRIMARY KEY,
        agent_id TEXT,
        project_id TEXT,
        role TEXT NOT NULL DEFAULT 'worker',
        command TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        exe_hint TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tracked_pids_agent ON tracked_pids(agent_id);
      CREATE INDEX IF NOT EXISTS idx_tracked_pids_status ON tracked_pids(status);

      -- Schema v7 tables: Engagements, Profile Skills, Feedback, Evolution History, Cross-Team Audits
      CREATE TABLE IF NOT EXISTS project_engagements (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        crew_id TEXT,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'primary',
        lead_agent_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        worktree_prefix TEXT,
        allow_peer_direct_complete INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_project_engagements_project ON project_engagements(project_id, status);

      CREATE TABLE IF NOT EXISTS bot_profile_skills (
        profile_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, skill_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_profile_skills_skill ON bot_profile_skills(skill_id);

      CREATE TABLE IF NOT EXISTS bot_feedback (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        agent_id TEXT,
        project_id TEXT,
        engagement_id TEXT,
        task_id TEXT,
        source_role TEXT NOT NULL,
        source_agent_id TEXT,
        rating TEXT NOT NULL,
        feedback_md TEXT NOT NULL,
        applied_evolution_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_feedback_profile ON bot_feedback(profile_id, created_at);

      CREATE TABLE IF NOT EXISTS bot_evolution_history (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        trigger_ref_id TEXT,
        summary TEXT NOT NULL,
        prev_snapshot_json TEXT NOT NULL,
        next_snapshot_json TEXT NOT NULL,
        scanner_safe INTEGER NOT NULL DEFAULT 1,
        regression_flagged INTEGER NOT NULL DEFAULT 0,
        rolled_back_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_evolution_profile ON bot_evolution_history(profile_id, created_at);

      CREATE TABLE IF NOT EXISTS cross_team_audits (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        builder_engagement_id TEXT NOT NULL,
        reviewer_engagement_id TEXT NOT NULL,
        scope_summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        verdict TEXT,
        findings_md TEXT NOT NULL DEFAULT '',
        feedback_dispatched INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cross_team_audits_project ON cross_team_audits(project_id, updated_at);
    `);

    // Idempotent v2 column upgrades for pre-existing v1 databases
    this.ensureColumn("projects", "verify_checks_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("agents", "turn_counter", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("agents", "depth", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("agents", "subagent_mode", "TEXT");
    this.ensureColumn("tasks", "depends_on_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "auto_retry_count", "INTEGER NOT NULL DEFAULT 0");

    // Idempotent v3 column upgrades for pre-existing v1/v2 databases
    this.ensureColumn("messages", "sender_agent_id", "TEXT");
    this.ensureColumn("messages", "sender_role", "TEXT");

    // Idempotent v4/v5 column upgrades for pre-existing databases
    this.ensureColumn("agents", "autonomy_level", "TEXT");
    this.ensureColumn("agents", "reasoning_effort", "TEXT");
    this.ensureColumn("tasks", "goal_id", "TEXT");
    this.ensureColumn("tasks", "is_autonomous", "INTEGER NOT NULL DEFAULT 0");

    // Schema v6/v7: if an older DB has a restrictive CHECK constraint on tasks.status lacking 'awaiting_human' or 'completed', rebuild tasks cleanly
    const tasksMaster = this.db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .get() as { sql?: string } | null;
    const tasksDdl = String(tasksMaster?.sql ?? "");
    if (/CHECK\s*\(/i.test(tasksDdl) && (!tasksDdl.includes("awaiting_human") || !tasksDdl.includes("completed"))) {
      this.db.exec("PRAGMA foreign_keys = OFF;");
      try {
        const rebuildTasksTx = this.db.transaction(() => {
          const existingCols = (
            this.db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>
          ).map((c) => c.name);
          this.db.exec(`
            ALTER TABLE tasks RENAME TO tasks_pre_v7_legacy;
            CREATE TABLE tasks (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
              title TEXT NOT NULL,
              spec_md TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL CHECK(status IN ('backlog','ready','claimed','in_review','completed','verified','merged','blocked','awaiting_human')) DEFAULT 'ready',
              priority INTEGER NOT NULL DEFAULT 3,
              assigned_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
              source_annotation_id TEXT,
              worktree_branch TEXT,
              handoff_path TEXT,
              retry_count INTEGER NOT NULL DEFAULT 0,
              depends_on_json TEXT NOT NULL DEFAULT '[]',
              auto_retry_count INTEGER NOT NULL DEFAULT 0,
              goal_id TEXT,
              is_autonomous INTEGER NOT NULL DEFAULT 0,
              mission_id TEXT,
              engagement_id TEXT,
              requested_by_agent_id TEXT,
              request_status TEXT,
              triage_note TEXT,
              lease_owner_agent_id TEXT,
              lease_token TEXT,
              lease_expires_at INTEGER,
              last_heartbeat_at INTEGER,
              base_commit_sha TEXT,
              checkpoint_sha TEXT,
              owned_paths_json TEXT NOT NULL DEFAULT '[]',
              done_conditions_json TEXT NOT NULL DEFAULT '[]',
              failure_policy TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
          `);
          const newColSet = new Set([
            "id",
            "project_id",
            "parent_task_id",
            "title",
            "spec_md",
            "status",
            "priority",
            "assigned_agent_id",
            "source_annotation_id",
            "worktree_branch",
            "handoff_path",
            "retry_count",
            "depends_on_json",
            "auto_retry_count",
            "goal_id",
            "is_autonomous",
            "mission_id",
            "engagement_id",
            "requested_by_agent_id",
            "request_status",
            "triage_note",
            "lease_owner_agent_id",
            "lease_token",
            "lease_expires_at",
            "last_heartbeat_at",
            "base_commit_sha",
            "checkpoint_sha",
            "owned_paths_json",
            "done_conditions_json",
            "failure_policy",
            "created_at",
            "updated_at",
          ]);
          const copyCols = existingCols.filter((c) => newColSet.has(c));
          const colList = copyCols.join(", ");
          this.db.exec(`INSERT INTO tasks (${colList}) SELECT ${colList} FROM tasks_pre_v7_legacy;`);
          this.db.exec("DROP TABLE tasks_pre_v7_legacy;");
        });
        rebuildTasksTx();
      } finally {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }

    // Round 3B migration: ensure annotations.target_type CHECK constraint includes 'web'
    const annMaster = this.db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'annotations'")
      .get() as { sql?: string } | null;
    const annDdl = String(annMaster?.sql ?? "");
    if (annDdl && !annDdl.includes("'web'")) {
      this.db.exec("PRAGMA foreign_keys = OFF;");
      try {
        const rebuildAnnTx = this.db.transaction(() => {
          this.db.exec(`
            ALTER TABLE annotations RENAME TO annotations_pre_web_legacy;
            CREATE TABLE annotations (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              target_type TEXT NOT NULL CHECK(target_type IN ('doc','image','model_3d','web')),
              file_path TEXT NOT NULL,
              anchor_json TEXT NOT NULL,
              comment TEXT NOT NULL,
              snapshot_data_url TEXT,
              status TEXT NOT NULL DEFAULT 'open',
              linked_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO annotations (id, project_id, target_type, file_path, anchor_json, comment, snapshot_data_url, status, linked_task_id, created_at, updated_at)
            SELECT id, project_id, target_type, file_path, anchor_json, comment, snapshot_data_url, status, linked_task_id, created_at, updated_at
            FROM annotations_pre_web_legacy;
            DROP TABLE annotations_pre_web_legacy;
            CREATE INDEX IF NOT EXISTS idx_annotations_project ON annotations(project_id, status);
          `);
        });
        rebuildAnnTx();
      } finally {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }

    // Schema v5: unify legacy v4 team_goals(goal_id, ..., task_ids_json) into normalized team_goals(id, ...)
    const tgCols = new Set(
      (this.db.query("PRAGMA table_info(team_goals)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (tgCols.has("goal_id") && !tgCols.has("id")) {
      if (this.dbPath !== ":memory:" && existsSync(this.dbPath)) {
        try {
          copyFileSync(this.dbPath, `${this.dbPath}.pre-v5-${Date.now()}.bak`);
        } catch {
          // best-effort pre-migration backup
        }
      }
      this.db.exec("PRAGMA foreign_keys = OFF;");
      try {
        const tx = this.db.transaction(() => {
          const validProjectIds = new Set(
            (this.db.query("SELECT id FROM projects").all() as Array<{ id: string }>).map((p) => p.id),
          );
          const legacyRows = this.db.query("SELECT * FROM team_goals").all() as Array<Record<string, unknown>>;
          this.db.exec(`
            ALTER TABLE team_goals RENAME TO team_goals_v4_legacy;
            CREATE TABLE team_goals (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              goal TEXT NOT NULL,
              status TEXT NOT NULL CHECK(status IN ('active','completed','blocked')) DEFAULT 'active',
              autonomy_level TEXT,
              reasoning_effort TEXT,
              reported INTEGER NOT NULL DEFAULT 0,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_team_goals_project ON team_goals(project_id, updated_at);
            CREATE INDEX IF NOT EXISTS idx_team_goals_project_status ON team_goals(project_id, status, updated_at);
          `);
          const insertGoal = this.db.query(
            `INSERT OR REPLACE INTO team_goals (id, project_id, goal, status, autonomy_level, reasoning_effort, reported, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          const linkTask = this.db.query("UPDATE tasks SET goal_id = coalesce(goal_id, ?), is_autonomous = 1 WHERE id = ?");
          for (const r of legacyRows) {
            const projectId = String(r.project_id ?? "");
            if (!validProjectIds.has(projectId)) continue;
            const gid = String(r.goal_id);
            const rawStatus = String(r.status ?? "active");
            const normalizedStatus =
              rawStatus === "completed" || rawStatus === "blocked" ? rawStatus : "active";
            insertGoal.run(
              gid,
              projectId,
              String(r.goal),
              normalizedStatus,
              r.autonomy_level ? String(r.autonomy_level) : null,
              r.reasoning_effort ? String(r.reasoning_effort) : null,
              Number(r.reported ?? 0),
              Number(r.created_at),
              Number(r.updated_at),
            );
            try {
              const tids = JSON.parse(String(r.task_ids_json || "[]")) as unknown;
              if (Array.isArray(tids)) {
                for (const tid of tids) {
                  if (typeof tid === "string" && tid) linkTask.run(gid, tid);
                }
              }
            } catch {
              // ignore malformed legacy json
            }
          }
          this.db.exec("DROP TABLE team_goals_v4_legacy;");
        });
        tx();
      } finally {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }

    // Idempotent v6 column upgrades for tasks, team_goals, and agents
    this.ensureColumn("tasks", "mission_id", "TEXT");
    this.ensureColumn("tasks", "lease_owner_agent_id", "TEXT");
    this.ensureColumn("tasks", "lease_token", "TEXT");
    this.ensureColumn("tasks", "lease_expires_at", "INTEGER");
    this.ensureColumn("tasks", "last_heartbeat_at", "INTEGER");
    this.ensureColumn("tasks", "base_commit_sha", "TEXT");
    this.ensureColumn("tasks", "checkpoint_sha", "TEXT");
    this.ensureColumn("tasks", "owned_paths_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "done_conditions_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "failure_policy", "TEXT");

    this.ensureColumn("team_goals", "crew_id", "TEXT");
    this.ensureColumn("team_goals", "lane", "TEXT");
    this.ensureColumn("team_goals", "schedule_id", "TEXT");
    this.ensureColumn("team_goals", "budget_usd", "REAL");
    this.ensureColumn("team_goals", "failure_policy", "TEXT");
    this.ensureColumn("team_goals", "completed_at", "INTEGER");

    this.ensureColumn("agents", "profile_id", "TEXT");
    this.ensureColumn("agents", "mission_id", "TEXT");
    this.ensureColumn("agents", "seal_svg_path", "TEXT");
    this.ensureColumn("agents", "seal_order", "TEXT");

    // Idempotent v7 column upgrades for bot_profiles, agents, tasks, team_goals, and htir_spans
    this.ensureColumn("bot_profiles", "purpose", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("bot_profiles", "tasks_completed", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("bot_profiles", "evolution_count", "INTEGER NOT NULL DEFAULT 0");

    this.ensureColumn("agents", "engagement_id", "TEXT");

    this.ensureColumn("tasks", "engagement_id", "TEXT");
    this.ensureColumn("tasks", "requested_by_agent_id", "TEXT");
    this.ensureColumn("tasks", "request_status", "TEXT");
    this.ensureColumn("tasks", "triage_note", "TEXT");
    this.ensureColumn("tasks", "claimed_at", "INTEGER");

    this.ensureColumn("messages", "duration_ms", "INTEGER");
    this.ensureColumn("messages", "started_at", "INTEGER");
    this.ensureColumn("messages", "finished_at", "INTEGER");

    this.ensureColumn("tasks", "worktree_path", "TEXT");
    this.ensureColumn("team_goals", "engagement_id", "TEXT");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_chat_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        engagement_id TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        sender_agent_id TEXT,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        mentioned_agent_ids_json TEXT NOT NULL DEFAULT '[]',
        routed_agent_ids_json TEXT NOT NULL DEFAULT '[]',
        pm_agent_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_team_chat_eng ON team_chat_messages(project_id, engagement_id, created_at);

      -- Schema v8: T3-Code original-harness BYOS provider instances + external MCP server registry
      CREATE TABLE IF NOT EXISTS provider_instances (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        driver TEXT NOT NULL,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        config_dir TEXT,
        default_model TEXT,
        provider_key TEXT,
        auth_mode TEXT NOT NULL DEFAULT 'cli_login',
        auth_status TEXT NOT NULL DEFAULT 'unknown',
        env_overrides_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        env_json TEXT NOT NULL DEFAULT '{}',
        headers_json TEXT NOT NULL DEFAULT '{}',
        secret_refs_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        cached_tools_json TEXT NOT NULL DEFAULT '[]',
        last_tested_at INTEGER,
        last_status TEXT NOT NULL DEFAULT 'unknown',
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_profile_mcp_servers (
        profile_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (profile_id, server_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_profile_mcp_server ON bot_profile_mcp_servers(server_id);
    `);

    // Schema v8 columns (idempotent ensureColumn for backward-compatible v7 -> v8 upgrade)
    this.ensureColumn("bot_profiles", "provider_instance_id", "TEXT");
    this.ensureColumn("bot_profiles", "harness", "TEXT");
    this.ensureColumn("bot_profiles", "disabled_skills_json", "TEXT NOT NULL DEFAULT '[]'");

    this.ensureColumn("agents", "provider_instance_id", "TEXT");
    this.ensureColumn("agents", "harness", "TEXT");

    this.ensureColumn("escalations", "recommended_option", "TEXT");
    this.ensureColumn("escalations", "typed_options_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("escalations", "snooze_until", "INTEGER");
    this.ensureColumn("escalations", "engagement_id", "TEXT");
    this.ensureColumn("escalations", "custom_reply", "TEXT");

    this.ensureColumn("htir_spans", "profile_id", "TEXT");
    this.ensureColumn("htir_spans", "engagement_id", "TEXT");
    this.ensureColumn("htir_spans", "evolution_id", "TEXT");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_mission ON tasks(mission_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_lease_exp ON tasks(status, lease_expires_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_engagement ON tasks(engagement_id);
      CREATE INDEX IF NOT EXISTS idx_agents_mission ON agents(mission_id);
      CREATE INDEX IF NOT EXISTS idx_agents_engagement ON agents(engagement_id);
      CREATE INDEX IF NOT EXISTS idx_team_goals_schedule ON team_goals(schedule_id);
      CREATE INDEX IF NOT EXISTS idx_htir_spans_profile ON htir_spans(profile_id, start_ts);
      CREATE INDEX IF NOT EXISTS idx_htir_spans_project ON htir_spans(project_id, start_ts);
    `);

    // Recreate live_memory_facts view cleanly for epoch-ms forget_after comparisons
    this.db.exec(`
      DROP VIEW IF EXISTS live_memory_facts;
      CREATE VIEW live_memory_facts AS
      SELECT * FROM memory_facts
      WHERE is_latest = 1
        AND is_forgotten = 0
        AND (forget_after IS NULL OR forget_after > (unixepoch() * 1000));
    `);

    // Upgrade second-scale memory_facts / memory_edges timestamps (< 1e11) to epoch ms
    this.db.exec(`
      UPDATE memory_facts
      SET
        created_at = CASE WHEN created_at > 0 AND created_at < 100000000000 THEN created_at * 1000 ELSE created_at END,
        updated_at = CASE WHEN updated_at > 0 AND updated_at < 100000000000 THEN updated_at * 1000 ELSE updated_at END,
        valid_from = CASE WHEN valid_from > 0 AND valid_from < 100000000000 THEN valid_from * 1000 ELSE valid_from END,
        forget_after = CASE WHEN forget_after IS NOT NULL AND forget_after > 0 AND forget_after < 100000000000 THEN forget_after * 1000 ELSE forget_after END
      WHERE (created_at > 0 AND created_at < 100000000000)
         OR (updated_at > 0 AND updated_at < 100000000000)
         OR (valid_from > 0 AND valid_from < 100000000000)
         OR (forget_after IS NOT NULL AND forget_after > 0 AND forget_after < 100000000000);

      UPDATE memory_edges
      SET created_at = created_at * 1000
      WHERE created_at > 0 AND created_at < 100000000000;
    `);

    // Schema v7 idempotent backfill: ensure every existing project has a Primary Team engagement
    // and backfill orphaned tasks & team_goals for that project.
    const projectsMissingEng = this.db
      .query(
        `SELECT p.id FROM projects p
         WHERE NOT EXISTS (SELECT 1 FROM project_engagements pe WHERE pe.project_id = p.id)`,
      )
      .all() as Array<{ id: string }>;
    if (projectsMissingEng.length > 0) {
      const backfillTx = this.db.transaction(() => {
        const now = Date.now();
        const findPm = this.db.query(
          "SELECT id FROM agents WHERE project_id = ? AND scope = 'project' ORDER BY updated_at DESC LIMIT 1",
        );
        const insertEng = this.db.query(
          `INSERT INTO project_engagements (id, project_id, crew_id, name, role, lead_agent_id, status, worktree_prefix, allow_peer_direct_complete, created_at, updated_at)
           VALUES (?, ?, NULL, 'Primary Team', 'primary', ?, 'active', NULL, 0, ?, ?)`,
        );
        const backfillTasks = this.db.query(
          "UPDATE tasks SET engagement_id = ? WHERE project_id = ? AND engagement_id IS NULL",
        );
        const backfillGoals = this.db.query(
          "UPDATE team_goals SET engagement_id = ? WHERE project_id = ? AND engagement_id IS NULL",
        );
        for (const proj of projectsMissingEng) {
          const pm = findPm.get(proj.id) as { id: string } | null;
          const engId = newId("eng");
          insertEng.run(engId, proj.id, pm ? String(pm.id) : null, now, now);
          backfillTasks.run(engId, proj.id);
          backfillGoals.run(engId, proj.id);
        }
      });
      backfillTx();
    }

    if (prevMeta && Number(prevMeta.schema_version) < CURRENT_SCHEMA_VERSION) {
      this.db.query("UPDATE runtime_meta SET schema_version = ? WHERE id = 1").run(CURRENT_SCHEMA_VERSION);
      if (Number(prevMeta.fts_stale) === 0) {
        this.dropFtsTriggers();
      }
    }

    if (!prevMeta || Number(prevMeta.fts_stale) === 0) {
      this.installFtsObjects();
    }
  }

  private dropFtsTriggers(): void {
    this.db.exec(`
      DROP TRIGGER IF EXISTS trg_messages_ai;
      DROP TRIGGER IF EXISTS trg_messages_ad;
      DROP TRIGGER IF EXISTS trg_messages_au;
      DROP TRIGGER IF EXISTS trg_chunks_ai;
      DROP TRIGGER IF EXISTS trg_chunks_ad;
      DROP TRIGGER IF EXISTS trg_chunks_au;
      DROP TRIGGER IF EXISTS trg_facts_ai;
      DROP TRIGGER IF EXISTS trg_facts_ad;
      DROP TRIGGER IF EXISTS trg_facts_au;
      DROP TRIGGER IF EXISTS trg_skills_ai;
      DROP TRIGGER IF EXISTS trg_skills_ad;
      DROP TRIGGER IF EXISTS trg_skills_au;
    `);
  }

  private installFtsObjects(): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content, title, content='messages', content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS trg_messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content, title) VALUES (new.rowid, new.content, coalesce(new.title, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS trg_messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content, title) VALUES('delete', old.rowid, old.content, coalesce(old.title, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS trg_messages_au AFTER UPDATE OF content, title ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content, title) VALUES('delete', old.rowid, old.content, coalesce(old.title, ''));
        INSERT INTO messages_fts(rowid, content, title) VALUES (new.rowid, new.content, coalesce(new.title, ''));
      END;

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text, content='chunks', content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS trg_chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.rowid, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_chunks_au AFTER UPDATE OF text ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.rowid, old.text);
        INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
      END;

      CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
        fact_text, entity, content='memory_facts', content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS trg_facts_ai AFTER INSERT ON memory_facts BEGIN
        INSERT INTO facts_fts(rowid, fact_text, entity) VALUES (new.rowid, new.fact_text, new.entity);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_facts_ad AFTER DELETE ON memory_facts BEGIN
        INSERT INTO facts_fts(facts_fts, rowid, fact_text, entity) VALUES('delete', old.rowid, old.fact_text, old.entity);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_facts_au AFTER UPDATE OF fact_text, entity ON memory_facts BEGIN
        INSERT INTO facts_fts(facts_fts, rowid, fact_text, entity) VALUES('delete', old.rowid, old.fact_text, old.entity);
        INSERT INTO facts_fts(rowid, fact_text, entity) VALUES (new.rowid, new.fact_text, new.entity);
      END;
    `);

    const existingSkillsFtsCols = this.db.query("PRAGMA table_info(skills_fts)").all() as Array<{ name: string }>;
    const needsSkillsFtsUpgrade =
      existingSkillsFtsCols.length > 0 &&
      (!existingSkillsFtsCols.some((c) => c.name === "slug") ||
        !existingSkillsFtsCols.some((c) => c.name === "category"));
    if (needsSkillsFtsUpgrade) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_skills_ai;
        DROP TRIGGER IF EXISTS trg_skills_ad;
        DROP TRIGGER IF EXISTS trg_skills_au;
        DROP TABLE IF EXISTS skills_fts;
      `);
    }

    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
        slug, name, description, category, content_md, content='skills', content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS trg_skills_ai AFTER INSERT ON skills BEGIN
        INSERT INTO skills_fts(rowid, slug, name, description, category, content_md) VALUES (new.rowid, new.slug, new.name, new.description, new.category, new.content_md);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_skills_ad AFTER DELETE ON skills BEGIN
        INSERT INTO skills_fts(skills_fts, rowid, slug, name, description, category, content_md) VALUES('delete', old.rowid, old.slug, old.name, old.description, old.category, old.content_md);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_skills_au AFTER UPDATE OF slug, name, description, category, content_md ON skills BEGIN
        INSERT INTO skills_fts(skills_fts, rowid, slug, name, description, category, content_md) VALUES('delete', old.rowid, old.slug, old.name, old.description, old.category, old.content_md);
        INSERT INTO skills_fts(rowid, slug, name, description, category, content_md) VALUES (new.rowid, new.slug, new.name, new.description, new.category, new.content_md);
      END;
    `);
    if (needsSkillsFtsUpgrade) {
      this.db.exec("INSERT INTO skills_fts(skills_fts) VALUES('rebuild');");
    }
  }

  private bumpRuntimeEpoch(): number {
    const now = Date.now();
    const existing = this.db.query("SELECT epoch, fts_stale FROM runtime_meta WHERE id = 1").get() as {
      epoch: number;
      fts_stale: number;
    } | null;

    if (!existing) {
      this.db
        .query(
          "INSERT INTO runtime_meta (id, epoch, schema_version, instance_id, daemon_pid, fts_stale, started_at) VALUES (1, 1, ?, ?, ?, 0, ?)",
        )
        .run(CURRENT_SCHEMA_VERSION, this.instanceId, process.pid, now);
      return 1;
    }

    const nextEpoch = existing.epoch + 1;
    this.ftsStale = existing.fts_stale === 1;
    this.db
      .query(
        "UPDATE runtime_meta SET epoch = ?, schema_version = ?, instance_id = ?, daemon_pid = ?, started_at = ? WHERE id = 1",
      )
      .run(nextEpoch, CURRENT_SCHEMA_VERSION, this.instanceId, process.pid, now);
    return nextEpoch;
  }

  private checkAndRecoverFtsOnBoot(): void {
    if (!this.ftsStale) return;
    const rebuildAll = () => {
      this.installFtsObjects();
      this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');");
      this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild');");
      this.db.exec("INSERT INTO facts_fts(facts_fts) VALUES('rebuild');");
      this.db.exec("INSERT INTO skills_fts(skills_fts) VALUES('rebuild');");
      this.db.query("UPDATE runtime_meta SET fts_stale = 0 WHERE id = 1").run();
      this.ftsStale = false;
    };
    try {
      rebuildAll();
    } catch {
      // Corrupted FTS5 shadow tables cannot be rebuilt in place; drop and recreate cleanly once.
      try {
        this.dropFtsTriggers();
        this.db.exec(`
          DROP TABLE IF EXISTS messages_fts;
          DROP TABLE IF EXISTS chunks_fts;
          DROP TABLE IF EXISTS facts_fts;
          DROP TABLE IF EXISTS skills_fts;
        `);
        rebuildAll();
      } catch {
        this.detachFtsTriggers();
      }
    }
  }

  public detachFtsTriggers(): void {
    this.assertWritable();
    this.ftsStale = true;
    try {
      this.dropFtsTriggers();
      this.db.query("UPDATE runtime_meta SET fts_stale = 1 WHERE id = 1").run();
    } catch {
      // Best-effort detach
    }
  }

  public isFtsStale(): boolean {
    return this.ftsStale;
  }

  public isClosed(): boolean {
    return this.closed;
  }

  private isFtsError(msg: string): boolean {
    if (/\b(fts5|vtable|messages_fts|chunks_fts|facts_fts|skills_fts)\b/i.test(msg)) {
      return true;
    }
    return /malformed/i.test(msg) && /fts/i.test(msg);
  }

  public runAtomicWrite<T>(fn: () => T): T {
    this.assertWritable();
    const tx = this.db.transaction(() => fn());
    try {
      return tx();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: unknown })?.code;
      if (this.isFtsError(msg)) {
        this.detachFtsTriggers();
        return tx();
      }
      if (
        code === "SQLITE_CORRUPT" ||
        /SQLITE_CORRUPT|database disk image is malformed|file is not a database/i.test(msg)
      ) {
        this.quarantined = true;
      }
      throw err;
    }
  }

  public recoverAfterRestart(): {
    retiredEffects: number;
    recoveredMerges: number;
    unknownAdmissions: number;
    resetAgents: number;
    resetSelfMods: number;
    requeuedTasks: number;
  } {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const now = Date.now();
      // P1 #1: Re-queue interrupted/queued task.merge.run effects under the new daemon epoch
      // instead of silently retiring them, skipping any task already merged or cancelled.
      const priorMergeEffects = this.db
        .query(
          "SELECT id, payload_json FROM outbox_effects WHERE effect_type = 'task.merge.run' AND status IN ('pending','running') AND epoch < ? ORDER BY created_at ASC",
        )
        .all(this.epoch) as Array<{ id: string; payload_json: string }>;
      const resumeMergeStmt = this.db.query(
        "UPDATE outbox_effects SET status = 'pending', epoch = ?, attempts = 0, next_attempt_at = ?, last_error = NULL WHERE id = ?",
      );
      let recoveredMerges = 0;
      for (const row of priorMergeEffects) {
        try {
          const payload = JSON.parse(row.payload_json) as {
            projectId?: unknown;
            taskId?: unknown;
            branch?: unknown;
          };
          const projectId = typeof payload.projectId === "string" ? payload.projectId : "";
          const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
          const project = projectId ? this.getProject(projectId) : null;
          const task = taskId ? this.getTask(taskId) : null;
          const isCancelled =
            task?.status === "blocked" && !task.worktreePath && !task.worktreeBranch;
          const hasBranch = Boolean(task?.worktreeBranch || (typeof payload.branch === "string" && payload.branch.trim()));
          if (project && task && task.status !== "merged" && !isCancelled && hasBranch) {
            resumeMergeStmt.run(this.epoch, now, row.id);
            recoveredMerges += 1;
            this.addInboxNotice("info", `Resuming queued merge for task "${task.title}" after daemon restart.`, {
              projectId: project.id,
            });
          }
        } catch {
          // Malformed payload falls through to normal retirement below
        }
      }

      const eff = this.db
        .query("UPDATE outbox_effects SET status = 'retired', last_error = 'daemon_restarted_previous_epoch' WHERE status IN ('pending','running') AND epoch < ?")
        .run(this.epoch);
      const adm = this.db
        .query("UPDATE session_admissions SET status = 'unknown', updated_at = ? WHERE status = 'started'")
        .run(now);
      const ag = this.db
        .query("UPDATE agents SET status = 'idle', pid = NULL, updated_at = ? WHERE status = 'working'")
        .run(now);
      const sm = this.db
        .query("UPDATE self_mod_proposals SET status = 'staged', updated_at = ? WHERE status = 'verifying'")
        .run(now);
      const orphanedClaims = this.db
        .query(
          `SELECT t.id, t.project_id, t.title
           FROM tasks t
           LEFT JOIN agents a ON a.id = t.assigned_agent_id
           WHERE t.status = 'claimed'
             AND (t.assigned_agent_id IS NULL OR a.id IS NULL OR a.status IN ('idle', 'stopped', 'error'))`,
        )
        .all() as Array<{ id: string; project_id: string; title: string }>;
      const requeueTask = this.db.query(
        "UPDATE tasks SET status = 'ready', assigned_agent_id = NULL, lease_owner_agent_id = NULL, lease_token = NULL, lease_expires_at = NULL, retry_count = retry_count + 1, updated_at = ? WHERE id = ?",
      );
      const deleteLeases = this.db.query("DELETE FROM artifact_leases WHERE task_id = ?");
      for (const task of orphanedClaims) {
        requeueTask.run(now, task.id);
        deleteLeases.run(task.id);
        this.addInboxNotice("action", `Task "${task.title}" was requeued after daemon restart.`, {
          projectId: task.project_id,
        });
      }
      return {
        retiredEffects: eff.changes,
        recoveredMerges,
        unknownAdmissions: adm.changes,
        resetAgents: ag.changes,
        resetSelfMods: sm.changes,
        requeuedTasks: orphanedClaims.length,
      };
    });
  }

  // --- Receipts, Events, Outbox ---

  public getCommandReceipt(commandId: string): unknown | null {
    const row = this.db.query("SELECT result_json FROM command_receipts WHERE command_id = ?").get(commandId) as {
      result_json: string;
    } | null;
    return row ? JSON.parse(row.result_json) : null;
  }

  public saveCommandReceipt(commandId: string, commandType: string, result: unknown): void {
    this.assertWritable();
    this.db
      .query("INSERT OR REPLACE INTO command_receipts (command_id, command_type, result_json, created_at) VALUES (?, ?, ?, ?)")
      .run(commandId, commandType, JSON.stringify(result), Date.now());
  }

  public appendEvent(topic: string, eventType: string, payload: unknown): { seq: number; id: string } {
    this.assertWritable();
    const id = newId("evt");
    const info = this.db
      .query("INSERT INTO events (id, topic, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, topic, eventType, JSON.stringify(payload), Date.now());
    return { seq: Number(info.lastInsertRowid), id };
  }

  public getLatestEventSeq(): number {
    const row = this.db.query("SELECT coalesce(max(seq), 0) AS latest FROM events").get() as { latest: number };
    return Number(row.latest);
  }

  public enqueueOutboxEffect(effectType: string, payload: Record<string, unknown>): string {
    this.assertWritable();
    const id = newId("eff");
    const now = Date.now();
    this.db
      .query(
        "INSERT INTO outbox_effects (id, effect_type, payload_json, status, attempts, next_attempt_at, epoch, created_at) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)",
      )
      .run(id, effectType, JSON.stringify(payload), now, this.epoch, now);
    return id;
  }

  private mapOutboxEffect(r: Record<string, unknown>): OutboxEffectRow {
    return {
      id: String(r.id),
      effectType: String(r.effect_type),
      payload: JSON.parse(String(r.payload_json)),
      status: String(r.status) as OutboxEffectRow["status"],
      attempts: Number(r.attempts),
      nextAttemptAt: Number(r.next_attempt_at),
      epoch: Number(r.epoch),
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: Number(r.created_at),
    };
  }

  public listPendingOutboxEffects(limit = 100): OutboxEffectRow[] {
    const now = Date.now();
    const rows = this.db
      .query(
        "SELECT * FROM outbox_effects WHERE status = 'pending' AND epoch = ? AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT ?",
      )
      .all(this.epoch, now, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapOutboxEffect(r));
  }

  public claimOutboxEffectById(id: string): OutboxEffectRow | null {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const r = this.db
        .query(
          "UPDATE outbox_effects SET status = 'running', attempts = attempts + 1 WHERE id = ? AND status = 'pending' AND epoch = ? RETURNING *",
        )
        .get(id, this.epoch) as Record<string, unknown> | null;
      return r ? this.mapOutboxEffect(r) : null;
    });
  }

  public settleOutboxEffect(id: string, status: "done" | "pending" | "dead_letter" | "retired", error?: string, nextAttemptAt?: number): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      this.db
        .query("UPDATE outbox_effects SET status = ?, last_error = ?, next_attempt_at = coalesce(?, next_attempt_at) WHERE id = ?")
        .run(status, error ?? null, nextAttemptAt ?? null, id);
    });
  }

  // --- Projects ---

  public insertProject(p: ProjectRecord): void {
    this.assertWritable();
    this.db
      .query(
        "INSERT INTO projects (id, slug, name, root_path, repo_path, routing_overrides_json, verify_checks_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        p.id,
        p.slug,
        p.name,
        p.rootPath,
        p.repoPath,
        JSON.stringify(p.routingOverrides),
        JSON.stringify(p.verifyChecks ?? []),
        p.status,
        p.createdAt,
      );
  }

  public listProjects(): ProjectRecord[] {
    const rows = this.db.query("SELECT * FROM projects ORDER BY created_at DESC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProject(r));
  }

  public getProject(idOrSlug: string): ProjectRecord | null {
    const r = this.db.query("SELECT * FROM projects WHERE id = ? OR slug = ?").get(idOrSlug, idOrSlug) as Record<
      string,
      unknown
    > | null;
    return r ? this.mapProject(r) : null;
  }

  private mapProject(r: Record<string, unknown>): ProjectRecord {
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      rootPath: String(r.root_path),
      repoPath: String(r.repo_path),
      routingOverrides: JSON.parse(String(r.routing_overrides_json || "{}")) as Record<string, RouteTarget>,
      verifyChecks: JSON.parse(String(r.verify_checks_json || "[]")) as NonNullable<ProjectRecord["verifyChecks"]>,
      status: String(r.status) as ProjectRecord["status"],
      createdAt: Number(r.created_at),
    };
  }

  // --- Agents ---

  public upsertAgent(a: AgentRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO agents (id, project_id, parent_agent_id, scope, name, runtime_type, provider, model, status, worktree_path, worktree_branch, pid, active_session_id, last_summary, turn_counter, depth, subagent_mode, autonomy_level, reasoning_effort, profile_id, provider_instance_id, harness, mission_id, engagement_id, seal_svg_path, seal_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           worktree_path = excluded.worktree_path,
           worktree_branch = excluded.worktree_branch,
           pid = excluded.pid,
           active_session_id = excluded.active_session_id,
           last_summary = excluded.last_summary,
           provider = excluded.provider,
           model = excluded.model,
           runtime_type = excluded.runtime_type,
           turn_counter = CASE WHEN ? = 1 THEN excluded.turn_counter ELSE agents.turn_counter END,
           depth = CASE WHEN ? = 1 THEN excluded.depth ELSE agents.depth END,
           subagent_mode = CASE WHEN ? = 1 THEN excluded.subagent_mode ELSE agents.subagent_mode END,
           autonomy_level = CASE WHEN ? = 1 THEN excluded.autonomy_level ELSE agents.autonomy_level END,
           reasoning_effort = CASE WHEN ? = 1 THEN excluded.reasoning_effort ELSE agents.reasoning_effort END,
           profile_id = CASE WHEN ? = 1 THEN excluded.profile_id ELSE agents.profile_id END,
           provider_instance_id = CASE WHEN ? = 1 THEN excluded.provider_instance_id ELSE agents.provider_instance_id END,
           harness = CASE WHEN ? = 1 THEN excluded.harness ELSE agents.harness END,
           mission_id = CASE WHEN ? = 1 THEN excluded.mission_id ELSE agents.mission_id END,
           engagement_id = CASE WHEN ? = 1 THEN excluded.engagement_id ELSE agents.engagement_id END,
           seal_svg_path = CASE WHEN ? = 1 THEN excluded.seal_svg_path ELSE agents.seal_svg_path END,
           seal_order = CASE WHEN ? = 1 THEN excluded.seal_order ELSE agents.seal_order END,
           updated_at = excluded.updated_at`,
      )
      .run(
        a.id,
        a.projectId,
        a.parentAgentId,
        a.scope,
        a.name,
        a.runtimeType,
        a.provider,
        a.model,
        a.status,
        a.worktreePath,
        a.worktreeBranch,
        a.pid,
        a.activeSessionId,
        a.lastSummary,
        a.turnCounter ?? 0,
        a.depth ?? 0,
        a.subagentMode ?? null,
        a.autonomyLevel ?? null,
        a.reasoningEffort ?? null,
        a.profileId ?? null,
        a.providerInstanceId ?? null,
        a.harness ?? null,
        a.missionId ?? null,
        a.engagementId ?? null,
        a.sealSvgPath ?? null,
        a.sealOrder ?? null,
        a.updatedAt,
        a.turnCounter !== undefined ? 1 : 0,
        a.depth !== undefined ? 1 : 0,
        a.subagentMode !== undefined ? 1 : 0,
        a.autonomyLevel !== undefined ? 1 : 0,
        a.reasoningEffort !== undefined ? 1 : 0,
        a.profileId !== undefined ? 1 : 0,
        a.providerInstanceId !== undefined ? 1 : 0,
        a.harness !== undefined ? 1 : 0,
        a.missionId !== undefined ? 1 : 0,
        a.engagementId !== undefined ? 1 : 0,
        a.sealSvgPath !== undefined ? 1 : 0,
        a.sealOrder !== undefined ? 1 : 0,
      );
  }

  public incrementAgentTurnCounter(agentId: string): number {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const row = this.db
        .query("UPDATE agents SET turn_counter = turn_counter + 1, updated_at = ? WHERE id = ? RETURNING turn_counter")
        .get(Date.now(), agentId) as { turn_counter: number } | null;
      if (!row) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      return Number(row.turn_counter);
    });
  }

  public getAgent(id: string): AgentRecord | null {
    const r = this.db.query("SELECT * FROM agents WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapAgent(r) : null;
  }

  public listAgents(projectId?: string | null): AgentRecord[] {
    const rows =
      projectId === undefined
        ? (this.db.query("SELECT * FROM agents ORDER BY scope ASC, updated_at DESC").all() as Array<Record<string, unknown>>)
        : projectId === null
          ? (this.db.query("SELECT * FROM agents WHERE project_id IS NULL ORDER BY updated_at DESC").all() as Array<
              Record<string, unknown>
            >)
          : (this.db.query("SELECT * FROM agents WHERE project_id = ? ORDER BY scope ASC, updated_at DESC").all(projectId) as Array<
              Record<string, unknown>
            >);
    const claimRows = this.db
      .query(
        `SELECT assigned_agent_id, MAX(claimed_at) AS claimed_at FROM tasks
         WHERE status = 'claimed' AND claimed_at IS NOT NULL AND assigned_agent_id IS NOT NULL
         GROUP BY assigned_agent_id`,
      )
      .all() as Array<{ assigned_agent_id: string; claimed_at: number }>;
    const claimedAtByAgent = new Map(claimRows.map((r) => [String(r.assigned_agent_id), Number(r.claimed_at)]));
    return rows.map((r) => this.mapAgent(r, claimedAtByAgent.get(String(r.id)) ?? null));
  }

  public updateAgentStatus(id: string, status: AgentStatus, opts?: { pid?: number | null; lastSummary?: string }): void {
    this.assertWritable();
    const setPid = opts !== undefined && opts.pid !== undefined ? 1 : 0;
    const pidVal = opts?.pid ?? null;
    this.db
      .query(
        "UPDATE agents SET status = ?, pid = CASE WHEN ? = 1 THEN ? ELSE pid END, last_summary = coalesce(?, last_summary), updated_at = ? WHERE id = ?",
      )
      .run(status, setPid, pidVal, opts?.lastSummary ?? null, Date.now(), id);
  }

  public updateAgentModel(
    agentId: string,
    provider: string,
    model: string,
    runtimeType: RuntimeKind,
  ): AgentRecord | null {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const row = this.db
        .query("UPDATE agents SET provider = ?, model = ?, runtime_type = ?, updated_at = ? WHERE id = ? RETURNING *")
        .get(provider, model, runtimeType, Date.now(), agentId) as Record<string, unknown> | null;
      return row ? this.mapAgent(row) : null;
    });
  }

  private getActiveClaimedTaskStartedAt(agentId: string): number | null {
    const r = this.db
      .query(
        `SELECT claimed_at FROM tasks
         WHERE assigned_agent_id = ? AND status = 'claimed' AND claimed_at IS NOT NULL
         ORDER BY claimed_at DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(agentId) as { claimed_at: number } | null;
    return r ? Number(r.claimed_at) : null;
  }

  private mapAgent(r: Record<string, unknown>, turnStartedAt?: number | null): AgentRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      parentAgentId: r.parent_agent_id ? String(r.parent_agent_id) : null,
      scope: String(r.scope) as AgentScope,
      name: String(r.name),
      runtimeType: String(r.runtime_type) as RuntimeKind,
      provider: String(r.provider),
      model: String(r.model),
      status: String(r.status) as AgentStatus,
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      worktreeBranch: r.worktree_branch ? String(r.worktree_branch) : null,
      pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
      activeSessionId: r.active_session_id ? String(r.active_session_id) : null,
      lastSummary: r.last_summary ? String(r.last_summary) : null,
      turnCounter: Number(r.turn_counter ?? 0),
      depth: Number(r.depth ?? 0),
      subagentMode: r.subagent_mode ? (String(r.subagent_mode) as AgentRecord["subagentMode"]) : null,
      ...(r.autonomy_level ? { autonomyLevel: String(r.autonomy_level) as AutonomyLevel } : {}),
      ...(r.reasoning_effort ? { reasoningEffort: String(r.reasoning_effort) as ReasoningEffort } : {}),
      ...(r.profile_id ? { profileId: String(r.profile_id) } : {}),
      ...(r.provider_instance_id ? { providerInstanceId: String(r.provider_instance_id) } : {}),
      ...(r.harness ? { harness: String(r.harness) as ProviderInstanceDriver } : {}),
      ...(r.mission_id ? { missionId: String(r.mission_id) } : {}),
      ...(r.engagement_id ? { engagementId: String(r.engagement_id) } : {}),
      ...(r.seal_svg_path ? { sealSvgPath: String(r.seal_svg_path) } : {}),
      ...(r.seal_order ? { sealOrder: String(r.seal_order) as SealOrder } : {}),
      turnStartedAt: turnStartedAt !== undefined ? turnStartedAt : this.getActiveClaimedTaskStartedAt(String(r.id)),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Team Goals (Schema v5/v6/v7 Normalized Autonomous DAG Persistence) ---

  public upsertTeamGoal(g: PersistedTeamGoalRow): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      this.db
        .query(
          `INSERT INTO team_goals (id, project_id, goal, status, autonomy_level, reasoning_effort, reported, crew_id, engagement_id, lane, schedule_id, budget_usd, failure_policy, completed_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             goal = excluded.goal,
             status = excluded.status,
             autonomy_level = excluded.autonomy_level,
             reasoning_effort = excluded.reasoning_effort,
             reported = excluded.reported,
             crew_id = CASE WHEN ? = 1 THEN excluded.crew_id ELSE team_goals.crew_id END,
             engagement_id = CASE WHEN ? = 1 THEN excluded.engagement_id ELSE team_goals.engagement_id END,
             lane = CASE WHEN ? = 1 THEN excluded.lane ELSE team_goals.lane END,
             schedule_id = CASE WHEN ? = 1 THEN excluded.schedule_id ELSE team_goals.schedule_id END,
             budget_usd = CASE WHEN ? = 1 THEN excluded.budget_usd ELSE team_goals.budget_usd END,
             failure_policy = CASE WHEN ? = 1 THEN excluded.failure_policy ELSE team_goals.failure_policy END,
             completed_at = CASE WHEN ? = 1 THEN excluded.completed_at ELSE team_goals.completed_at END,
             updated_at = excluded.updated_at`,
        )
        .run(
          g.goalId,
          g.projectId,
          g.goal,
          g.status,
          g.autonomyLevel ?? null,
          g.reasoningEffort ?? null,
          g.reported ? 1 : 0,
          g.crewId ?? null,
          g.engagementId ?? null,
          g.lane ?? null,
          g.scheduleId ?? null,
          g.budgetUsd ?? null,
          g.failurePolicy ?? null,
          g.completedAt ?? null,
          g.createdAt,
          g.updatedAt,
          g.crewId !== undefined ? 1 : 0,
          g.engagementId !== undefined ? 1 : 0,
          g.lane !== undefined ? 1 : 0,
          g.scheduleId !== undefined ? 1 : 0,
          g.budgetUsd !== undefined ? 1 : 0,
          g.failurePolicy !== undefined ? 1 : 0,
          g.completedAt !== undefined ? 1 : 0,
        );
      if (g.taskIds.length > 0) {
        const linkTask = this.db.query("UPDATE tasks SET goal_id = ?, is_autonomous = 1 WHERE id = ?");
        for (const tid of g.taskIds) {
          linkTask.run(g.goalId, tid);
        }
      }
    });
  }

  public listTeamGoals(projectId?: string): PersistedTeamGoalRow[] {
    const rows = projectId
      ? (this.db.query("SELECT * FROM team_goals WHERE project_id = ? ORDER BY updated_at DESC").all(projectId) as Array<
          Record<string, unknown>
        >)
      : (this.db.query("SELECT * FROM team_goals ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>);
    const taskLinks = projectId
      ? (this.db
          .query("SELECT id, goal_id FROM tasks WHERE project_id = ? AND goal_id IS NOT NULL ORDER BY created_at ASC")
          .all(projectId) as Array<{ id: string; goal_id: string }>)
      : (this.db
          .query("SELECT id, goal_id FROM tasks WHERE goal_id IS NOT NULL ORDER BY created_at ASC")
          .all() as Array<{ id: string; goal_id: string }>);
    const taskIdsByGoal = new Map<string, string[]>();
    for (const link of taskLinks) {
      let arr = taskIdsByGoal.get(link.goal_id);
      if (!arr) {
        arr = [];
        taskIdsByGoal.set(link.goal_id, arr);
      }
      arr.push(String(link.id));
    }
    return rows.map((r) => {
      const goalId = String(r.id);
      return {
        goalId,
        projectId: String(r.project_id),
        goal: String(r.goal),
        status: String(r.status) as PersistedTeamGoalRow["status"],
        ...(r.autonomy_level ? { autonomyLevel: String(r.autonomy_level) as AutonomyLevel } : {}),
        ...(r.reasoning_effort ? { reasoningEffort: String(r.reasoning_effort) as ReasoningEffort } : {}),
        taskIds: taskIdsByGoal.get(goalId) ?? [],
        reported: Number(r.reported ?? 0) === 1,
        ...(r.crew_id ? { crewId: String(r.crew_id) } : {}),
        ...(r.engagement_id ? { engagementId: String(r.engagement_id) } : {}),
        ...(r.lane ? { lane: String(r.lane) as "quick" | "crew" } : {}),
        ...(r.schedule_id ? { scheduleId: String(r.schedule_id) } : {}),
        ...(r.budget_usd !== null && r.budget_usd !== undefined ? { budgetUsd: Number(r.budget_usd) } : {}),
        ...(r.failure_policy ? { failurePolicy: String(r.failure_policy) as FailurePolicy } : {}),
        ...(r.completed_at !== null && r.completed_at !== undefined ? { completedAt: Number(r.completed_at) } : {}),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      };
    });
  }

  public markTaskAutonomousFlag(taskId: string, goalId?: string | null): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      this.db
        .query("UPDATE tasks SET is_autonomous = 1, goal_id = coalesce(?, goal_id) WHERE id = ?")
        .run(goalId ?? null, taskId);
    });
  }

  public listAutonomousTaskIds(): string[] {
    const rows = this.db.query("SELECT id FROM tasks WHERE is_autonomous = 1").all() as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  // --- Sessions, Admissions & Messages ---

  public createSession(s: SessionRecord): void {
    this.assertWritable();
    this.db
      .query(
        "INSERT INTO sessions (id, agent_id, parent_session_id, system_prompt, system_prompt_hash, generation, token_in, token_out, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        s.id,
        s.agentId,
        s.parentSessionId,
        s.systemPrompt,
        s.systemPromptHash,
        s.generation,
        s.tokenIn,
        s.tokenOut,
        s.status,
        s.createdAt,
        s.updatedAt,
      );
  }

  public getSession(id: string): SessionRecord | null {
    const r = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      parentSessionId: r.parent_session_id ? String(r.parent_session_id) : null,
      systemPrompt: String(r.system_prompt),
      systemPromptHash: String(r.system_prompt_hash),
      generation: Number(r.generation),
      tokenIn: Number(r.token_in),
      tokenOut: Number(r.token_out),
      status: String(r.status) as SessionRecord["status"],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public compactSessionInPlace(sessionId: string, summaryText: string, newSystemPrompt: string, newHash: string): number {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const s = this.getSession(sessionId);
      if (!s) throw new Error(`Session not found: ${sessionId}`);
      const nextGen = s.generation + 1;
      const now = Date.now();
      this.db.query("UPDATE messages SET active = 0, compacted = 1 WHERE session_id = ? AND active = 1").run(sessionId);
      this.db
        .query(
          "UPDATE sessions SET system_prompt = ?, system_prompt_hash = ?, generation = ?, token_in = 0, token_out = 0, updated_at = ? WHERE id = ?",
        )
        .run(newSystemPrompt, newHash, nextGen, now, sessionId);
      this.appendMessage({
        id: newId("msg"),
        agentId: s.agentId,
        sessionId,
        seq: this.nextMessageSeq(sessionId),
        kind: "status",
        role: "system",
        title: `Compaction Gen #${nextGen}`,
        content: summaryText,
        createdAt: now,
      });
      return nextGen;
    });
  }

  public updateSessionSystemPrompt(sessionId: string, systemPrompt: string, systemPromptHash: string): void {
    this.assertWritable();
    this.db
      .query("UPDATE sessions SET system_prompt = ?, system_prompt_hash = ?, updated_at = ? WHERE id = ?")
      .run(systemPrompt, systemPromptHash, Date.now(), sessionId);
  }

  public addSessionTokenUsage(sessionId: string, tokenInDelta: number, tokenOutDelta: number): number {
    this.assertWritable();
    const inDelta = Number.isFinite(tokenInDelta) ? Math.max(0, Math.trunc(tokenInDelta)) : 0;
    const outDelta = Number.isFinite(tokenOutDelta) ? Math.max(0, Math.trunc(tokenOutDelta)) : 0;
    const row = this.db
      .query(
        "UPDATE sessions SET token_in = token_in + ?, token_out = token_out + ?, updated_at = ? WHERE id = ? RETURNING token_in, token_out",
      )
      .get(inDelta, outDelta, Date.now(), sessionId) as { token_in: number; token_out: number } | null;
    return row ? Number(row.token_in) + Number(row.token_out) : 0;
  }

  public getSessionTokenTotal(sessionId: string): number {
    const row = this.db
      .query("SELECT token_in, token_out FROM sessions WHERE id = ?")
      .get(sessionId) as { token_in: number; token_out: number } | null;
    return row ? Number(row.token_in) + Number(row.token_out) : 0;
  }

  public enqueueAdmission(sessionId: string, inputText: string, initialStatus: "queued" | "started" = "queued"): AdmissionRow {
    this.assertWritable();
    const s = this.getSession(sessionId);
    const gen = s?.generation ?? 1;
    const blocking = this.db
      .query("SELECT id FROM session_admissions WHERE session_id = ? AND status = 'unknown' LIMIT 1")
      .get(sessionId);
    if (blocking) {
      throw new Error(`session_blocked_by_unknown_admission: resolve unknown admission before queuing new input`);
    }
    const now = Date.now();
    const row: AdmissionRow = {
      id: newId("adm"),
      sessionId,
      executionGeneration: gen,
      inputText,
      status: initialStatus,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .query(
        "INSERT INTO session_admissions (id, session_id, execution_generation, input_text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.sessionId, row.executionGeneration, row.inputText, row.status, row.createdAt, row.updatedAt);
    return row;
  }

  public getAdmission(id: string): AdmissionRow | null {
    const r = this.db.query("SELECT * FROM session_admissions WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      executionGeneration: Number(r.execution_generation),
      inputText: String(r.input_text),
      status: String(r.status) as AdmissionRow["status"],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public updateAdmissionStatus(id: string, status: AdmissionRow["status"]): void {
    this.assertWritable();
    this.db.query("UPDATE session_admissions SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  public resolveUnknownAdmission(id: string, expectedGeneration: number): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      const row = this.getAdmission(id);
      if (row?.status !== "unknown") throw new Error("admission_not_unknown");
      if (row.executionGeneration !== expectedGeneration) throw new Error("stale_generation");
      this.db.query("UPDATE session_admissions SET status = 'terminal', updated_at = ? WHERE id = ?").run(Date.now(), id);
    });
  }

  public listUnknownAdmissions(): Array<{
    id: string;
    sessionId: string;
    agentId: string;
    executionGeneration: number;
    createdAt: number;
  }> {
    const rows = this.db
      .query(
        `SELECT sa.id, sa.session_id, s.agent_id, sa.execution_generation, sa.created_at
         FROM session_admissions sa
         JOIN sessions s ON s.id = sa.session_id
         WHERE sa.status = 'unknown'
         ORDER BY sa.created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      agentId: String(r.agent_id),
      executionGeneration: Number(r.execution_generation),
      createdAt: Number(r.created_at),
    }));
  }

  public getQuietStatusCounts(): {
    activeProjects: number;
    runningBots: number;
    waitingReviews: number;
    openAnnotations: number;
    activeDebates: number;
    stagedSelfMods: number;
  } {
    const r = this.db
      .query(
        `SELECT
           (SELECT COUNT(*) FROM projects WHERE status = 'active') AS activeProjects,
           (SELECT COUNT(*) FROM agents WHERE scope != 'global' AND status = 'working') AS runningBots,
           (SELECT COUNT(*) FROM tasks WHERE status = 'in_review') AS waitingReviews,
           (SELECT COUNT(*) FROM annotations WHERE status IN ('open', 'in_progress')) AS openAnnotations,
           (SELECT COUNT(*) FROM debates WHERE status IN ('open', 'escalated')) AS activeDebates,
           (SELECT COUNT(*) FROM self_mod_proposals WHERE status IN ('staged', 'verifying', 'verified')) AS stagedSelfMods`,
      )
      .get() as Record<string, unknown>;
    return {
      activeProjects: Number(r?.activeProjects ?? 0),
      runningBots: Number(r?.runningBots ?? 0),
      waitingReviews: Number(r?.waitingReviews ?? 0),
      openAnnotations: Number(r?.openAnnotations ?? 0),
      activeDebates: Number(r?.activeDebates ?? 0),
      stagedSelfMods: Number(r?.stagedSelfMods ?? 0),
    };
  }

  public pruneOldOperationalRows(
    keepEvents = 10_000,
    keepReceipts = 5_000,
    keepOutbox = 2_000,
  ): { eventsDeleted: number; receiptsDeleted: number; outboxDeleted: number } {
    this.assertWritable();
    const evtLimit = Math.max(0, Math.floor(keepEvents));
    const rcptLimit = Math.max(0, Math.floor(keepReceipts));
    const obxLimit = Math.max(0, Math.floor(keepOutbox));
    return this.runAtomicWrite(() => {
      const evtRes = this.db
        .query(
          "DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?) AND event_type != 'chat.artifact_card'",
        )
        .run(evtLimit);
      const rcptRes = this.db
        .query(
          "DELETE FROM command_receipts WHERE rowid NOT IN (SELECT rowid FROM command_receipts ORDER BY created_at DESC, rowid DESC LIMIT ?)",
        )
        .run(rcptLimit);
      const obxRes = this.db
        .query(
          `DELETE FROM outbox_effects
           WHERE status IN ('done', 'retired', 'dead_letter')
             AND rowid NOT IN (
               SELECT rowid FROM outbox_effects
               WHERE status IN ('done', 'retired', 'dead_letter')
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
             )`,
        )
        .run(obxLimit);
      return {
        eventsDeleted: evtRes.changes,
        receiptsDeleted: rcptRes.changes,
        outboxDeleted: obxRes.changes,
      };
    });
  }

  public nextMessageSeq(sessionId: string): number {
    const r = this.db.query("SELECT coalesce(max(seq), 0) AS m FROM messages WHERE session_id = ?").get(sessionId) as { m: number };
    return Number(r.m) + 1;
  }

  public appendMessage(item: TimelineItem): void {
    this.assertWritable();
    const seq = item.seq > 0 ? item.seq : this.nextMessageSeq(item.sessionId);
    item.seq = seq;
    this.db
      .query(
        `INSERT INTO messages (id, session_id, agent_id, seq, kind, role, sender_agent_id, sender_role, title, content, tool_call_id, tool_status, exit_code, file_path, diff_preview, checkpoint_ref, duration_ms, started_at, finished_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.sessionId,
        item.agentId,
        seq,
        item.kind,
        item.role,
        item.senderAgentId ?? null,
        item.senderRole ?? null,
        item.title ?? null,
        item.content,
        item.toolCallId ?? null,
        item.toolStatus ?? null,
        item.exitCode ?? null,
        item.filePath ?? null,
        item.diffPreview ?? null,
        item.checkpointRef ?? null,
        item.durationMs ?? null,
        item.startedAt ?? null,
        item.finishedAt ?? null,
        item.createdAt,
      );
  }

  public upsertToolCallMessage(item: TimelineItem): void {
    this.assertWritable();
    if (item.kind === "tool_call" && item.toolCallId) {
      const existing = this.db
        .query(
          "SELECT id, tool_status, started_at FROM messages WHERE session_id = ? AND tool_call_id = ? AND kind = 'tool_call' ORDER BY seq DESC LIMIT 1",
        )
        .get(item.sessionId, item.toolCallId) as { id: string; tool_status: string | null; started_at: number | null } | null;
      if (existing) {
        const rank = (status: TimelineItem["toolStatus"] | string | null | undefined): number =>
          status === "completed" || status === "failed" ? 2 : status === "in_progress" ? 1 : 0;
        // SQLite timeline rows are immutable append-only rows, so upsert uses
        // delete/re-append. Never let a late duplicate regress a terminal state.
        if (rank(item.toolStatus) < rank(existing.tool_status)) return;
        if (item.startedAt === null || item.startedAt === undefined) {
          item.startedAt = existing.started_at !== null && existing.started_at !== undefined ? Number(existing.started_at) : null;
        }
        if (
          (item.toolStatus === "completed" || item.toolStatus === "failed") &&
          item.startedAt !== null &&
          item.startedAt !== undefined
        ) {
          item.finishedAt = item.finishedAt ?? item.createdAt;
          item.durationMs = item.durationMs ?? Math.max(0, item.finishedAt - item.startedAt);
        }
        this.db.query("DELETE FROM messages WHERE id = ?").run(existing.id);
      }
    }
    this.appendMessage(item);
  }

  public getMessage(id: string): TimelineItem | null {
    const r = this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapTimelineItem(r) : null;
  }

  public listMessages(sessionId: string, limit = 150): TimelineItem[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ?")
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTimelineItem(r));
  }

  public listAgentTimeline(agentId: string, limit = 150): TimelineItem[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE agent_id = ? ORDER BY created_at DESC, seq DESC LIMIT ?")
      .all(agentId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapTimelineItem(r));
  }

  public listAgentTimelineByKind(agentId: string, kind: TimelineItem["kind"], limit = 80): TimelineItem[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE agent_id = ? AND kind = ? ORDER BY created_at DESC, seq DESC LIMIT ?")
      .all(agentId, kind, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapTimelineItem(r));
  }

  public listActiveSessionMessages(
    sessionId: string,
    limit = 100,
    opts?: { kinds?: Array<TimelineItem["kind"]> },
  ): TimelineItem[] {
    const kinds =
      opts?.kinds && opts.kinds.length > 0
        ? opts.kinds
        : (["message", "status"] as Array<TimelineItem["kind"]>);
    const placeholders = kinds.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE session_id = ? AND active = 1 AND kind IN (${placeholders}) ORDER BY seq DESC LIMIT ?`,
      )
      .all(sessionId, ...kinds, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapTimelineItem(r));
  }

  private mapTimelineItem(r: Record<string, unknown>): TimelineItem {
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      sessionId: String(r.session_id),
      seq: Number(r.seq),
      kind: String(r.kind) as TimelineItem["kind"],
      role: String(r.role) as TimelineItem["role"],
      senderAgentId: r.sender_agent_id !== null && r.sender_agent_id !== undefined ? String(r.sender_agent_id) : null,
      senderRole: r.sender_role ? (String(r.sender_role) as TimelineItem["senderRole"]) : undefined,
      title: r.title ? String(r.title) : undefined,
      content: String(r.content),
      toolCallId: r.tool_call_id ? String(r.tool_call_id) : undefined,
      toolStatus: r.tool_status ? (String(r.tool_status) as TimelineItem["toolStatus"]) : undefined,
      exitCode: r.exit_code !== null && r.exit_code !== undefined ? Number(r.exit_code) : null,
      filePath: r.file_path ? String(r.file_path) : undefined,
      diffPreview: r.diff_preview ? String(r.diff_preview) : undefined,
      checkpointRef: r.checkpoint_ref ? String(r.checkpoint_ref) : null,
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      startedAt: r.started_at !== null && r.started_at !== undefined ? Number(r.started_at) : null,
      finishedAt: r.finished_at !== null && r.finished_at !== undefined ? Number(r.finished_at) : null,
      createdAt: Number(r.created_at),
    };
  }

  public searchMessages(
    query: string,
    limit = 10,
    opts?: { projectId?: string | null },
  ): Array<{ id: string; agentId: string; content: string; createdAt: number }> {
    const q = query.trim();
    if (!q) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const hasProjectFilter = opts !== undefined && "projectId" in opts;
    const projectId = opts?.projectId;

    if (!this.ftsStale) {
      for (const ftsQuery of this.buildFtsMatchQueries(q)) {
        try {
          let rows: Array<Record<string, unknown>>;
          if (hasProjectFilter && projectId === null) {
            rows = this.db
              .query(
                `SELECT m.id, m.agent_id, m.content, m.created_at
                 FROM messages_fts f
                 JOIN messages m ON m.rowid = f.rowid
                 JOIN agents a ON a.id = m.agent_id
                 WHERE a.project_id IS NULL AND messages_fts MATCH ?
                 ORDER BY bm25(messages_fts) LIMIT ?`,
              )
              .all(ftsQuery, safeLimit) as Array<Record<string, unknown>>;
          } else if (hasProjectFilter && typeof projectId === "string") {
            rows = this.db
              .query(
                `SELECT m.id, m.agent_id, m.content, m.created_at
                 FROM messages_fts f
                 JOIN messages m ON m.rowid = f.rowid
                 JOIN agents a ON a.id = m.agent_id
                 WHERE a.project_id = ? AND messages_fts MATCH ?
                 ORDER BY bm25(messages_fts) LIMIT ?`,
              )
              .all(projectId, ftsQuery, safeLimit) as Array<Record<string, unknown>>;
          } else {
            rows = this.db
              .query(
                `SELECT m.id, m.agent_id, m.content, m.created_at
                 FROM messages_fts f
                 JOIN messages m ON m.rowid = f.rowid
                 WHERE messages_fts MATCH ?
                 ORDER BY bm25(messages_fts) LIMIT ?`,
              )
              .all(ftsQuery, safeLimit) as Array<Record<string, unknown>>;
          }
          if (rows.length > 0) {
            return rows.map((r) => ({
              id: String(r.id),
              agentId: String(r.agent_id),
              content: String(r.content),
              createdAt: Number(r.created_at),
            }));
          }
        } catch {
          // Fall through to next query / LIKE fallback without mutating live index
        }
      }
    }

    let rows: Array<Record<string, unknown>>;
    if (hasProjectFilter && projectId === null) {
      rows = this.db
        .query(
          `SELECT m.id, m.agent_id, m.content, m.created_at
           FROM messages m
           JOIN agents a ON a.id = m.agent_id
           WHERE a.project_id IS NULL AND m.content LIKE ?
           ORDER BY m.created_at DESC LIMIT ?`,
        )
        .all(`%${q}%`, safeLimit) as Array<Record<string, unknown>>;
    } else if (hasProjectFilter && typeof projectId === "string") {
      rows = this.db
        .query(
          `SELECT m.id, m.agent_id, m.content, m.created_at
           FROM messages m
           JOIN agents a ON a.id = m.agent_id
           WHERE a.project_id = ? AND m.content LIKE ?
           ORDER BY m.created_at DESC LIMIT ?`,
        )
        .all(projectId, `%${q}%`, safeLimit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .query("SELECT id, agent_id, content, created_at FROM messages WHERE content LIKE ? ORDER BY created_at DESC LIMIT ?")
        .all(`%${q}%`, safeLimit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      content: String(r.content),
      createdAt: Number(r.created_at),
    }));
  }

  // --- Tasks ---

  public upsertTask(t: TaskRecord): void {
    this.assertWritable();
    const prior = this.getTask(t.id);
    const claimedAt =
      t.status === "claimed"
        ? prior
          ? prior.status === "claimed"
            ? (prior.claimedAt ?? t.updatedAt)
            : t.updatedAt
          : (t.claimedAt ?? t.updatedAt)
        : (prior?.claimedAt ?? t.claimedAt ?? null);
    t.claimedAt = claimedAt;
    this.db
      .query(
        `INSERT INTO tasks (id, project_id, parent_task_id, title, spec_md, status, priority, assigned_agent_id, source_annotation_id, worktree_path, worktree_branch, handoff_path, retry_count, depends_on_json, auto_retry_count, mission_id, engagement_id, requested_by_agent_id, request_status, triage_note, lease_owner_agent_id, lease_token, lease_expires_at, last_heartbeat_at, base_commit_sha, checkpoint_sha, owned_paths_json, done_conditions_json, failure_policy, claimed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           spec_md = excluded.spec_md,
           status = excluded.status,
           priority = excluded.priority,
           assigned_agent_id = excluded.assigned_agent_id,
           worktree_path = CASE WHEN ? = 1 THEN excluded.worktree_path ELSE tasks.worktree_path END,
           worktree_branch = excluded.worktree_branch,
           handoff_path = excluded.handoff_path,
           retry_count = excluded.retry_count,
           depends_on_json = CASE WHEN ? = 1 THEN excluded.depends_on_json ELSE tasks.depends_on_json END,
           auto_retry_count = CASE WHEN ? = 1 THEN excluded.auto_retry_count ELSE tasks.auto_retry_count END,
           mission_id = CASE WHEN ? = 1 THEN excluded.mission_id ELSE tasks.mission_id END,
           engagement_id = CASE WHEN ? = 1 THEN excluded.engagement_id ELSE tasks.engagement_id END,
           requested_by_agent_id = CASE WHEN ? = 1 THEN excluded.requested_by_agent_id ELSE tasks.requested_by_agent_id END,
           request_status = CASE WHEN ? = 1 THEN excluded.request_status ELSE tasks.request_status END,
           triage_note = CASE WHEN ? = 1 THEN excluded.triage_note ELSE tasks.triage_note END,
           lease_owner_agent_id = CASE WHEN ? = 1 THEN excluded.lease_owner_agent_id ELSE tasks.lease_owner_agent_id END,
           lease_token = CASE WHEN ? = 1 THEN excluded.lease_token ELSE tasks.lease_token END,
           lease_expires_at = CASE WHEN ? = 1 THEN excluded.lease_expires_at ELSE tasks.lease_expires_at END,
           last_heartbeat_at = CASE WHEN ? = 1 THEN excluded.last_heartbeat_at ELSE tasks.last_heartbeat_at END,
           base_commit_sha = CASE WHEN ? = 1 THEN excluded.base_commit_sha ELSE tasks.base_commit_sha END,
           checkpoint_sha = CASE WHEN ? = 1 THEN excluded.checkpoint_sha ELSE tasks.checkpoint_sha END,
           owned_paths_json = CASE WHEN ? = 1 THEN excluded.owned_paths_json ELSE tasks.owned_paths_json END,
           done_conditions_json = CASE WHEN ? = 1 THEN excluded.done_conditions_json ELSE tasks.done_conditions_json END,
           failure_policy = CASE WHEN ? = 1 THEN excluded.failure_policy ELSE tasks.failure_policy END,
           claimed_at = excluded.claimed_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        t.id,
        t.projectId,
        t.parentTaskId,
        t.title,
        t.specMd,
        t.status,
        t.priority,
        t.assignedAgentId,
        t.sourceAnnotationId,
        t.worktreePath ?? null,
        t.worktreeBranch,
        t.handoffPath,
        t.retryCount,
        JSON.stringify(t.dependsOn ?? []),
        t.autoRetryCount ?? 0,
        t.missionId ?? null,
        t.engagementId ?? null,
        t.requestedByAgentId ?? null,
        t.requestStatus ?? null,
        t.triageNote ?? null,
        t.leaseOwnerAgentId ?? null,
        t.leaseToken ?? null,
        t.leaseExpiresAt ?? null,
        t.lastHeartbeatAt ?? null,
        t.baseCommitSha ?? null,
        t.checkpointSha ?? null,
        JSON.stringify(t.ownedPaths ?? []),
        JSON.stringify(t.doneConditions ?? []),
        t.failurePolicy ?? null,
        claimedAt,
        t.createdAt,
        t.updatedAt,
        t.worktreePath !== undefined ? 1 : 0,
        t.dependsOn !== undefined ? 1 : 0,
        t.autoRetryCount !== undefined ? 1 : 0,
        t.missionId !== undefined ? 1 : 0,
        t.engagementId !== undefined ? 1 : 0,
        t.requestedByAgentId !== undefined ? 1 : 0,
        t.requestStatus !== undefined ? 1 : 0,
        t.triageNote !== undefined ? 1 : 0,
        t.leaseOwnerAgentId !== undefined ? 1 : 0,
        t.leaseToken !== undefined ? 1 : 0,
        t.leaseExpiresAt !== undefined ? 1 : 0,
        t.lastHeartbeatAt !== undefined ? 1 : 0,
        t.baseCommitSha !== undefined ? 1 : 0,
        t.checkpointSha !== undefined ? 1 : 0,
        t.ownedPaths !== undefined ? 1 : 0,
        t.doneConditions !== undefined ? 1 : 0,
        t.failurePolicy !== undefined ? 1 : 0,
      );
  }

  public getTask(id: string): TaskRecord | null {
    const r = this.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapTask(r) : null;
  }

  public listTasks(projectId?: string): TaskRecord[] {
    const rows = projectId
      ? (this.db.query("SELECT * FROM tasks WHERE project_id = ? ORDER BY priority ASC, created_at DESC").all(projectId) as Array<
          Record<string, unknown>
        >)
      : (this.db.query("SELECT * FROM tasks ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapTask(r));
  }

  private mapTask(r: Record<string, unknown>): TaskRecord {
    const ownedPaths = JSON.parse(String(r.owned_paths_json || "[]")) as string[];
    const doneConditions = JSON.parse(String(r.done_conditions_json || "[]")) as string[];
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      parentTaskId: r.parent_task_id ? String(r.parent_task_id) : null,
      title: String(r.title),
      specMd: String(r.spec_md),
      status: String(r.status) as TaskStatus,
      priority: Number(r.priority),
      assignedAgentId: r.assigned_agent_id ? String(r.assigned_agent_id) : null,
      sourceAnnotationId: r.source_annotation_id ? String(r.source_annotation_id) : null,
      ...(r.worktree_path !== null && r.worktree_path !== undefined
        ? { worktreePath: r.worktree_path ? String(r.worktree_path) : null }
        : {}),
      worktreeBranch: r.worktree_branch ? String(r.worktree_branch) : null,
      handoffPath: r.handoff_path ? String(r.handoff_path) : null,
      retryCount: Number(r.retry_count),
      dependsOn: JSON.parse(String(r.depends_on_json || "[]")) as string[],
      autoRetryCount: Number(r.auto_retry_count ?? 0),
      ...(r.mission_id ? { missionId: String(r.mission_id) } : {}),
      ...(r.engagement_id ? { engagementId: String(r.engagement_id) } : {}),
      ...(r.requested_by_agent_id ? { requestedByAgentId: String(r.requested_by_agent_id) } : {}),
      ...(r.request_status ? { requestStatus: String(r.request_status) as TaskRecord["requestStatus"] } : {}),
      ...(r.triage_note ? { triageNote: String(r.triage_note) } : {}),
      ...(r.lease_owner_agent_id ? { leaseOwnerAgentId: String(r.lease_owner_agent_id) } : {}),
      ...(r.lease_token ? { leaseToken: String(r.lease_token) } : {}),
      ...(r.lease_expires_at !== null && r.lease_expires_at !== undefined
        ? { leaseExpiresAt: Number(r.lease_expires_at) }
        : {}),
      ...(r.last_heartbeat_at !== null && r.last_heartbeat_at !== undefined
        ? { lastHeartbeatAt: Number(r.last_heartbeat_at) }
        : {}),
      ...(r.base_commit_sha ? { baseCommitSha: String(r.base_commit_sha) } : {}),
      ...(r.checkpoint_sha ? { checkpointSha: String(r.checkpoint_sha) } : {}),
      ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
      ...(doneConditions.length > 0 ? { doneConditions } : {}),
      ...(r.failure_policy ? { failurePolicy: String(r.failure_policy) as FailurePolicy } : {}),
      claimedAt: r.claimed_at !== null && r.claimed_at !== undefined ? Number(r.claimed_at) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Annotations ---

  public upsertAnnotation(a: AnnotationRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO annotations (id, project_id, target_type, file_path, anchor_json, comment, snapshot_data_url, status, linked_task_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           comment = excluded.comment,
           status = excluded.status,
           linked_task_id = excluded.linked_task_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        a.id,
        a.projectId,
        a.targetType,
        a.filePath,
        JSON.stringify(a.anchor),
        a.comment,
        a.snapshotDataUrl,
        a.status,
        a.linkedTaskId,
        a.createdAt,
        a.updatedAt,
      );
  }

  public getAnnotation(id: string): AnnotationRecord | null {
    const r = this.db.query("SELECT * FROM annotations WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapAnnotation(r) : null;
  }

  public listAnnotations(projectId?: string): AnnotationRecord[] {
    const rows = projectId
      ? (this.db.query("SELECT * FROM annotations WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Array<
          Record<string, unknown>
        >)
      : (this.db.query("SELECT * FROM annotations ORDER BY created_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapAnnotation(r));
  }

  private mapAnnotation(r: Record<string, unknown>): AnnotationRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      targetType: String(r.target_type) as AnnotationRecord["targetType"],
      filePath: String(r.file_path),
      anchor: JSON.parse(String(r.anchor_json)) as AnnotationAnchor,
      comment: String(r.comment),
      snapshotDataUrl: r.snapshot_data_url ? String(r.snapshot_data_url) : null,
      status: String(r.status) as AnnotationStatus,
      linkedTaskId: r.linked_task_id ? String(r.linked_task_id) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Memory Fact Graph (Supermemory pattern) ---

  public insertMemoryFact(params: {
    id?: string;
    namespace: string;
    docId?: string | null;
    entity?: string;
    factText: string;
    kind: MemoryKind;
    isStatic?: boolean;
    isInference?: boolean;
    confidence?: number;
    forgetAfter?: number | null;
    supersedesFactId?: string | null;
    extendsFactId?: string | null;
    derivedFromFactIds?: string[];
  }): MemoryFactRecord {
    this.assertWritable();
    const now = Date.now();
    const id = params.id ?? newId("mem");
    let version = 1;

    // Normalize legacy second-scale forgetAfter (< 1e11) to epoch milliseconds.
    const forgetAfterMs =
      params.forgetAfter !== null && params.forgetAfter !== undefined
        ? params.forgetAfter > 0 && params.forgetAfter < 1e11
          ? params.forgetAfter * 1000
          : params.forgetAfter
        : null;

    if (params.supersedesFactId) {
      const prev = this.db
        .query("SELECT version FROM memory_facts WHERE id = ? AND namespace = ?")
        .get(params.supersedesFactId, params.namespace) as {
        version: number;
      } | null;
      if (prev) {
        version = Number(prev.version) + 1;
        this.db
          .query("UPDATE memory_facts SET is_latest = 0, updated_at = ? WHERE id = ? AND namespace = ?")
          .run(now, params.supersedesFactId, params.namespace);
      }
    }

    this.db
      .query(
        `INSERT INTO memory_facts (id, namespace, doc_id, entity, fact_text, kind, version, is_latest, is_forgotten, is_inference, is_static, confidence, valid_from, forget_after, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.namespace,
        params.docId ?? null,
        params.entity ?? "general",
        params.factText,
        params.kind,
        version,
        params.isInference ? 1 : 0,
        params.isStatic ? 1 : 0,
        params.confidence ?? 0.85,
        now,
        forgetAfterMs,
        now,
        now,
      );

    if (params.supersedesFactId) {
      this.addMemoryEdge(id, params.supersedesFactId, "updates");
    }
    if (params.extendsFactId) {
      this.addMemoryEdge(id, params.extendsFactId, "extends");
    }
    for (const src of params.derivedFromFactIds ?? []) {
      this.addMemoryEdge(id, src, "derives");
    }

    return expectDefined(this.getMemoryFact(id));
  }

  public addMemoryEdge(srcId: string, dstId: string, rel: MemoryRelation): void {
    this.assertWritable();
    this.db
      .query("INSERT OR IGNORE INTO memory_edges (src_id, dst_id, rel, created_at) VALUES (?, ?, ?, ?)")
      .run(srcId, dstId, rel, Date.now());
  }

  public getMemoryFact(id: string): MemoryFactRecord | null {
    const r = this.db.query("SELECT * FROM memory_facts WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapMemoryFact(r) : null;
  }

  public listLiveMemoryFacts(namespace: string, opts?: { isStatic?: boolean; limit?: number }): MemoryFactRecord[] {
    const limit = opts?.limit ?? 50;
    const rows =
      opts?.isStatic === undefined
        ? (this.db
            .query("SELECT * FROM live_memory_facts WHERE namespace = ? ORDER BY updated_at DESC LIMIT ?")
            .all(namespace, limit) as Array<Record<string, unknown>>)
        : (this.db
            .query("SELECT * FROM live_memory_facts WHERE namespace = ? AND is_static = ? ORDER BY updated_at DESC LIMIT ?")
            .all(namespace, opts.isStatic ? 1 : 0, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapMemoryFact(r));
  }

  public sweepExpiredMemoryFacts(): number {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const now = Date.now();
      const rows = this.db
        .query(
          "UPDATE memory_facts SET is_forgotten = 1, forget_reason = 'expired', updated_at = ? WHERE is_forgotten = 0 AND forget_after IS NOT NULL AND forget_after <= ? RETURNING id",
        )
        .all(now, now) as Array<{ id: string }>;
      return rows.length;
    });
  }

  private buildFtsMatchQueries(rawQuery: string): string[] {
    const rawTokens = rawQuery.match(/[\p{L}\p{N}_]+/gu) ?? [];
    const seen = new Set<string>();
    const tokens: string[] = [];
    for (const tok of rawTokens) {
      const lower = tok.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      tokens.push(tok);
      if (tokens.length >= 16) break;
    }
    if (tokens.length === 0) return [];
    const quoted = tokens.map((t) => `"${t}"`);
    if (quoted.length === 1) return [expectDefined(quoted[0])];
    return [quoted.join(" "), quoted.join(" OR ")];
  }

  public searchLiveMemoryFacts(namespace: string, query: string, limit = 8): MemoryFactRecord[] {
    return this.listAllLiveFacts({ namespace, query, limit });
  }

  public listAllLiveFacts(opts?: { namespace?: string; query?: string; limit?: number }): MemoryFactRecord[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(opts?.limit ?? 100)));
    const ns = opts?.namespace?.trim() || undefined;
    const q = opts?.query?.trim() || undefined;

    if (!q) {
      const rows = ns
        ? (this.db
            .query("SELECT * FROM live_memory_facts WHERE namespace = ? ORDER BY updated_at DESC LIMIT ?")
            .all(ns, limit) as Array<Record<string, unknown>>)
        : (this.db
            .query("SELECT * FROM live_memory_facts ORDER BY updated_at DESC LIMIT ?")
            .all(limit) as Array<Record<string, unknown>>);
      return rows.map((r) => this.mapMemoryFact(r));
    }

    if (!this.ftsStale) {
      for (const ftsQuery of this.buildFtsMatchQueries(q)) {
        try {
          const rows = ns
            ? (this.db
                .query(
                  `SELECT lf.* FROM facts_fts f
                   JOIN live_memory_facts lf ON lf.rowid = f.rowid
                   WHERE lf.namespace = ? AND facts_fts MATCH ?
                   ORDER BY bm25(facts_fts) LIMIT ?`,
                )
                .all(ns, ftsQuery, limit) as Array<Record<string, unknown>>)
            : (this.db
                .query(
                  `SELECT lf.* FROM facts_fts f
                   JOIN live_memory_facts lf ON lf.rowid = f.rowid
                   WHERE facts_fts MATCH ?
                   ORDER BY bm25(facts_fts) LIMIT ?`,
                )
                .all(ftsQuery, limit) as Array<Record<string, unknown>>);
          if (rows.length > 0) return rows.map((r) => this.mapMemoryFact(r));
        } catch {
          // Fallback to next query / LIKE
        }
      }
    }

    const like = `%${q}%`;
    const rows = ns
      ? (this.db
          .query(
            "SELECT * FROM live_memory_facts WHERE namespace = ? AND (fact_text LIKE ? OR entity LIKE ?) ORDER BY updated_at DESC LIMIT ?",
          )
          .all(ns, like, like, limit) as Array<Record<string, unknown>>)
      : (this.db
          .query(
            "SELECT * FROM live_memory_facts WHERE (fact_text LIKE ? OR entity LIKE ?) ORDER BY updated_at DESC LIMIT ?",
          )
          .all(like, like, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapMemoryFact(r));
  }

  public forgetMemoryFact(factId: string, reason: string): boolean {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const res = this.db
        .query("UPDATE memory_facts SET is_forgotten = 1, is_latest = 0, forget_reason = ?, updated_at = ? WHERE id = ? AND is_forgotten = 0")
        .run(reason, Date.now(), factId);
      return res.changes > 0;
    });
  }

  public upsertMemoryEmbedding(factId: string, model: string, vector: number[]): void {
    if (!factId || !model || !Array.isArray(vector) || vector.length === 0) return;
    this.assertWritable();
    const f32 = new Float32Array(vector);
    const blob = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    this.db
      .query(
        `INSERT INTO memory_embeddings (fact_id, model, dims, vector_blob, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(fact_id) DO UPDATE SET
           model = excluded.model,
           dims = excluded.dims,
           vector_blob = excluded.vector_blob,
           updated_at = excluded.updated_at`,
      )
      .run(factId, model, f32.length, blob, Date.now());
  }

  public listMemoryEmbeddingsByNamespace(
    namespace: string,
  ): Array<{ factId: string; model: string; dims: number; vector: Float32Array }> {
    const rows = this.db
      .query(
        `SELECT me.fact_id, me.model, me.dims, me.vector_blob
         FROM memory_embeddings me
         JOIN live_memory_facts lf ON lf.id = me.fact_id
         WHERE lf.namespace = ?`,
      )
      .all(namespace) as Array<{ fact_id: string; model: string; dims: number; vector_blob: Uint8Array | ArrayBuffer }>;

    const out: Array<{ factId: string; model: string; dims: number; vector: Float32Array }> = [];
    for (const r of rows) {
      const rawBytes = r.vector_blob instanceof Uint8Array ? r.vector_blob : new Uint8Array(r.vector_blob);
      const dims = Math.min(Number(r.dims), Math.floor(rawBytes.byteLength / 4));
      if (dims <= 0) continue;
      // Copy into a freshly allocated buffer to guarantee 4-byte Float32Array alignment.
      const aligned = new Uint8Array(dims * 4);
      aligned.set(rawBytes.subarray(0, dims * 4));
      out.push({
        factId: String(r.fact_id),
        model: String(r.model),
        dims,
        vector: new Float32Array(aligned.buffer, 0, dims),
      });
    }
    return out;
  }

  public getRelatedFacts(factIds: string | string[], maxHops = 3): MemoryFactRecord[] {
    const seeds = [...new Set((Array.isArray(factIds) ? factIds : [factIds]).filter(Boolean))];
    if (seeds.length === 0) return [];
    const hops = Math.min(Math.max(Math.trunc(maxHops), 1), 3);
    const valuesSql = seeds.map(() => "(?, 0)").join(", ");
    const placeholders = seeds.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `WITH RECURSIVE walk(id, depth) AS (
           VALUES ${valuesSql}
           UNION
           SELECT CASE WHEN e.src_id = w.id THEN e.dst_id ELSE e.src_id END, w.depth + 1
           FROM walk w
           JOIN memory_edges e ON e.src_id = w.id OR e.dst_id = w.id
           WHERE w.depth < ?
         )
         SELECT DISTINCT f.* FROM walk w
         JOIN live_memory_facts f ON f.id = w.id
         WHERE w.depth > 0 AND f.id NOT IN (${placeholders})`,
      )
      .all(...seeds, hops, ...seeds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemoryFact(r));
  }

  private mapMemoryFact(r: Record<string, unknown>): MemoryFactRecord {
    return {
      id: String(r.id),
      namespace: String(r.namespace),
      docId: r.doc_id ? String(r.doc_id) : null,
      entity: String(r.entity),
      factText: String(r.fact_text),
      kind: String(r.kind) as MemoryKind,
      version: Number(r.version),
      isLatest: Number(r.is_latest) === 1,
      isForgotten: Number(r.is_forgotten) === 1,
      isInference: Number(r.is_inference) === 1,
      isStatic: Number(r.is_static) === 1,
      confidence: Number(r.confidence),
      validFrom: Number(r.valid_from),
      forgetAfter: r.forget_after !== null && r.forget_after !== undefined ? Number(r.forget_after) : null,
      forgetReason: r.forget_reason ? String(r.forget_reason) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Inbox Notices ---

  public addInboxNotice(level: "info" | "warn" | "action", message: string, opts?: { projectId?: string; agentId?: string }): string {
    this.assertWritable();
    const id = newId("ntc");
    this.db
      .query("INSERT INTO inbox_notices (id, level, project_id, agent_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, level, opts?.projectId ?? null, opts?.agentId ?? null, message, Date.now());
    return id;
  }

  public listInboxNotices(limit = 20): Array<{
    id: string;
    level: "info" | "warn" | "action";
    projectId?: string;
    agentId?: string;
    message: string;
    createdAt: number;
  }> {
    const rows = this.db
      .query("SELECT * FROM inbox_notices WHERE dismissed = 0 ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      level: String(r.level) as "info" | "warn" | "action",
      projectId: r.project_id ? String(r.project_id) : undefined,
      agentId: r.agent_id ? String(r.agent_id) : undefined,
      message: String(r.message),
      createdAt: Number(r.created_at),
    }));
  }

  // --- Checkpoints & Event Queries ---

  public upsertCheckpoint(cp: {
    id: string;
    scopeKey: string;
    agentId: string;
    cwd: string;
    turnNum: number;
    refName: string;
    commitSha: string;
    createdAt: number;
  }): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      this.db
        .query(
          `INSERT OR REPLACE INTO checkpoints (id, scope_key, agent_id, cwd, turn_num, ref_name, commit_sha, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(cp.id, cp.scopeKey, cp.agentId, cp.cwd, cp.turnNum, cp.refName, cp.commitSha, cp.createdAt);
    });
  }

  public getCheckpoint(id: string): {
    id: string;
    scopeKey: string;
    agentId: string;
    cwd: string;
    turnNum: number;
    refName: string;
    commitSha: string;
    createdAt: number;
  } | null {
    const r = this.db.query("SELECT * FROM checkpoints WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: String(r.id),
      scopeKey: String(r.scope_key),
      agentId: String(r.agent_id),
      cwd: String(r.cwd),
      turnNum: Number(r.turn_num),
      refName: String(r.ref_name),
      commitSha: String(r.commit_sha),
      createdAt: Number(r.created_at),
    };
  }

  public listRecentEvents(topic: string, eventType: string, limit = 20): unknown[] {
    const rows = this.db
      .query("SELECT payload_json FROM events WHERE topic = ? AND event_type = ? ORDER BY seq DESC LIMIT ?")
      .all(topic, eventType, limit) as Array<{ payload_json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.payload_json));
  }

  // --- Phase 3: Conflict Debates ---

  public upsertDebate(d: DebateRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO debates (id, project_id, task_id, topic, reason, participant_agent_ids_json, status, round_count, max_rounds, escalated_to_agent_id, resolution_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           round_count = excluded.round_count,
           escalated_to_agent_id = excluded.escalated_to_agent_id,
           resolution_summary = excluded.resolution_summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        d.id,
        d.projectId,
        d.taskId,
        d.topic,
        d.reason,
        JSON.stringify(d.participantAgentIds),
        d.status,
        d.roundCount,
        d.maxRounds,
        d.escalatedToAgentId,
        d.resolutionSummary,
        d.createdAt,
        d.updatedAt,
      );
  }

  public getDebate(id: string): DebateRecord | null {
    const r = this.db.query("SELECT * FROM debates WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapDebate(r) : null;
  }

  public listDebates(projectId?: string): DebateRecord[] {
    const rows = projectId
      ? (this.db.query("SELECT * FROM debates WHERE project_id = ? ORDER BY updated_at DESC").all(projectId) as Array<
          Record<string, unknown>
        >)
      : (this.db.query("SELECT * FROM debates ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapDebate(r));
  }

  private mapDebate(r: Record<string, unknown>): DebateRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      taskId: r.task_id ? String(r.task_id) : null,
      topic: String(r.topic),
      reason: String(r.reason),
      participantAgentIds: JSON.parse(String(r.participant_agent_ids_json || "[]")) as string[],
      status: String(r.status) as DebateStatus,
      roundCount: Number(r.round_count),
      maxRounds: Number(r.max_rounds),
      escalatedToAgentId: r.escalated_to_agent_id ? String(r.escalated_to_agent_id) : null,
      resolutionSummary: r.resolution_summary ? String(r.resolution_summary) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public appendDebateMessage(m: DebateMessageRecord): void {
    this.assertWritable();
    this.db
      .query(
        "INSERT INTO debate_messages (id, debate_id, round_num, agent_id, position, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(m.id, m.debateId, m.roundNum, m.agentId, m.position, m.evidence, m.createdAt);
  }

  public listDebateMessages(debateId: string): DebateMessageRecord[] {
    const rows = this.db
      .query("SELECT * FROM debate_messages WHERE debate_id = ? ORDER BY round_num ASC, created_at ASC")
      .all(debateId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      debateId: String(r.debate_id),
      roundNum: Number(r.round_num),
      agentId: String(r.agent_id),
      position: String(r.position),
      evidence: r.evidence ? String(r.evidence) : null,
      createdAt: Number(r.created_at),
    }));
  }

  // --- Phase 3: Independent Verifications ---

  public upsertVerification(v: VerificationReportRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT OR REPLACE INTO verifications (id, project_id, target_kind, target_id, author_agent_id, author_provider, verifier_agent_id, verifier_session_id, verifier_provider, verifier_model, cross_family, verdict, summary, checks_json, findings_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        v.id,
        v.projectId,
        v.targetKind,
        v.targetId,
        v.authorAgentId,
        v.authorProvider,
        v.verifierAgentId,
        v.verifierSessionId,
        v.verifierProvider,
        v.verifierModel,
        v.crossFamily ? 1 : 0,
        v.verdict,
        v.summary,
        JSON.stringify(v.checks),
        JSON.stringify(v.findings),
        v.createdAt,
      );
  }

  public getVerification(id: string): VerificationReportRecord | null {
    const r = this.db.query("SELECT * FROM verifications WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapVerification(r) : null;
  }

  public listVerifications(opts?: { projectId?: string; targetKind?: "task" | "selfmod"; targetId?: string; limit?: number }): VerificationReportRecord[] {
    const limit = opts?.limit ?? 40;
    let rows: Array<Record<string, unknown>>;
    if (opts?.targetKind && opts?.targetId) {
      rows = this.db
        .query("SELECT * FROM verifications WHERE target_kind = ? AND target_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(opts.targetKind, opts.targetId, limit) as Array<Record<string, unknown>>;
    } else if (opts?.targetKind) {
      rows = this.db
        .query("SELECT * FROM verifications WHERE target_kind = ? ORDER BY created_at DESC LIMIT ?")
        .all(opts.targetKind, limit) as Array<Record<string, unknown>>;
    } else if (opts?.projectId) {
      rows = this.db
        .query("SELECT * FROM verifications WHERE project_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(opts.projectId, limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db.query("SELECT * FROM verifications ORDER BY created_at DESC LIMIT ?").all(limit) as Array<
        Record<string, unknown>
      >;
    }
    return rows.map((r) => this.mapVerification(r));
  }

  public listVerificationsByTarget(targetKind: "task" | "selfmod", limit = 40): VerificationReportRecord[] {
    const rows = this.db
      .query("SELECT * FROM verifications WHERE target_kind = ? ORDER BY created_at DESC LIMIT ?")
      .all(targetKind, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVerification(r));
  }

  private mapVerification(r: Record<string, unknown>): VerificationReportRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      targetKind: String(r.target_kind) as "task" | "selfmod",
      targetId: String(r.target_id),
      authorAgentId: r.author_agent_id ? String(r.author_agent_id) : null,
      authorProvider: r.author_provider ? String(r.author_provider) : null,
      verifierAgentId: String(r.verifier_agent_id),
      verifierSessionId: String(r.verifier_session_id),
      verifierProvider: String(r.verifier_provider),
      verifierModel: String(r.verifier_model),
      crossFamily: Number(r.cross_family) === 1,
      verdict: String(r.verdict) as VerificationVerdict,
      summary: String(r.summary),
      checks: JSON.parse(String(r.checks_json || "[]")) as VerificationCheckResult[],
      findings: JSON.parse(String(r.findings_json || "[]")) as string[],
      createdAt: Number(r.created_at),
    };
  }

  // --- Phase 3: Self-Modification Proposals ---

  public upsertSelfModProposal(p: SelfModProposalRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO self_mod_proposals (id, kind, target_id, title, rationale, author_agent_id, staging_path, live_path, backup_path, content_sha256, status, verification_id, verification_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           backup_path = excluded.backup_path,
           status = excluded.status,
           verification_id = excluded.verification_id,
           verification_summary = excluded.verification_summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        p.id,
        p.kind,
        p.targetId,
        p.title,
        p.rationale,
        p.authorAgentId,
        p.stagingPath,
        p.livePath,
        p.backupPath,
        p.contentSha256,
        p.status,
        p.verificationId,
        p.verificationSummary,
        p.createdAt,
        p.updatedAt,
      );
  }

  public getSelfModProposal(id: string): SelfModProposalRecord | null {
    const r = this.db.query("SELECT * FROM self_mod_proposals WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapSelfModProposal(r) : null;
  }

  public listSelfModProposals(limit = 40): SelfModProposalRecord[] {
    const rows = this.db
      .query("SELECT * FROM self_mod_proposals ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSelfModProposal(r));
  }

  private mapSelfModProposal(r: Record<string, unknown>): SelfModProposalRecord {
    return {
      id: String(r.id),
      kind: String(r.kind) as SelfModKind,
      targetId: String(r.target_id),
      title: String(r.title),
      rationale: String(r.rationale),
      authorAgentId: r.author_agent_id ? String(r.author_agent_id) : null,
      stagingPath: String(r.staging_path),
      livePath: String(r.live_path),
      backupPath: r.backup_path ? String(r.backup_path) : null,
      contentSha256: String(r.content_sha256),
      status: String(r.status) as SelfModStatus,
      verificationId: r.verification_id ? String(r.verification_id) : null,
      verificationSummary: r.verification_summary ? String(r.verification_summary) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Schema v6: Usage Ledger & Budget Policies ---

  public insertUsageLedger(entry: UsageLedgerRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO usage_ledger (id, ts, provider, model, runtime_kind, billing_mode, project_id, mission_id, schedule_id, task_id, agent_id, session_id, token_in, token_out, cache_read_tokens, cache_write_tokens, cost_usd, cost_status, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.ts,
        entry.provider,
        entry.model,
        entry.runtimeKind,
        entry.billingMode ?? null,
        entry.projectId ?? null,
        entry.missionId ?? null,
        entry.scheduleId ?? null,
        entry.taskId ?? null,
        entry.agentId ?? null,
        entry.sessionId ?? null,
        entry.tokenIn,
        entry.tokenOut,
        entry.cacheReadTokens,
        entry.cacheWriteTokens,
        entry.costUsd,
        entry.costStatus,
        JSON.stringify(entry.meta ?? {}),
      );
  }

  private buildUsageScopeFilter(
    scopeType: BudgetScopeType,
    scopeId: string,
    sinceMs?: number,
  ): { whereSql: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    switch (scopeType) {
      case "global_daily": {
        const d = new Date();
        const startOfUtcDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        clauses.push("ts >= ?");
        params.push(sinceMs ?? startOfUtcDay);
        return { whereSql: clauses.join(" AND "), params };
      }
      case "project":
        clauses.push("project_id = ?");
        params.push(scopeId);
        break;
      case "schedule":
        clauses.push("schedule_id = ?");
        params.push(scopeId);
        break;
      case "mission":
        clauses.push("mission_id = ?");
        params.push(scopeId);
        break;
      case "task":
        clauses.push("task_id = ?");
        params.push(scopeId);
        break;
    }

    if (sinceMs !== undefined) {
      clauses.push("ts >= ?");
      params.push(sinceMs);
    }
    return { whereSql: clauses.join(" AND "), params };
  }

  public sumUsageUsdForScope(scopeType: BudgetScopeType, scopeId: string, sinceMs?: number): number {
    const { whereSql, params } = this.buildUsageScopeFilter(scopeType, scopeId, sinceMs);
    const row = this.db
      .query(`SELECT coalesce(sum(cost_usd), 0) AS total_usd FROM usage_ledger WHERE ${whereSql}`)
      .get(...params) as { total_usd: number } | null;
    return Number(row?.total_usd ?? 0);
  }

  public getUsageTotalsForScope(
    scopeType: BudgetScopeType,
    scopeId: string,
    sinceMs?: number,
  ): {
    costUsd: number;
    tokenIn: number;
    tokenOut: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    count: number;
  } {
    const { whereSql, params } = this.buildUsageScopeFilter(scopeType, scopeId, sinceMs);
    const row = this.db
      .query(
        `SELECT
           coalesce(sum(cost_usd), 0) AS cost_usd,
           coalesce(sum(token_in), 0) AS token_in,
           coalesce(sum(token_out), 0) AS token_out,
           coalesce(sum(cache_read_tokens), 0) AS cache_read_tokens,
           coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens,
           count(*) AS cnt
         FROM usage_ledger WHERE ${whereSql}`,
      )
      .get(...params) as Record<string, unknown> | null;
    return {
      costUsd: Number(row?.cost_usd ?? 0),
      tokenIn: Number(row?.token_in ?? 0),
      tokenOut: Number(row?.token_out ?? 0),
      cacheReadTokens: Number(row?.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(row?.cache_write_tokens ?? 0),
      count: Number(row?.cnt ?? 0),
    };
  }

  public countByosCallsSince(sinceMs: number, opts?: { projectId?: string; missionId?: string }): number {
    const clauses = ["billing_mode = 'byos_subscription'", "ts >= ?"];
    const params: Array<string | number> = [sinceMs];
    if (opts?.projectId) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts?.missionId) {
      clauses.push("mission_id = ?");
      params.push(opts.missionId);
    }
    const row = this.db
      .query(`SELECT count(*) AS cnt FROM usage_ledger WHERE ${clauses.join(" AND ")}`)
      .get(...params) as { cnt: number } | null;
    return Number(row?.cnt ?? 0);
  }

  public upsertBudgetPolicy(policy: BudgetPolicyRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO budget_policies (scope_type, scope_id, soft_usd, hard_usd, max_turns, max_byos_calls_per_hour, kill_switch, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id) DO UPDATE SET
           soft_usd = excluded.soft_usd,
           hard_usd = excluded.hard_usd,
           max_turns = excluded.max_turns,
           max_byos_calls_per_hour = excluded.max_byos_calls_per_hour,
           kill_switch = excluded.kill_switch,
           updated_at = excluded.updated_at`,
      )
      .run(
        policy.scopeType,
        policy.scopeId,
        policy.softUsd ?? null,
        policy.hardUsd ?? null,
        policy.maxTurns ?? null,
        policy.maxByosCallsPerHour ?? null,
        policy.killSwitch ? 1 : 0,
        policy.updatedAt,
      );
  }

  public getBudgetPolicy(scopeType: BudgetScopeType, scopeId: string): BudgetPolicyRecord | null {
    const r = this.db
      .query("SELECT * FROM budget_policies WHERE scope_type = ? AND scope_id = ?")
      .get(scopeType, scopeId) as Record<string, unknown> | null;
    return r ? this.mapBudgetPolicy(r) : null;
  }

  public listBudgetPolicies(scopeType?: BudgetScopeType): BudgetPolicyRecord[] {
    const rows = scopeType
      ? (this.db
          .query("SELECT * FROM budget_policies WHERE scope_type = ? ORDER BY updated_at DESC")
          .all(scopeType) as Array<Record<string, unknown>>)
      : (this.db.query("SELECT * FROM budget_policies ORDER BY updated_at DESC").all() as Array<
          Record<string, unknown>
        >);
    return rows.map((r) => this.mapBudgetPolicy(r));
  }

  public setGlobalKillSwitch(enabled: boolean): void {
    this.assertWritable();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO budget_policies (scope_type, scope_id, kill_switch, updated_at)
         VALUES ('global_daily', 'global', ?, ?)
         ON CONFLICT(scope_type, scope_id) DO UPDATE SET
           kill_switch = excluded.kill_switch,
           updated_at = excluded.updated_at`,
      )
      .run(enabled ? 1 : 0, now);
  }

  private mapBudgetPolicy(r: Record<string, unknown>): BudgetPolicyRecord {
    return {
      scopeType: String(r.scope_type) as BudgetScopeType,
      scopeId: String(r.scope_id),
      softUsd: r.soft_usd !== null && r.soft_usd !== undefined ? Number(r.soft_usd) : null,
      hardUsd: r.hard_usd !== null && r.hard_usd !== undefined ? Number(r.hard_usd) : null,
      maxTurns: r.max_turns !== null && r.max_turns !== undefined ? Number(r.max_turns) : null,
      maxByosCallsPerHour:
        r.max_byos_calls_per_hour !== null && r.max_byos_calls_per_hour !== undefined
          ? Number(r.max_byos_calls_per_hour)
          : null,
      killSwitch: Number(r.kill_switch ?? 0) === 1,
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Schema v6: Durable Escalations & Permission Grants ---

  public insertEscalation(esc: EscalationRecord): void {
    this.assertWritable();
    const typedOptions: TypedEscalationOption[] =
      esc.options ??
      (esc.report.options ?? []).map((o) => ({
        id: o.id,
        label: o.label,
        description: o.summary,
      }));
    const recommendedOption = esc.recommendedOption ?? esc.report.recommendation?.optionId ?? null;
    this.db
      .query(
        `INSERT INTO escalations (id, kind, project_id, mission_id, task_id, agent_id, session_id, risk_tier, title, summary, evidence_json, options_json, steelman_json, assumptions_json, recommendation_json, second_opinion_json, state, decision, decided_by, channel, nonce_hash, resume_policy, recommended_option, typed_options_json, snooze_until, engagement_id, custom_reply, created_at, expires_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        esc.id,
        esc.kind,
        esc.projectId ?? null,
        esc.missionId ?? null,
        esc.taskId ?? null,
        esc.agentId ?? null,
        esc.sessionId ?? null,
        esc.riskTier,
        esc.title,
        esc.summary,
        JSON.stringify(esc.report.evidence ?? []),
        JSON.stringify(esc.report.options ?? []),
        JSON.stringify(esc.report.steelman ?? {}),
        JSON.stringify(esc.report.assumptions ?? []),
        esc.report.recommendation ? JSON.stringify(esc.report.recommendation) : null,
        esc.report.secondOpinion ? JSON.stringify(esc.report.secondOpinion) : null,
        esc.state,
        esc.decision ?? null,
        esc.decidedBy ?? null,
        esc.channel ?? null,
        esc.nonceHash ?? null,
        esc.resumePolicy,
        recommendedOption,
        JSON.stringify(typedOptions),
        esc.snoozeUntil ?? null,
        esc.engagementId ?? null,
        esc.customReply ?? null,
        esc.createdAt,
        esc.expiresAt ?? null,
        esc.decidedAt ?? null,
      );
  }

  public getEscalation(id: string): EscalationRecord | null {
    const r = this.db.query("SELECT * FROM escalations WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapEscalation(r) : null;
  }

  /**
   * Returns the latest `decided_at` timestamp of a resolved PM <-> PM hop-limit
   * decision escalation for the given engagement pair (in either direction), or 0
   * if no such escalation has been decided yet.
   */
  public getLastDecidedPmHandoverEscalationAt(
    projectId: string,
    engagementA: string,
    engagementB: string,
  ): number {
    const rows = this.db
      .query(
        `SELECT decided_at, evidence_json
         FROM escalations
         WHERE project_id = ?
           AND kind = 'decision'
           AND state = 'decided'
           AND decided_at IS NOT NULL
           AND title LIKE 'PM ↔ PM handover hop limit%'
         ORDER BY decided_at DESC`,
      )
      .all(projectId) as Array<{ decided_at: number; evidence_json: string }>;
    for (const row of rows) {
      const reportText = row.evidence_json ?? "";
      const matchesPair =
        (reportText.includes(`from=${engagementA}`) && reportText.includes(`to=${engagementB}`)) ||
        (reportText.includes(`from=${engagementB}`) && reportText.includes(`to=${engagementA}`));
      if (matchesPair) {
        return Number(row.decided_at) || 0;
      }
    }
    return 0;
  }

  public listPendingEscalations(opts?: {
    projectId?: string;
    missionId?: string;
    agentId?: string;
    engagementId?: string;
    includeSnoozed?: boolean;
    limit?: number;
  }): EscalationRecord[] {
    const clauses = ["state = 'pending'"];
    const params: Array<string | number> = [];
    if (opts?.projectId) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts?.missionId) {
      clauses.push("mission_id = ?");
      params.push(opts.missionId);
    }
    if (opts?.agentId) {
      clauses.push("agent_id = ?");
      params.push(opts.agentId);
    }
    if (opts?.engagementId) {
      clauses.push("engagement_id = ?");
      params.push(opts.engagementId);
    }
    if (opts?.includeSnoozed === false) {
      clauses.push("(snooze_until IS NULL OR snooze_until <= ?)");
      params.push(Date.now());
    }
    const limit = Math.max(1, Math.min(500, Math.trunc(opts?.limit ?? 100)));
    params.push(limit);
    const rows = this.db
      .query(`SELECT * FROM escalations WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEscalation(r));
  }

  public claimEscalationDecision(params: {
    id: string;
    decision: string;
    customReply?: string | null;
    decidedBy?: string | null;
    channel?: string | null;
    decidedAt?: number;
  }): EscalationRecord | null {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const now = params.decidedAt ?? Date.now();
      const row = this.db
        .query(
          `UPDATE escalations
           SET state = 'decided', decision = ?, custom_reply = COALESCE(?, custom_reply), snooze_until = NULL, decided_by = ?, channel = ?, decided_at = ?
           WHERE id = ? AND state = 'pending'
           RETURNING *`,
        )
        .get(
          params.decision,
          params.customReply ?? null,
          params.decidedBy ?? null,
          params.channel ?? null,
          now,
          params.id,
        ) as Record<string, unknown> | null;
      return row ? this.mapEscalation(row) : null;
    });
  }

  public snoozeEscalation(id: string, snoozeUntil: number): EscalationRecord | null {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const row = this.db
        .query(
          `UPDATE escalations
           SET snooze_until = ?
           WHERE id = ? AND state = 'pending'
           RETURNING *`,
        )
        .get(snoozeUntil, id) as Record<string, unknown> | null;
      return row ? this.mapEscalation(row) : null;
    });
  }

  public updateEscalationSecondOpinion(id: string, secondOpinion: DecisionSecondOpinion): EscalationRecord | null {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const row = this.db
        .query("UPDATE escalations SET second_opinion_json = ? WHERE id = ? RETURNING *")
        .get(JSON.stringify(secondOpinion), id) as Record<string, unknown> | null;
      return row ? this.mapEscalation(row) : null;
    });
  }

  public expirePendingEscalations(now = Date.now()): EscalationRecord[] {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const rows = this.db
        .query(
          `UPDATE escalations
           SET state = 'expired', decided_at = ?
           WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?
           RETURNING *`,
        )
        .all(now, now) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapEscalation(r));
    });
  }

  private mapEscalation(r: Record<string, unknown>): EscalationRecord {
    return {
      id: String(r.id),
      kind: String(r.kind) as EscalationKind,
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      agentId: r.agent_id ? String(r.agent_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      riskTier: String(r.risk_tier) as RiskTier,
      title: String(r.title),
      summary: String(r.summary ?? ""),
      report: {
        evidence: JSON.parse(String(r.evidence_json || "[]")) as string[],
        options: JSON.parse(String(r.options_json || "[]")) as DecisionOption[],
        steelman: JSON.parse(String(r.steelman_json || "{}")) as Record<string, string>,
        assumptions: JSON.parse(String(r.assumptions_json || "[]")) as DecisionAssumption[],
        recommendation: r.recommendation_json
          ? (JSON.parse(String(r.recommendation_json)) as DecisionRecommendation)
          : null,
        secondOpinion: r.second_opinion_json
          ? (JSON.parse(String(r.second_opinion_json)) as DecisionSecondOpinion)
          : null,
      },
      state: String(r.state) as EscalationState,
      decision: r.decision ? String(r.decision) : null,
      decidedBy: r.decided_by ? String(r.decided_by) : null,
      channel: r.channel ? String(r.channel) : null,
      nonceHash: r.nonce_hash ? String(r.nonce_hash) : null,
      resumePolicy: String(r.resume_policy) as EscalationResumePolicy,
      recommendedOption: r.recommended_option
        ? String(r.recommended_option)
        : r.recommendation_json
          ? ((JSON.parse(String(r.recommendation_json)) as DecisionRecommendation).optionId ?? null)
          : null,
      options: (() => {
        const rawTyped = JSON.parse(String(r.typed_options_json || "[]")) as TypedEscalationOption[];
        if (rawTyped.length > 0) return rawTyped;
        const repOpts = JSON.parse(String(r.options_json || "[]")) as DecisionOption[];
        return repOpts.map((o) => ({ id: o.id, label: o.label, description: o.summary }));
      })(),
      snoozeUntil: r.snooze_until !== null && r.snooze_until !== undefined ? Number(r.snooze_until) : null,
      engagementId: r.engagement_id ? String(r.engagement_id) : null,
      customReply: r.custom_reply ? String(r.custom_reply) : null,
      createdAt: Number(r.created_at),
      expiresAt: r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null,
      decidedAt: r.decided_at !== null && r.decided_at !== undefined ? Number(r.decided_at) : null,
    };
  }

  public insertPermissionGrant(grant: PermissionGrantRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO permission_grants (id, project_id, mission_id, agent_id, perm_class_key, command_hash, scope, granted_by, escalation_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.id,
        grant.projectId ?? null,
        grant.missionId ?? null,
        grant.agentId ?? null,
        grant.permClassKey,
        grant.commandHash ?? null,
        grant.scope,
        grant.grantedBy ?? null,
        grant.escalationId ?? null,
        grant.expiresAt ?? null,
        grant.createdAt,
      );
  }

  public findActivePermissionGrant(params: {
    agentId?: string | null;
    missionId?: string | null;
    projectId?: string | null;
    permClassKey: string;
    commandHash?: string | null;
    now?: number;
  }): PermissionGrantRecord | null {
    const now = params.now ?? Date.now();
    const scopeClauses: string[] = [];
    const scopeParams: Array<string> = [];
    if (params.agentId) {
      scopeClauses.push("(scope IN ('once', 'session') AND agent_id = ?)");
      scopeParams.push(params.agentId);
    }
    if (params.missionId) {
      scopeClauses.push("(scope = 'mission' AND mission_id = ?)");
      scopeParams.push(params.missionId);
    }
    if (params.projectId) {
      scopeClauses.push("(scope = 'project' AND project_id = ?)");
      scopeParams.push(params.projectId);
    }
    if (scopeClauses.length === 0) return null;

    const hashSql = params.commandHash ? "(command_hash IS NULL OR command_hash = ?)" : "command_hash IS NULL";
    const hashParams = params.commandHash ? [params.commandHash] : [];

    const row = this.db
      .query(
        `SELECT * FROM permission_grants
         WHERE perm_class_key = ?
           AND (expires_at IS NULL OR expires_at > ?)
           AND (${scopeClauses.join(" OR ")})
           AND ${hashSql}
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(params.permClassKey, now, ...scopeParams, ...hashParams) as Record<string, unknown> | null;
    return row ? this.mapPermissionGrant(row) : null;
  }

  public revokeMissionPermissionGrants(missionId: string): number {
    this.assertWritable();
    const res = this.db.query("DELETE FROM permission_grants WHERE mission_id = ?").run(missionId);
    return res.changes;
  }

  private mapPermissionGrant(r: Record<string, unknown>): PermissionGrantRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      agentId: r.agent_id ? String(r.agent_id) : null,
      permClassKey: String(r.perm_class_key),
      commandHash: r.command_hash ? String(r.command_hash) : null,
      scope: String(r.scope) as PermissionGrantScope,
      grantedBy: r.granted_by ? String(r.granted_by) : null,
      escalationId: r.escalation_id ? String(r.escalation_id) : null,
      expiresAt: r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null,
      createdAt: Number(r.created_at),
    };
  }

  // --- Schema v6: Schedules & Schedule Runs ---

  public upsertSchedule(s: ScheduleRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO schedules (id, project_id, name, kind, cron_expr, run_at, timezone, misfire_policy, overlap_policy, max_catch_up_runs, status, crew_id, blueprint_id, prompt_template, budget_usd, next_run_at, last_run_at, last_run_status, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           cron_expr = excluded.cron_expr,
           run_at = excluded.run_at,
           timezone = excluded.timezone,
           misfire_policy = excluded.misfire_policy,
           overlap_policy = excluded.overlap_policy,
           max_catch_up_runs = excluded.max_catch_up_runs,
           status = excluded.status,
           crew_id = excluded.crew_id,
           blueprint_id = excluded.blueprint_id,
           prompt_template = excluded.prompt_template,
           budget_usd = excluded.budget_usd,
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_run_status = excluded.last_run_status,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        s.id,
        s.projectId,
        s.name,
        s.kind,
        s.cronExpr ?? null,
        s.runAt ?? null,
        s.timezone,
        s.misfirePolicy,
        s.overlapPolicy,
        s.maxCatchUpRuns,
        s.status,
        s.crewId ?? null,
        s.blueprintId ?? null,
        s.promptTemplate,
        s.budgetUsd ?? null,
        s.nextRunAt ?? null,
        s.lastRunAt ?? null,
        s.lastRunStatus ?? null,
        s.lastError ?? null,
        s.createdAt,
        s.updatedAt,
      );
  }

  public getSchedule(id: string): ScheduleRecord | null {
    const r = this.db.query("SELECT * FROM schedules WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapSchedule(r) : null;
  }

  public listSchedules(projectId?: string): ScheduleRecord[] {
    const rows = projectId
      ? (this.db
          .query("SELECT * FROM schedules WHERE project_id = ? ORDER BY updated_at DESC")
          .all(projectId) as Array<Record<string, unknown>>)
      : (this.db.query("SELECT * FROM schedules ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSchedule(r));
  }

  public deleteSchedule(id: string): boolean {
    this.assertWritable();
    const res = this.db.query("DELETE FROM schedules WHERE id = ?").run(id);
    return res.changes > 0;
  }

  public listDueSchedules(now = Date.now()): ScheduleRecord[] {
    const rows = this.db
      .query(
        "SELECT * FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSchedule(r));
  }

  public insertScheduleRunIfAbsent(run: ScheduleRunRecord): boolean {
    this.assertWritable();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO schedule_runs (id, schedule_id, project_id, mission_id, idempotency_key, scheduled_for, started_at, finished_at, status, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.scheduleId,
        run.projectId,
        run.missionId ?? null,
        run.idempotencyKey,
        run.scheduledFor,
        run.startedAt ?? null,
        run.finishedAt ?? null,
        run.status,
        run.error ?? null,
        run.createdAt,
      );
    return res.changes > 0;
  }

  public updateScheduleRunStatus(
    id: string,
    patch: {
      status: ScheduleRunStatus;
      missionId?: string | null;
      startedAt?: number | null;
      finishedAt?: number | null;
      error?: string | null;
    },
  ): void {
    this.assertWritable();
    this.db
      .query(
        `UPDATE schedule_runs
         SET status = ?,
             mission_id = CASE WHEN ? = 1 THEN ? ELSE mission_id END,
             started_at = CASE WHEN ? = 1 THEN ? ELSE started_at END,
             finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END,
             error = CASE WHEN ? = 1 THEN ? ELSE error END
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.missionId !== undefined ? 1 : 0,
        patch.missionId ?? null,
        patch.startedAt !== undefined ? 1 : 0,
        patch.startedAt ?? null,
        patch.finishedAt !== undefined ? 1 : 0,
        patch.finishedAt ?? null,
        patch.error !== undefined ? 1 : 0,
        patch.error ?? null,
        id,
      );
  }

  public listScheduleRuns(scheduleId: string, limit = 50): ScheduleRunRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .query("SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY scheduled_for DESC, created_at DESC LIMIT ?")
      .all(scheduleId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      scheduleId: String(r.schedule_id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      idempotencyKey: String(r.idempotency_key),
      scheduledFor: Number(r.scheduled_for),
      startedAt: r.started_at !== null && r.started_at !== undefined ? Number(r.started_at) : null,
      finishedAt: r.finished_at !== null && r.finished_at !== undefined ? Number(r.finished_at) : null,
      status: String(r.status) as ScheduleRunStatus,
      error: r.error ? String(r.error) : null,
      createdAt: Number(r.created_at),
    }));
  }

  private mapSchedule(r: Record<string, unknown>): ScheduleRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      name: String(r.name),
      kind: String(r.kind) as ScheduleKind,
      cronExpr: r.cron_expr ? String(r.cron_expr) : null,
      runAt: r.run_at !== null && r.run_at !== undefined ? Number(r.run_at) : null,
      timezone: String(r.timezone),
      misfirePolicy: String(r.misfire_policy) as ScheduleMisfirePolicy,
      overlapPolicy: String(r.overlap_policy) as ScheduleOverlapPolicy,
      maxCatchUpRuns: Number(r.max_catch_up_runs ?? 1),
      status: String(r.status) as ScheduleStatus,
      crewId: r.crew_id ? String(r.crew_id) : null,
      blueprintId: r.blueprint_id ? String(r.blueprint_id) : null,
      promptTemplate: String(r.prompt_template ?? ""),
      budgetUsd: r.budget_usd !== null && r.budget_usd !== undefined ? Number(r.budget_usd) : null,
      nextRunAt: r.next_run_at !== null && r.next_run_at !== undefined ? Number(r.next_run_at) : null,
      lastRunAt: r.last_run_at !== null && r.last_run_at !== undefined ? Number(r.last_run_at) : null,
      lastRunStatus: r.last_run_status ? (String(r.last_run_status) as ScheduleRunStatus) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Schema v6: Bot Profiles, Crews & Team Blueprints ---

  public upsertBotProfile(p: BotProfileRecord): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      this.db
        .query(
          `INSERT INTO bot_profiles (id, name, role, description, purpose, scope, default_provider, default_model, provider_instance_id, harness, autonomy_level, reasoning_effort, system_prompt_suffix, allowed_tools_json, disabled_skills_json, tasks_completed, evolution_count, seal_order, seal_svg_path, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             role = excluded.role,
             description = excluded.description,
             purpose = CASE WHEN ? = 1 THEN excluded.purpose ELSE bot_profiles.purpose END,
             scope = excluded.scope,
             default_provider = excluded.default_provider,
             default_model = excluded.default_model,
             provider_instance_id = CASE WHEN ? = 1 THEN excluded.provider_instance_id ELSE bot_profiles.provider_instance_id END,
             harness = CASE WHEN ? = 1 THEN excluded.harness ELSE bot_profiles.harness END,
             autonomy_level = excluded.autonomy_level,
             reasoning_effort = excluded.reasoning_effort,
             system_prompt_suffix = excluded.system_prompt_suffix,
             allowed_tools_json = excluded.allowed_tools_json,
             disabled_skills_json = CASE WHEN ? = 1 THEN excluded.disabled_skills_json ELSE bot_profiles.disabled_skills_json END,
             tasks_completed = CASE WHEN ? = 1 THEN excluded.tasks_completed ELSE bot_profiles.tasks_completed END,
             evolution_count = CASE WHEN ? = 1 THEN excluded.evolution_count ELSE bot_profiles.evolution_count END,
             seal_order = excluded.seal_order,
             seal_svg_path = excluded.seal_svg_path,
             updated_at = excluded.updated_at`,
        )
        .run(
          p.id,
          p.name,
          p.role,
          p.description,
          p.purpose ?? "",
          p.scope,
          p.defaultProvider ?? null,
          p.defaultModel ?? null,
          p.providerInstanceId ?? null,
          p.harness ?? null,
          p.autonomyLevel ?? null,
          p.reasoningEffort ?? null,
          p.systemPromptSuffix ?? null,
          JSON.stringify(p.allowedTools ?? []),
          JSON.stringify(p.disabledSkills ?? []),
          p.tasksCompleted ?? 0,
          p.evolutionCount ?? 0,
          p.sealOrder,
          p.sealSvgPath ?? null,
          p.createdAt,
          p.updatedAt,
          p.purpose !== undefined ? 1 : 0,
          p.providerInstanceId !== undefined ? 1 : 0,
          p.harness !== undefined ? 1 : 0,
          p.disabledSkills !== undefined ? 1 : 0,
          p.tasksCompleted !== undefined ? 1 : 0,
          p.evolutionCount !== undefined ? 1 : 0,
        );

      if (p.boundMcpServerIds !== undefined) {
        this.db.query("DELETE FROM bot_profile_mcp_servers WHERE profile_id = ?").run(p.id);
        const nowMcp = p.updatedAt || Date.now();
        const insertMcp = this.db.query(
          "INSERT OR IGNORE INTO bot_profile_mcp_servers (profile_id, server_id, created_at) VALUES (?, ?, ?)",
        );
        for (const serverId of new Set(p.boundMcpServerIds.map((s) => s.trim()).filter(Boolean))) {
          insertMcp.run(p.id, serverId, nowMcp);
        }
      }

      if (p.boundSkillIds !== undefined) {
        this.db.query("DELETE FROM bot_profile_skills WHERE profile_id = ?").run(p.id);
        const now = p.updatedAt || Date.now();
        const insertSkill = this.db.query(
          `INSERT INTO bot_profile_skills (profile_id, skill_id, priority, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(profile_id, skill_id) DO UPDATE SET priority = excluded.priority`,
        );
        const seen = new Set<string>();
        let priority = 0;
        for (const skillId of p.boundSkillIds) {
          const clean = skillId.trim();
          if (!clean || seen.has(clean)) continue;
          seen.add(clean);
          insertSkill.run(p.id, clean, priority++, now);
        }
      }
    });
  }

  public getBotProfile(id: string): BotProfileRecord | null {
    const r = this.db.query("SELECT * FROM bot_profiles WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return this.mapBotProfile(r, this.listProfileSkillIds(id), this.listProfileMcpServerIds(id));
  }

  public listBotProfiles(): BotProfileRecord[] {
    const rows = this.db.query("SELECT * FROM bot_profiles ORDER BY name ASC").all() as Array<
      Record<string, unknown>
    >;
    const skillRows = this.db
      .query("SELECT profile_id, skill_id FROM bot_profile_skills ORDER BY priority ASC, created_at ASC")
      .all() as Array<{ profile_id: string; skill_id: string }>;
    const skillsByProfile = new Map<string, string[]>();
    for (const sr of skillRows) {
      let arr = skillsByProfile.get(sr.profile_id);
      if (!arr) {
        arr = [];
        skillsByProfile.set(sr.profile_id, arr);
      }
      arr.push(String(sr.skill_id));
    }
    const mcpRows = this.db
      .query("SELECT profile_id, server_id FROM bot_profile_mcp_servers ORDER BY created_at ASC")
      .all() as Array<{ profile_id: string; server_id: string }>;
    const mcpByProfile = new Map<string, string[]>();
    for (const mr of mcpRows) {
      let arr = mcpByProfile.get(mr.profile_id);
      if (!arr) {
        arr = [];
        mcpByProfile.set(mr.profile_id, arr);
      }
      arr.push(String(mr.server_id));
    }
    return rows.map((r) =>
      this.mapBotProfile(r, skillsByProfile.get(String(r.id)) ?? [], mcpByProfile.get(String(r.id)) ?? []),
    );
  }

  public deleteBotProfile(id: string): boolean {
    this.assertWritable();
    const res = this.db.query("DELETE FROM bot_profiles WHERE id = ?").run(id);
    return res.changes > 0;
  }

  public bindSkillToProfile(profileId: string, skillId: string, priority = 0): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO bot_profile_skills (profile_id, skill_id, priority, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(profile_id, skill_id) DO UPDATE SET priority = excluded.priority`,
      )
      .run(profileId, skillId, priority, Date.now());
  }

  public unbindSkillFromProfile(profileId: string, skillId: string): boolean {
    this.assertWritable();
    const res = this.db
      .query("DELETE FROM bot_profile_skills WHERE profile_id = ? AND skill_id = ?")
      .run(profileId, skillId);
    return res.changes > 0;
  }

  public listProfileSkillIds(profileId: string): string[] {
    const rows = this.db
      .query("SELECT skill_id FROM bot_profile_skills WHERE profile_id = ? ORDER BY priority ASC, created_at ASC")
      .all(profileId) as Array<{ skill_id: string }>;
    return rows.map((r) => String(r.skill_id));
  }

  public listSkillIdsBoundToOtherProfiles(profileId: string): string[] {
    const rows = this.db
      .query("SELECT DISTINCT skill_id FROM bot_profile_skills WHERE profile_id != ?")
      .all(profileId) as Array<{ skill_id: string }>;
    return rows.map((r) => String(r.skill_id));
  }

  private mapBotProfile(
    r: Record<string, unknown>,
    boundSkillIds: string[],
    boundMcpServerIds: string[] = [],
  ): BotProfileRecord {
    const allowedTools = JSON.parse(String(r.allowed_tools_json || "[]")) as string[];
    const disabledSkills = JSON.parse(String(r.disabled_skills_json || "[]")) as string[];
    return {
      id: String(r.id),
      name: String(r.name),
      role: String(r.role),
      description: String(r.description ?? ""),
      purpose: String(r.purpose ?? ""),
      scope: String(r.scope) as AgentScope,
      defaultProvider: r.default_provider ? String(r.default_provider) : null,
      defaultModel: r.default_model ? String(r.default_model) : null,
      providerInstanceId: r.provider_instance_id ? String(r.provider_instance_id) : null,
      harness: r.harness ? (String(r.harness) as ProviderInstanceDriver) : null,
      ...(r.autonomy_level ? { autonomyLevel: String(r.autonomy_level) as AutonomyLevel } : {}),
      ...(r.reasoning_effort ? { reasoningEffort: String(r.reasoning_effort) as ReasoningEffort } : {}),
      systemPromptSuffix: r.system_prompt_suffix ? String(r.system_prompt_suffix) : null,
      ...(allowedTools.length > 0 ? { allowedTools } : {}),
      boundSkillIds,
      ...(disabledSkills.length > 0 ? { disabledSkills } : {}),
      ...(boundMcpServerIds.length > 0 ? { boundMcpServerIds } : {}),
      tasksCompleted: Number(r.tasks_completed ?? 0),
      evolutionCount: Number(r.evolution_count ?? 0),
      sealOrder: String(r.seal_order) as SealOrder,
      sealSvgPath: r.seal_svg_path ? String(r.seal_svg_path) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public upsertCrew(c: CrewRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO crews (id, project_id, name, description, lead_profile_id, members_json, default_failure_policy, default_budget_usd, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           name = excluded.name,
           description = excluded.description,
           lead_profile_id = excluded.lead_profile_id,
           members_json = excluded.members_json,
           default_failure_policy = excluded.default_failure_policy,
           default_budget_usd = excluded.default_budget_usd,
           updated_at = excluded.updated_at`,
      )
      .run(
        c.id,
        c.projectId ?? null,
        c.name,
        c.description,
        c.leadProfileId ?? null,
        JSON.stringify(c.members),
        c.defaultFailurePolicy,
        c.defaultBudgetUsd ?? null,
        c.createdAt,
        c.updatedAt,
      );
  }

  public getCrew(id: string): CrewRecord | null {
    const r = this.db.query("SELECT * FROM crews WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapCrew(r) : null;
  }

  public listCrews(projectId?: string | null): CrewRecord[] {
    const rows =
      projectId === undefined
        ? (this.db.query("SELECT * FROM crews ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>)
        : projectId === null
          ? (this.db.query("SELECT * FROM crews WHERE project_id IS NULL ORDER BY updated_at DESC").all() as Array<
              Record<string, unknown>
            >)
          : (this.db
              .query("SELECT * FROM crews WHERE project_id IS NULL OR project_id = ? ORDER BY updated_at DESC")
              .all(projectId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapCrew(r));
  }

  public deleteCrew(id: string): boolean {
    this.assertWritable();
    const res = this.db.query("DELETE FROM crews WHERE id = ?").run(id);
    return res.changes > 0;
  }

  private mapCrew(r: Record<string, unknown>): CrewRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      name: String(r.name),
      description: String(r.description ?? ""),
      leadProfileId: r.lead_profile_id ? String(r.lead_profile_id) : null,
      members: JSON.parse(String(r.members_json || "[]")) as CrewMemberSpec[],
      defaultFailurePolicy: String(r.default_failure_policy) as FailurePolicy,
      defaultBudgetUsd:
        r.default_budget_usd !== null && r.default_budget_usd !== undefined ? Number(r.default_budget_usd) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public upsertTeamBlueprint(b: TeamBlueprintRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO team_blueprints (id, project_id, name, description, crew_id, tasks_json, default_failure_policy, default_budget_usd, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           name = excluded.name,
           description = excluded.description,
           crew_id = excluded.crew_id,
           tasks_json = excluded.tasks_json,
           default_failure_policy = excluded.default_failure_policy,
           default_budget_usd = excluded.default_budget_usd,
           updated_at = excluded.updated_at`,
      )
      .run(
        b.id,
        b.projectId ?? null,
        b.name,
        b.description,
        b.crewId ?? null,
        JSON.stringify(b.tasks),
        b.defaultFailurePolicy,
        b.defaultBudgetUsd ?? null,
        b.createdAt,
        b.updatedAt,
      );
  }

  public getTeamBlueprint(id: string): TeamBlueprintRecord | null {
    const r = this.db.query("SELECT * FROM team_blueprints WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapTeamBlueprint(r) : null;
  }

  public listTeamBlueprints(projectId?: string | null): TeamBlueprintRecord[] {
    const rows =
      projectId === undefined
        ? (this.db.query("SELECT * FROM team_blueprints ORDER BY updated_at DESC").all() as Array<
            Record<string, unknown>
          >)
        : projectId === null
          ? (this.db
              .query("SELECT * FROM team_blueprints WHERE project_id IS NULL ORDER BY updated_at DESC")
              .all() as Array<Record<string, unknown>>)
          : (this.db
              .query("SELECT * FROM team_blueprints WHERE project_id IS NULL OR project_id = ? ORDER BY updated_at DESC")
              .all(projectId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapTeamBlueprint(r));
  }

  private mapTeamBlueprint(r: Record<string, unknown>): TeamBlueprintRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      name: String(r.name),
      description: String(r.description ?? ""),
      crewId: r.crew_id ? String(r.crew_id) : null,
      tasks: JSON.parse(String(r.tasks_json || "[]")) as TaskSpecNode[],
      defaultFailurePolicy: String(r.default_failure_policy) as FailurePolicy,
      defaultBudgetUsd:
        r.default_budget_usd !== null && r.default_budget_usd !== undefined ? Number(r.default_budget_usd) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Schema v6: Task & Artifact Leases ---

  public acquireTaskAndArtifactLeases(params: {
    taskId: string;
    projectId: string;
    agentId: string;
    leaseToken: string;
    resourceKeys?: string[];
    leaseDurationMs: number;
    now?: number;
  }):
    | { ok: true; task: TaskRecord; leases: ArtifactLeaseRecord[] }
    | { ok: false; reason: string; conflictKey?: string } {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const now = params.now ?? Date.now();
      const expiresAt = now + Math.max(1000, params.leaseDurationMs);
      const task = this.getTask(params.taskId);
      if (!task) {
        return { ok: false, reason: "task_not_found" };
      }

      const activeForeignLease =
        task.status === "claimed" &&
        Boolean(task.leaseOwnerAgentId) &&
        task.leaseOwnerAgentId !== params.agentId &&
        Boolean(task.leaseExpiresAt && task.leaseExpiresAt > now);
      const claimableStatus = task.status === "ready" || task.status === "claimed";
      if (!claimableStatus || activeForeignLease) {
        return { ok: false, reason: "task_not_claimable_or_lease_held" };
      }

      // Sweep expired artifact leases before checking conflicts
      this.db.query("DELETE FROM artifact_leases WHERE expires_at <= ?").run(now);

      const keys = [...new Set((params.resourceKeys ?? []).filter(Boolean))];
      for (const key of keys) {
        const existing = this.db
          .query("SELECT task_id, agent_id, expires_at FROM artifact_leases WHERE resource_key = ?")
          .get(key) as { task_id: string; agent_id: string; expires_at: number } | null;
        if (existing && existing.expires_at > now && existing.task_id !== params.taskId) {
          return { ok: false, reason: "artifact_lease_conflict", conflictKey: key };
        }
      }

      this.db
        .query(
          `UPDATE tasks
           SET status = 'claimed',
               assigned_agent_id = ?,
               lease_owner_agent_id = ?,
               lease_token = ?,
               lease_expires_at = ?,
               last_heartbeat_at = ?,
               claimed_at = CASE
                 WHEN status = 'claimed' AND claimed_at IS NOT NULL THEN claimed_at
                 ELSE ?
               END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(params.agentId, params.agentId, params.leaseToken, expiresAt, now, now, now, params.taskId);

      const upsertLease = this.db.query(
        `INSERT OR REPLACE INTO artifact_leases (resource_key, project_id, task_id, agent_id, lease_token, acquired_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const leases: ArtifactLeaseRecord[] = [];
      for (const key of keys) {
        upsertLease.run(key, params.projectId, params.taskId, params.agentId, params.leaseToken, now, now, expiresAt);
        leases.push({
          resourceKey: key,
          projectId: params.projectId,
          taskId: params.taskId,
          agentId: params.agentId,
          leaseToken: params.leaseToken,
          acquiredAt: now,
          heartbeatAt: now,
          expiresAt,
        });
      }

      return { ok: true, task: expectDefined(this.getTask(params.taskId), "leased_task"), leases };
    });
  }

  public renewTaskLeaseHeartbeat(params: {
    taskId: string;
    agentId: string;
    leaseToken: string;
    leaseDurationMs: number;
    checkpointSha?: string;
    now?: number;
  }): boolean {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const now = params.now ?? Date.now();
      const expiresAt = now + Math.max(1000, params.leaseDurationMs);
      const res = this.db
        .query(
          `UPDATE tasks
           SET lease_expires_at = ?,
               last_heartbeat_at = ?,
               checkpoint_sha = coalesce(?, checkpoint_sha),
               updated_at = ?
           WHERE id = ? AND lease_owner_agent_id = ? AND lease_token = ?`,
        )
        .run(expiresAt, now, params.checkpointSha ?? null, now, params.taskId, params.agentId, params.leaseToken);
      if (res.changes === 0) return false;
      this.db
        .query(
          `UPDATE artifact_leases
           SET heartbeat_at = ?, expires_at = ?
           WHERE task_id = ? AND agent_id = ? AND lease_token = ?`,
        )
        .run(now, expiresAt, params.taskId, params.agentId, params.leaseToken);
      return true;
    });
  }

  public releaseArtifactLeasesForTask(
    taskId: string,
    opts?: { leaseToken?: string; clearTaskLease?: boolean },
  ): number {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const res = opts?.leaseToken
        ? this.db
            .query("DELETE FROM artifact_leases WHERE task_id = ? AND lease_token = ?")
            .run(taskId, opts.leaseToken)
        : this.db.query("DELETE FROM artifact_leases WHERE task_id = ?").run(taskId);
      if (opts?.clearTaskLease) {
        this.db
          .query(
            `UPDATE tasks
             SET lease_owner_agent_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(Date.now(), taskId);
      }
      return res.changes;
    });
  }

  public listExpiredClaimedTasks(now = Date.now()): TaskRecord[] {
    const rows = this.db
      .query(
        "SELECT * FROM tasks WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ORDER BY lease_expires_at ASC",
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  // --- Wave 4: Native bf-skill Registry & Events ---

  public listSkills(opts?: { category?: string; enabledOnly?: boolean }): SkillRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.category?.trim()) {
      clauses.push("category = ?");
      params.push(opts.category.trim());
    }
    if (opts?.enabledOnly) {
      clauses.push("enabled = 1");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM skills ${where} ORDER BY slug ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSkill(r));
  }

  public getSkill(idOrSlug: string): SkillRecord | null {
    const key = idOrSlug.trim();
    if (!key) return null;
    const row = this.db
      .query("SELECT * FROM skills WHERE id = ? OR slug = ? LIMIT 1")
      .get(key, key) as Record<string, unknown> | null;
    return row ? this.mapSkill(row) : null;
  }

  public getSkillBySlug(slug: string): SkillRecord | null {
    const key = slug.trim();
    if (!key) return null;
    const row = this.db.query("SELECT * FROM skills WHERE slug = ? LIMIT 1").get(key) as Record<string, unknown> | null;
    return row ? this.mapSkill(row) : null;
  }

  public upsertSkill(skill: SkillRecord): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      const metadataJson = JSON.stringify(skill.metadata ?? {});
      const existingBySlug = this.getSkillBySlug(skill.slug);
      const effectiveId = existingBySlug && existingBySlug.id !== skill.id ? existingBySlug.id : skill.id;
      this.db
        .query(
          `INSERT INTO skills (id, slug, name, description, category, content_md, source, enabled, metadata_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             slug = excluded.slug,
             name = excluded.name,
             description = excluded.description,
             category = excluded.category,
             content_md = excluded.content_md,
             source = excluded.source,
             enabled = excluded.enabled,
             metadata_json = excluded.metadata_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          effectiveId,
          skill.slug,
          skill.name,
          skill.description,
          skill.category,
          skill.contentMd,
          skill.source,
          skill.enabled ? 1 : 0,
          metadataJson,
          skill.createdAt,
          skill.updatedAt,
        );
    });
  }

  public deleteSkill(id: string): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      const res = this.db.query("DELETE FROM skills WHERE id = ?").run(id);
      if (res.changes === 0) {
        this.db.query("DELETE FROM skills WHERE slug = ?").run(id);
      }
    });
  }

  public appendSkillEvent(ev: SkillEventRecord): void {
    this.assertWritable();
    this.runAtomicWrite(() => {
      this.db
        .query(
          `INSERT INTO skill_events (id, skill_id, event_type, project_id, agent_id, task_id, detail_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ev.id,
          ev.skillId,
          ev.eventType,
          ev.projectId ?? null,
          ev.agentId ?? null,
          ev.taskId ?? null,
          JSON.stringify(ev.detail ?? {}),
          ev.createdAt,
        );
    });
  }

  public listSkillEvents(skillId: string, limit = 50): SkillEventRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .query("SELECT * FROM skill_events WHERE skill_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(skillId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSkillEvent(r));
  }

  public searchSkillsFts(query: string, limit = 20): SkillRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const q = query.trim();
    if (!q) {
      return this.listSkills({ enabledOnly: true }).slice(0, safeLimit);
    }

    if (!this.ftsStale) {
      for (const ftsQuery of this.buildFtsMatchQueries(q)) {
        try {
          const rows = this.db
            .query(
              `SELECT s.* FROM skills_fts f
               JOIN skills s ON s.rowid = f.rowid
               WHERE skills_fts MATCH ?
               ORDER BY bm25(skills_fts), s.slug ASC LIMIT ?`,
            )
            .all(ftsQuery, safeLimit) as Array<Record<string, unknown>>;
          if (rows.length > 0) return rows.map((r) => this.mapSkill(r));
        } catch {
          // Safe fallback when FTS query contains syntax characters
        }
      }
    }

    const like = `%${q}%`;
    const rows = this.db
      .query(
        `SELECT * FROM skills
         WHERE slug LIKE ? OR name LIKE ? OR description LIKE ? OR category LIKE ? OR content_md LIKE ?
         ORDER BY slug ASC LIMIT ?`,
      )
      .all(like, like, like, like, like, safeLimit) as Array<Record<string, unknown>>;
    if (rows.length > 0) return rows.map((r) => this.mapSkill(r));

    const tokens = q
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];
    const all = this.listSkills();
    return all
      .filter((s) => {
        const hay = `${s.slug} ${s.name} ${s.description} ${s.category} ${s.contentMd}`.toLowerCase();
        return tokens.some((tok) => hay.includes(tok));
      })
      .slice(0, safeLimit);
  }

  private mapSkill(r: Record<string, unknown>): SkillRecord {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(String(r.metadata_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      metadata = {};
    }
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description ?? ""),
      category: String(r.category ?? "general"),
      contentMd: String(r.content_md ?? ""),
      source: String(r.source ?? "local") as SkillSource,
      enabled: Number(r.enabled) === 1,
      metadata,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapSkillEvent(r: Record<string, unknown>): SkillEventRecord {
    let detail: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(String(r.detail_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        detail = parsed as Record<string, unknown>;
      }
    } catch {
      detail = {};
    }
    return {
      id: String(r.id),
      skillId: String(r.skill_id),
      eventType: String(r.event_type),
      projectId: r.project_id ? String(r.project_id) : null,
      agentId: r.agent_id ? String(r.agent_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      detail,
      createdAt: Number(r.created_at),
    };
  }

  // --- Schema v7: Project Engagements, Bot Feedback & Evolution, Cross-Team Audits, HTIR Traces ---

  public upsertProjectEngagement(e: ProjectEngagementRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO project_engagements (id, project_id, crew_id, name, role, lead_agent_id, status, worktree_prefix, allow_peer_direct_complete, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           crew_id = excluded.crew_id,
           name = excluded.name,
           role = excluded.role,
           lead_agent_id = excluded.lead_agent_id,
           status = excluded.status,
           worktree_prefix = excluded.worktree_prefix,
           allow_peer_direct_complete = excluded.allow_peer_direct_complete,
           updated_at = excluded.updated_at`,
      )
      .run(
        e.id,
        e.projectId,
        e.crewId ?? null,
        e.name,
        e.role,
        e.leadAgentId ?? null,
        e.status,
        e.worktreePrefix ?? null,
        e.allowPeerDirectComplete ? 1 : 0,
        e.createdAt,
        e.updatedAt,
      );
  }

  public getProjectEngagement(id: string): ProjectEngagementRecord | null {
    const r = this.db.query("SELECT * FROM project_engagements WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? this.mapProjectEngagement(r) : null;
  }

  public listProjectEngagements(projectId?: string): ProjectEngagementRecord[] {
    const rows = projectId
      ? (this.db
          .query("SELECT * FROM project_engagements WHERE project_id = ? ORDER BY created_at ASC")
          .all(projectId) as Array<Record<string, unknown>>)
      : (this.db.query("SELECT * FROM project_engagements ORDER BY created_at ASC").all() as Array<
          Record<string, unknown>
        >);
    return rows.map((r) => this.mapProjectEngagement(r));
  }

  private mapProjectEngagement(r: Record<string, unknown>): ProjectEngagementRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      crewId: r.crew_id ? String(r.crew_id) : null,
      name: String(r.name),
      role: String(r.role) as EngagementRole,
      leadAgentId: r.lead_agent_id ? String(r.lead_agent_id) : null,
      status: String(r.status) as ProjectEngagementStatus,
      worktreePrefix: r.worktree_prefix ? String(r.worktree_prefix) : null,
      allowPeerDirectComplete: Number(r.allow_peer_direct_complete ?? 0) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public insertBotFeedback(f: BotFeedbackRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO bot_feedback (id, profile_id, agent_id, project_id, engagement_id, task_id, source_role, source_agent_id, rating, feedback_md, applied_evolution_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        f.id,
        f.profileId,
        f.agentId ?? null,
        f.projectId ?? null,
        f.engagementId ?? null,
        f.taskId ?? null,
        f.sourceRole,
        f.sourceAgentId ?? null,
        f.rating,
        f.feedbackMd,
        f.appliedEvolutionId ?? null,
        f.createdAt,
      );
  }

  public listBotFeedback(profileId: string, limit = 50): BotFeedbackRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .query("SELECT * FROM bot_feedback WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(profileId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      profileId: String(r.profile_id),
      agentId: r.agent_id ? String(r.agent_id) : null,
      projectId: r.project_id ? String(r.project_id) : null,
      engagementId: r.engagement_id ? String(r.engagement_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      sourceRole: String(r.source_role) as BotFeedbackSourceRole,
      sourceAgentId: r.source_agent_id ? String(r.source_agent_id) : null,
      rating: String(r.rating) as BotFeedbackRating,
      feedbackMd: String(r.feedback_md ?? ""),
      appliedEvolutionId: r.applied_evolution_id ? String(r.applied_evolution_id) : null,
      createdAt: Number(r.created_at),
    }));
  }

  public markFeedbackApplied(feedbackId: string, evolutionId: string): boolean {
    this.assertWritable();
    const res = this.db
      .query("UPDATE bot_feedback SET applied_evolution_id = ? WHERE id = ?")
      .run(evolutionId, feedbackId);
    return res.changes > 0;
  }

  public insertBotEvolution(e: BotEvolutionRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO bot_evolution_history (id, profile_id, trigger_kind, trigger_ref_id, summary, prev_snapshot_json, next_snapshot_json, scanner_safe, regression_flagged, rolled_back_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.id,
        e.profileId,
        e.triggerKind,
        e.triggerRefId ?? null,
        e.summary,
        JSON.stringify(e.prevSnapshot),
        JSON.stringify(e.nextSnapshot),
        e.scannerSafe ? 1 : 0,
        e.regressionFlagged ? 1 : 0,
        e.rolledBackAt ?? null,
        e.createdAt,
      );
  }

  public getBotEvolution(id: string): BotEvolutionRecord | null {
    const r = this.db.query("SELECT * FROM bot_evolution_history WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? this.mapBotEvolution(r) : null;
  }

  public listBotEvolutions(profileId: string, limit = 50): BotEvolutionRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .query("SELECT * FROM bot_evolution_history WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(profileId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBotEvolution(r));
  }

  public markEvolutionRolledBack(evolutionId: string, ts = Date.now()): boolean {
    this.assertWritable();
    const res = this.db
      .query("UPDATE bot_evolution_history SET rolled_back_at = ? WHERE id = ?")
      .run(ts, evolutionId);
    return res.changes > 0;
  }

  public flagEvolutionRegression(evolutionId: string): boolean {
    this.assertWritable();
    const res = this.db
      .query("UPDATE bot_evolution_history SET regression_flagged = 1 WHERE id = ?")
      .run(evolutionId);
    return res.changes > 0;
  }

  private mapBotEvolution(r: Record<string, unknown>): BotEvolutionRecord {
    const parseSnap = (raw: unknown): BotEvolutionSnapshot => {
      try {
        const obj = JSON.parse(String(raw ?? "{}")) as Partial<BotEvolutionSnapshot>;
        return {
          botMemoryMd: typeof obj.botMemoryMd === "string" ? obj.botMemoryMd : "",
          systemPromptSuffix: typeof obj.systemPromptSuffix === "string" ? obj.systemPromptSuffix : null,
          boundSkillIds: Array.isArray(obj.boundSkillIds) ? obj.boundSkillIds.map(String) : [],
        };
      } catch {
        return { botMemoryMd: "", systemPromptSuffix: null, boundSkillIds: [] };
      }
    };
    return {
      id: String(r.id),
      profileId: String(r.profile_id),
      triggerKind: String(r.trigger_kind) as BotEvolutionTriggerKind,
      triggerRefId: r.trigger_ref_id ? String(r.trigger_ref_id) : null,
      summary: String(r.summary ?? ""),
      prevSnapshot: parseSnap(r.prev_snapshot_json),
      nextSnapshot: parseSnap(r.next_snapshot_json),
      scannerSafe: Number(r.scanner_safe ?? 1) === 1,
      regressionFlagged: Number(r.regression_flagged ?? 0) === 1,
      rolledBackAt: r.rolled_back_at !== null && r.rolled_back_at !== undefined ? Number(r.rolled_back_at) : null,
      createdAt: Number(r.created_at),
    };
  }

  public upsertCrossTeamAudit(a: CrossTeamAuditRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO cross_team_audits (id, project_id, builder_engagement_id, reviewer_engagement_id, scope_summary, status, verdict, findings_md, feedback_dispatched, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope_summary = excluded.scope_summary,
           status = excluded.status,
           verdict = excluded.verdict,
           findings_md = excluded.findings_md,
           feedback_dispatched = excluded.feedback_dispatched,
           updated_at = excluded.updated_at`,
      )
      .run(
        a.id,
        a.projectId,
        a.builderEngagementId,
        a.reviewerEngagementId,
        a.scopeSummary,
        a.status,
        a.verdict ?? null,
        a.findingsMd,
        a.feedbackDispatched ? 1 : 0,
        a.createdAt,
        a.updatedAt,
      );
  }

  public getCrossTeamAudit(id: string): CrossTeamAuditRecord | null {
    const r = this.db.query("SELECT * FROM cross_team_audits WHERE id = ?").get(id) as Record<
      string,
      unknown
    > | null;
    return r ? this.mapCrossTeamAudit(r) : null;
  }

  public listCrossTeamAudits(projectId: string): CrossTeamAuditRecord[] {
    const rows = this.db
      .query("SELECT * FROM cross_team_audits WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCrossTeamAudit(r));
  }

  private mapCrossTeamAudit(r: Record<string, unknown>): CrossTeamAuditRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      builderEngagementId: String(r.builder_engagement_id),
      reviewerEngagementId: String(r.reviewer_engagement_id),
      scopeSummary: String(r.scope_summary ?? ""),
      status: String(r.status) as CrossTeamAuditStatus,
      verdict: r.verdict ? String(r.verdict) : null,
      findingsMd: String(r.findings_md ?? ""),
      feedbackDispatched: Number(r.feedback_dispatched ?? 0) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public insertHtirSpan(span: HtirSpanRecord): void {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO htir_spans (id, trace_id, parent_span_id, project_id, mission_id, task_id, agent_id, session_id, profile_id, engagement_id, evolution_id, name, kind, status, start_ts, end_ts, attributes_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        span.id,
        span.traceId,
        span.parentSpanId ?? null,
        span.projectId ?? null,
        span.missionId ?? null,
        span.taskId ?? null,
        span.agentId ?? null,
        span.sessionId ?? null,
        span.profileId ?? null,
        span.engagementId ?? null,
        span.evolutionId ?? null,
        span.name,
        span.kind,
        span.status,
        span.startTs,
        span.endTs ?? null,
        JSON.stringify(span.attributes ?? {}),
      );
  }

  public finishHtirSpan(
    spanId: string,
    params: { status?: string; endTs?: number; attributesPatch?: Record<string, unknown> },
  ): HtirSpanRecord | null {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      const existing = this.db.query("SELECT * FROM htir_spans WHERE id = ?").get(spanId) as Record<
        string,
        unknown
      > | null;
      if (!existing) return null;
      const mapped = this.mapHtirSpan(existing);
      const mergedAttrs = params.attributesPatch
        ? { ...mapped.attributes, ...params.attributesPatch }
        : mapped.attributes;
      const nextStatus = params.status ?? mapped.status;
      const nextEndTs = params.endTs ?? Date.now();
      const updated = this.db
        .query(
          `UPDATE htir_spans
           SET status = ?, end_ts = ?, attributes_json = ?
           WHERE id = ?
           RETURNING *`,
        )
        .get(nextStatus, nextEndTs, JSON.stringify(mergedAttrs), spanId) as Record<string, unknown> | null;
      return updated ? this.mapHtirSpan(updated) : null;
    });
  }

  public getHtirTraceSpans(traceId: string): HtirSpanRecord[] {
    const rows = this.db
      .query("SELECT * FROM htir_spans WHERE trace_id = ? ORDER BY start_ts ASC, rowid ASC")
      .all(traceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHtirSpan(r));
  }

  public listHtirTraces(opts?: {
    projectId?: string;
    profileId?: string;
    limit?: number;
  }): Array<{
    traceId: string;
    rootSpan: HtirSpanRecord;
    spanCount: number;
    startTs: number;
    endTs: number | null;
    status: string;
  }> {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(opts?.limit ?? 50)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.projectId) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts?.profileId) {
      clauses.push("profile_id = ?");
      params.push(opts.profileId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const summaryRows = this.db
      .query(
        `SELECT trace_id,
                COUNT(*) AS span_count,
                MIN(start_ts) AS min_start_ts,
                CASE WHEN SUM(CASE WHEN end_ts IS NULL THEN 1 ELSE 0 END) > 0 THEN NULL ELSE MAX(end_ts) END AS max_end_ts,
                CASE WHEN SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) > 0 THEN 'error' ELSE 'ok' END AS agg_status
         FROM htir_spans
         ${whereSql}
         GROUP BY trace_id
         ORDER BY min_start_ts DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit) as Array<{
      trace_id: string;
      span_count: number;
      min_start_ts: number;
      max_end_ts: number | null;
      agg_status: string;
    }>;

    const results: Array<{
      traceId: string;
      rootSpan: HtirSpanRecord;
      spanCount: number;
      startTs: number;
      endTs: number | null;
      status: string;
    }> = [];
    for (const s of summaryRows) {
      const spans = this.getHtirTraceSpans(String(s.trace_id));
      const rootSpan = spans.find((sp) => sp.parentSpanId === null) ?? spans[0];
      if (!rootSpan) continue;
      results.push({
        traceId: String(s.trace_id),
        rootSpan,
        spanCount: Number(s.span_count),
        startTs: Number(s.min_start_ts),
        endTs: s.max_end_ts !== null && s.max_end_ts !== undefined ? Number(s.max_end_ts) : null,
        status: String(s.agg_status),
      });
    }
    return results;
  }

  public getBotPerformanceMetrics(profileId: string, sinceTs?: number): BotPerformanceMetrics {
    const taskSinceClause = sinceTs !== undefined ? "AND t.created_at >= ?" : "";
    const taskParams: Array<string | number> = sinceTs !== undefined ? [profileId, sinceTs] : [profileId];
    const taskRow = this.db
      .query(
        `SELECT COUNT(*) AS total_tasks,
                COALESCE(SUM(CASE WHEN t.status IN ('completed', 'verified', 'merged') THEN 1 ELSE 0 END), 0) AS completed_tasks,
                COALESCE(AVG(t.retry_count + t.auto_retry_count), 0) AS avg_retries
         FROM tasks t
         JOIN agents a ON a.id = t.assigned_agent_id
         WHERE a.profile_id = ? ${taskSinceClause}`,
      )
      .get(...taskParams) as Record<string, unknown> | null;

    const verifSinceClause = sinceTs !== undefined ? "AND v.created_at >= ?" : "";
    const verifParams: Array<string | number> = sinceTs !== undefined ? [profileId, sinceTs] : [profileId];
    const verifRow = this.db
      .query(
        `SELECT COALESCE(SUM(CASE WHEN v.verdict = 'pass' THEN 1 ELSE 0 END), 0) AS pass_cnt,
                COALESCE(SUM(CASE WHEN v.verdict = 'fail' THEN 1 ELSE 0 END), 0) AS fail_cnt
         FROM verifications v
         JOIN agents a ON a.id = v.author_agent_id
         WHERE a.profile_id = ? ${verifSinceClause}`,
      )
      .get(...verifParams) as Record<string, unknown> | null;

    const spanSinceClause = sinceTs !== undefined ? "AND s.start_ts >= ?" : "";
    const spanParams: Array<string | number> =
      sinceTs !== undefined ? [profileId, profileId, sinceTs] : [profileId, profileId];
    const toolRow = this.db
      .query(
        `SELECT COUNT(*) AS total_tools,
                COALESCE(SUM(CASE WHEN s.status = 'error' THEN 1 ELSE 0 END), 0) AS failed_tools
         FROM htir_spans s
         WHERE (s.profile_id = ? OR s.agent_id IN (SELECT id FROM agents WHERE profile_id = ?))
           AND (s.kind = 'tool' OR s.name LIKE 'tool.%')
           ${spanSinceClause}`,
      )
      .get(...spanParams) as Record<string, unknown> | null;

    const turnRow = this.db
      .query(
        `SELECT COALESCE(AVG(s.end_ts - s.start_ts), 0) AS avg_latency_ms
         FROM htir_spans s
         WHERE (s.profile_id = ? OR s.agent_id IN (SELECT id FROM agents WHERE profile_id = ?))
           AND s.end_ts IS NOT NULL
           AND s.end_ts >= s.start_ts
           AND (s.kind IN ('turn', 'agent') OR s.name LIKE '%turn%')
           ${spanSinceClause}`,
      )
      .get(...spanParams) as Record<string, unknown> | null;

    const usageSinceClause = sinceTs !== undefined ? "AND u.ts >= ?" : "";
    const usageParams: Array<string | number> = sinceTs !== undefined ? [profileId, sinceTs] : [profileId];
    const costRow = this.db
      .query(
        `SELECT COALESCE(SUM(u.cost_usd), 0) AS total_cost_usd
         FROM usage_ledger u
         JOIN agents a ON a.id = u.agent_id
         WHERE a.profile_id = ? ${usageSinceClause}`,
      )
      .get(...usageParams) as Record<string, unknown> | null;

    const failedVerifs = this.db
      .query(
        `SELECT v.summary
         FROM verifications v
         JOIN agents a ON a.id = v.author_agent_id
         WHERE a.profile_id = ? AND v.verdict = 'fail' ${verifSinceClause}
         ORDER BY v.created_at DESC LIMIT 8`,
      )
      .all(...verifParams) as Array<{ summary: string }>;

    const errorSpans = this.db
      .query(
        `SELECT s.name, s.attributes_json
         FROM htir_spans s
         WHERE (s.profile_id = ? OR s.agent_id IN (SELECT id FROM agents WHERE profile_id = ?))
           AND s.status = 'error' ${spanSinceClause}
         ORDER BY s.start_ts DESC LIMIT 8`,
      )
      .all(...spanParams) as Array<{ name: string; attributes_json: string }>;

    const patterns = new Set<string>();
    for (const fv of failedVerifs) {
      const s = String(fv.summary ?? "").trim();
      if (s) patterns.add(s);
    }
    for (const es of errorSpans) {
      try {
        const attrs = JSON.parse(String(es.attributes_json ?? "{}")) as Record<string, unknown>;
        const msg = typeof attrs.errorMessage === "string" ? attrs.errorMessage.trim() : "";
        patterns.add(msg ? `${es.name}: ${msg}` : String(es.name));
      } catch {
        patterns.add(String(es.name));
      }
      if (patterns.size >= 10) break;
    }

    const totalTasks = Number(taskRow?.total_tasks ?? 0);
    const completedTasks = Number(taskRow?.completed_tasks ?? 0);
    const verifiedPassCount = Number(verifRow?.pass_cnt ?? 0);
    const verifiedFailCount = Number(verifRow?.fail_cnt ?? 0);
    const totalVerifs = verifiedPassCount + verifiedFailCount;
    const totalToolCalls = Number(toolRow?.total_tools ?? 0);
    const failedToolCalls = Number(toolRow?.failed_tools ?? 0);

    return {
      profileId,
      totalTasks,
      completedTasks,
      verifiedPassCount,
      verifiedFailCount,
      verifiedPassRate: totalVerifs > 0 ? verifiedPassCount / totalVerifs : 0,
      avgRetries: totalTasks > 0 ? Number(taskRow?.avg_retries ?? 0) : 0,
      totalToolCalls,
      failedToolCalls,
      toolErrorRate: totalToolCalls > 0 ? failedToolCalls / totalToolCalls : 0,
      avgTurnLatencyMs: Number(turnRow?.avg_latency_ms ?? 0),
      totalCostUsd: Number(costRow?.total_cost_usd ?? 0),
      recentFailurePatterns: [...patterns].slice(0, 10),
    };
  }

  public pruneOldHtirSpans(maxRows = 50_000): number {
    this.assertWritable();
    const safeMax = Math.max(0, Math.floor(maxRows));
    return this.runAtomicWrite(() => {
      const res = this.db
        .query(
          "DELETE FROM htir_spans WHERE rowid NOT IN (SELECT rowid FROM htir_spans ORDER BY start_ts DESC, rowid DESC LIMIT ?)",
        )
        .run(safeMax);
      return res.changes;
    });
  }

  private mapHtirSpan(r: Record<string, unknown>): HtirSpanRecord {
    let attributes: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(String(r.attributes_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        attributes = parsed as Record<string, unknown>;
      }
    } catch {
      attributes = {};
    }
    return {
      id: String(r.id),
      traceId: String(r.trace_id),
      parentSpanId: r.parent_span_id ? String(r.parent_span_id) : null,
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      agentId: r.agent_id ? String(r.agent_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      profileId: r.profile_id ? String(r.profile_id) : null,
      engagementId: r.engagement_id ? String(r.engagement_id) : null,
      evolutionId: r.evolution_id ? String(r.evolution_id) : null,
      name: String(r.name),
      kind: String(r.kind ?? "internal"),
      status: String(r.status ?? "ok"),
      startTs: Number(r.start_ts),
      endTs: r.end_ts !== null && r.end_ts !== undefined ? Number(r.end_ts) : null,
      attributes,
    };
  }

  public appendTeamChatMessage(msg: TeamChatMessageRecord): TeamChatMessageRecord {
    this.db
      .query(
        `INSERT INTO team_chat_messages (id, project_id, engagement_id, sender_type, sender_agent_id, sender_name, content, mentioned_agent_ids_json, routed_agent_ids_json, pm_agent_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.projectId,
        msg.engagementId,
        msg.senderType,
        msg.senderAgentId ?? null,
        msg.senderName,
        msg.content,
        JSON.stringify(msg.mentionedAgentIds ?? []),
        JSON.stringify(msg.routedAgentIds ?? []),
        msg.pmAgentId ?? null,
        msg.createdAt,
      );
    return msg;
  }

  public listTeamChatMessages(projectId: string, engagementId: string, limit = 100): TeamChatMessageRecord[] {
    const capped = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT *, rowid AS _rid FROM team_chat_messages
           WHERE project_id = ? AND engagement_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         ) ORDER BY created_at ASC, _rid ASC`,
      )
      .all(projectId, engagementId, capped) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      engagementId: String(r.engagement_id),
      senderType: String(r.sender_type) as TeamChatMessageRecord["senderType"],
      senderAgentId: r.sender_agent_id ? String(r.sender_agent_id) : null,
      senderName: String(r.sender_name),
      content: String(r.content),
      mentionedAgentIds: JSON.parse(String(r.mentioned_agent_ids_json || "[]")) as string[],
      routedAgentIds: JSON.parse(String(r.routed_agent_ids_json || "[]")) as string[],
      pmAgentId: r.pm_agent_id ? String(r.pm_agent_id) : null,
      createdAt: Number(r.created_at),
    }));
  }

  // --- Schema v8: Provider Instances ---

  public upsertProviderInstance(inst: ProviderInstanceConfig): ProviderInstanceConfig {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO provider_instances (id, label, driver, command, args_json, config_dir, default_model, provider_key, auth_mode, auth_status, env_overrides_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           driver = excluded.driver,
           command = excluded.command,
           args_json = excluded.args_json,
           config_dir = excluded.config_dir,
           default_model = excluded.default_model,
           provider_key = excluded.provider_key,
           auth_mode = excluded.auth_mode,
           auth_status = excluded.auth_status,
           env_overrides_json = excluded.env_overrides_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        inst.id,
        inst.label,
        inst.driver,
        inst.command ?? null,
        JSON.stringify(inst.args ?? []),
        inst.configDir ?? null,
        inst.defaultModel ?? null,
        inst.providerKey ?? null,
        inst.authMode,
        inst.authStatus,
        JSON.stringify(inst.envOverrides ?? {}),
        inst.createdAt,
        inst.updatedAt,
      );
    return inst;
  }

  public getProviderInstance(id: string): ProviderInstanceConfig | null {
    const r = this.db.query("SELECT * FROM provider_instances WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapProviderInstance(r) : null;
  }

  public listProviderInstances(): ProviderInstanceConfig[] {
    const rows = this.db
      .query("SELECT * FROM provider_instances ORDER BY label ASC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProviderInstance(r));
  }

  public deleteProviderInstance(id: string): boolean {
    this.assertWritable();
    const res = this.db.query("DELETE FROM provider_instances WHERE id = ?").run(id);
    return res.changes > 0;
  }

  public updateProviderInstanceStatus(id: string, authStatus: ProviderInstanceAuthStatus): ProviderInstanceConfig | null {
    this.assertWritable();
    const row = this.db
      .query("UPDATE provider_instances SET auth_status = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(authStatus, Date.now(), id) as Record<string, unknown> | null;
    return row ? this.mapProviderInstance(row) : null;
  }

  private mapProviderInstance(r: Record<string, unknown>): ProviderInstanceConfig {
    return {
      id: String(r.id),
      label: String(r.label),
      driver: String(r.driver) as ProviderInstanceDriver,
      command: r.command ? String(r.command) : null,
      args: JSON.parse(String(r.args_json || "[]")) as string[],
      configDir: r.config_dir ? String(r.config_dir) : null,
      defaultModel: r.default_model ? String(r.default_model) : null,
      providerKey: r.provider_key ? String(r.provider_key) : null,
      authMode: String(r.auth_mode || "cli_login") as ProviderInstanceAuthMode,
      authStatus: String(r.auth_status || "unknown") as ProviderInstanceAuthStatus,
      envOverrides: JSON.parse(String(r.env_overrides_json || "{}")) as Record<string, string>,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Schema v8: External MCP Servers & Per-Bot Bindings ---

  public upsertMcpServer(srv: McpServerConfigRecord): McpServerConfigRecord {
    this.assertWritable();
    this.db
      .query(
        `INSERT INTO mcp_servers (id, name, transport, command, args_json, url, env_json, headers_json, secret_refs_json, enabled, cached_tools_json, last_tested_at, last_status, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           transport = excluded.transport,
           command = excluded.command,
           args_json = excluded.args_json,
           url = excluded.url,
           env_json = excluded.env_json,
           headers_json = excluded.headers_json,
           secret_refs_json = excluded.secret_refs_json,
           enabled = excluded.enabled,
           cached_tools_json = excluded.cached_tools_json,
           last_tested_at = excluded.last_tested_at,
           last_status = excluded.last_status,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        srv.id,
        srv.name,
        srv.transport,
        srv.command ?? null,
        JSON.stringify(srv.args ?? []),
        srv.url ?? null,
        JSON.stringify(srv.env ?? {}),
        JSON.stringify(srv.headers ?? {}),
        JSON.stringify(srv.secretRefs ?? {}),
        srv.enabled ? 1 : 0,
        JSON.stringify(srv.cachedTools ?? []),
        srv.lastTestedAt ?? null,
        srv.lastStatus ?? "unknown",
        srv.lastError ?? null,
        srv.createdAt,
        srv.updatedAt,
      );
    return srv;
  }

  public getMcpServer(id: string): McpServerConfigRecord | null {
    const r = this.db.query("SELECT * FROM mcp_servers WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.mapMcpServer(r) : null;
  }

  public getMcpServerByName(name: string): McpServerConfigRecord | null {
    const r = this.db.query("SELECT * FROM mcp_servers WHERE name = ?").get(name) as Record<string, unknown> | null;
    return r ? this.mapMcpServer(r) : null;
  }

  public listMcpServers(): McpServerConfigRecord[] {
    const rows = this.db
      .query("SELECT * FROM mcp_servers ORDER BY name ASC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMcpServer(r));
  }

  public deleteMcpServer(id: string): boolean {
    this.assertWritable();
    return this.runAtomicWrite(() => {
      this.db.query("DELETE FROM bot_profile_mcp_servers WHERE server_id = ?").run(id);
      const res = this.db.query("DELETE FROM mcp_servers WHERE id = ?").run(id);
      return res.changes > 0;
    });
  }

  public updateMcpServerDiscovery(params: {
    id: string;
    cachedTools: McpToolSchemaEntry[];
    lastStatus: "ok" | "error" | "unknown";
    lastError?: string | null;
    lastTestedAt?: number;
  }): McpServerConfigRecord | null {
    this.assertWritable();
    const now = params.lastTestedAt ?? Date.now();
    const row = this.db
      .query(
        `UPDATE mcp_servers
         SET cached_tools_json = ?, last_status = ?, last_error = ?, last_tested_at = ?, updated_at = ?
         WHERE id = ?
         RETURNING *`,
      )
      .get(
        JSON.stringify(params.cachedTools ?? []),
        params.lastStatus,
        params.lastError ?? null,
        now,
        now,
        params.id,
      ) as Record<string, unknown> | null;
    return row ? this.mapMcpServer(row) : null;
  }

  public bindMcpServerToProfile(profileId: string, serverId: string): void {
    this.assertWritable();
    this.db
      .query("INSERT OR IGNORE INTO bot_profile_mcp_servers (profile_id, server_id, created_at) VALUES (?, ?, ?)")
      .run(profileId, serverId, Date.now());
  }

  public unbindMcpServerFromProfile(profileId: string, serverId: string): boolean {
    this.assertWritable();
    const res = this.db
      .query("DELETE FROM bot_profile_mcp_servers WHERE profile_id = ? AND server_id = ?")
      .run(profileId, serverId);
    return res.changes > 0;
  }

  public listProfileMcpServerIds(profileId: string): string[] {
    const rows = this.db
      .query("SELECT server_id FROM bot_profile_mcp_servers WHERE profile_id = ? ORDER BY created_at ASC")
      .all(profileId) as Array<{ server_id: string }>;
    return rows.map((r) => String(r.server_id));
  }

  public listProfileMcpServers(profileId: string): McpServerConfigRecord[] {
    const rows = this.db
      .query(
        `SELECT m.* FROM mcp_servers m
         JOIN bot_profile_mcp_servers b ON b.server_id = m.id
         WHERE b.profile_id = ? AND m.enabled = 1
         ORDER BY m.name ASC`,
      )
      .all(profileId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMcpServer(r));
  }

  private mapMcpServer(r: Record<string, unknown>): McpServerConfigRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      transport: String(r.transport) as McpServerTransport,
      command: r.command ? String(r.command) : null,
      args: JSON.parse(String(r.args_json || "[]")) as string[],
      url: r.url ? String(r.url) : null,
      env: JSON.parse(String(r.env_json || "{}")) as Record<string, string>,
      headers: JSON.parse(String(r.headers_json || "{}")) as Record<string, string>,
      secretRefs: JSON.parse(String(r.secret_refs_json || "{}")) as Record<string, string>,
      enabled: Number(r.enabled) !== 0,
      cachedTools: JSON.parse(String(r.cached_tools_json || "[]")) as McpToolSchemaEntry[],
      lastTestedAt: r.last_tested_at !== null && r.last_tested_at !== undefined ? Number(r.last_tested_at) : null,
      lastStatus: String(r.last_status || "unknown") as "ok" | "error" | "unknown",
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.quarantined) {
        this.db.close(false);
      }
    } finally {
      this.releaseWriterLock();
    }
  }
}
