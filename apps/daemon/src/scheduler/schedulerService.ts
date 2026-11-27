import {
  newId,
  type RpcCommand,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type SubscriptionTopic,
} from "@bot-factory/shared";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import type { Context } from "../kernel/context";
import { Service } from "../kernel/service";

const SCHEDULER_TICK_MS = 5_000;
const MISFIRE_GRACE_MS = 60_000;
const DEFAULT_MAX_CATCHUP_MS = 24 * 60 * 60_000;
const MAX_CRON_SEARCH_STEPS = 450_000;

const CRON_ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

interface ParsedField {
  wildcard: boolean;
  values: Set<number>;
}

interface ParsedCron {
  minute: ParsedField;
  hour: ParsedField;
  dom: ParsedField;
  month: ParsedField;
  dow: ParsedField;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(tz: string): Intl.DateTimeFormat {
  const existing = tzFormatterCache.get(tz);
  if (existing) return existing;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  tzFormatterCache.set(tz, fmt);
  return fmt;
}

function getZonedParts(ms: number, tz: string): ZonedParts {
  if (tz === "UTC" || tz === "Etc/UTC") {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      dow: d.getUTCDay(),
    };
  }
  const parts = getTzFormatter(tz).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") {
      dow = DOW_NAMES[part.value.toLowerCase().slice(0, 3)] ?? 0;
    }
  }
  return { year, month, day, hour, minute, dow };
}

function parseAtom(raw: string, min: number, max: number, aliases?: Record<string, number>): number {
  const lower = raw.trim().toLowerCase();
  if (aliases && lower in aliases) {
    return aliases[lower] as number;
  }
  if (!/^\d+$/.test(lower)) {
    throw new Error(`invalid_cron_token:${raw}`);
  }
  const num = Number(lower);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`cron_value_out_of_range:${raw}`);
  }
  return num;
}

function parseCronField(
  expr: string,
  min: number,
  max: number,
  opts?: { aliases?: Record<string, number>; normalizeSevenToZero?: boolean },
): ParsedField {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error("empty_cron_field");
  }
  const values = new Set<number>();
  const parts = trimmed.split(",");
  const wildcard = trimmed === "*";

  for (const part of parts) {
    const seg = part.trim();
    if (!seg) throw new Error(`invalid_cron_field:${expr}`);
    const [rangePart, stepPart, ...extra] = seg.split("/");
    if (extra.length > 0 || rangePart === undefined) {
      throw new Error(`invalid_cron_field:${expr}`);
    }

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`invalid_cron_step:${expr}`);
      }
      step = Number(stepPart);
      if (step <= 0) {
        throw new Error(`invalid_cron_step:${expr}`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [rawStart, rawEnd, ...restRange] = rangePart.split("-");
      if (restRange.length > 0 || rawStart === undefined || rawEnd === undefined) {
        throw new Error(`invalid_cron_range:${expr}`);
      }
      start = parseAtom(rawStart, min, max, opts?.aliases);
      end = parseAtom(rawEnd, min, max, opts?.aliases);
      if (end < start) {
        throw new Error(`invalid_cron_range:${expr}`);
      }
    } else {
      start = parseAtom(rangePart, min, max, opts?.aliases);
      end = stepPart !== undefined ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(opts?.normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }

  return { wildcard, values };
}

function parseCronExpression(rawExpr: string): ParsedCron {
  const trimmed = rawExpr.trim();
  const expanded = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`invalid_cron_expression:${rawExpr}`);
  }
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  return {
    minute: parseCronField(m, 0, 59),
    hour: parseCronField(h, 0, 23),
    dom: parseCronField(dom, 1, 31),
    month: parseCronField(mon, 1, 12, { aliases: MONTH_NAMES }),
    dow: parseCronField(dow, 0, 7, { aliases: DOW_NAMES, normalizeSevenToZero: true }),
  };
}

function matchesDay(parsed: ParsedCron, day: number, dow: number): boolean {
  const domMatch = parsed.dom.values.has(day);
  const dowMatch = parsed.dow.values.has(dow);
  if (!parsed.dom.wildcard && !parsed.dow.wildcard) {
    return domMatch || dowMatch;
  }
  if (!parsed.dom.wildcard) return domMatch;
  if (!parsed.dow.wildcard) return dowMatch;
  return true;
}

/**
 * Compute the next epoch-ms firing strictly after `afterMs` for a 5-field cron expression
 * (supporting `*`, `*\/n`, ranges `a-b`, lists `a,b`, and `@hourly`/`@daily`/`@weekly` aliases).
 */
export function nextCronRunAfter(expr: string, afterMs: number, tz = "UTC"): number {
  const parsed = parseCronExpression(expr);
  // Validate timezone eagerly
  if (tz !== "UTC" && tz !== "Etc/UTC") {
    getTzFormatter(tz);
  }

  let candidateMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;

  for (let steps = 0; steps < MAX_CRON_SEARCH_STEPS; steps += 1) {
    const p = getZonedParts(candidateMs, tz);

    if (!parsed.month.values.has(p.month) || !matchesDay(parsed, p.day, p.dow)) {
      // Jump to near end of current local day (23:59 or +1m if already 23:59) so DST transitions never skip a day
      const minutesToDayEnd = (23 - p.hour) * 60 + (59 - p.minute);
      candidateMs += (minutesToDayEnd > 0 ? minutesToDayEnd : 1) * 60_000;
      continue;
    }

    if (!parsed.hour.values.has(p.hour)) {
      const minutesToHourEnd = 59 - p.minute;
      candidateMs += (minutesToHourEnd > 0 ? minutesToHourEnd : 1) * 60_000;
      continue;
    }

    if (!parsed.minute.values.has(p.minute)) {
      candidateMs += 60_000;
      continue;
    }

    return candidateMs;
  }

  throw new Error(`cron_next_run_not_found:${expr}`);
}

export type ScheduleTriggerCallback =
  | ((schedule: ScheduleRecord, run: ScheduleRunRecord) => Promise<{ missionId?: string | null }>)
  | ((schedule: ScheduleRecord, run: ScheduleRunRecord) => Promise<void>)
  | ((schedule: ScheduleRecord, run: ScheduleRunRecord) => { missionId?: string | null })
  | ((schedule: ScheduleRecord, run: ScheduleRunRecord) => void);

export interface SchedulerServiceDeps {
  db: StateDatabase;
  core: CommandCore;
  maxCatchUpMs?: number;
  onTriggerRun?: ScheduleTriggerCallback;
  onCancelPreviousRun?: (schedule: ScheduleRecord, activeRuns: ScheduleRunRecord[]) => Promise<void> | void;
}

/**
 * Control-plane Kernel Service managing cron and one-shot schedules with
 * zero-token idle ticking, idempotency keys, overlap control, and Windows sleep catch-up.
 */
export class SchedulerService extends Service {
  private readonly db: StateDatabase;
  private readonly core: CommandCore;
  private readonly maxCatchUpMs: number;
  private readonly onTriggerRun?: SchedulerServiceDeps["onTriggerRun"];
  private readonly onCancelPreviousRun?: SchedulerServiceDeps["onCancelPreviousRun"];

  constructor(ctx: Context, deps: SchedulerServiceDeps) {
    super(ctx, { name: "scheduler", provide: "scheduler" });
    this.db = deps.db;
    this.core = deps.core;
    this.maxCatchUpMs = Math.max(60_000, Math.trunc(deps.maxCatchUpMs ?? DEFAULT_MAX_CATCHUP_MS));
    this.onTriggerRun = deps.onTriggerRun;
    this.onCancelPreviousRun = deps.onCancelPreviousRun;
  }

  protected override onStart(): void {
    const unregisterTick = this.core.registerTick(SCHEDULER_TICK_MS, async () => {
      await this.tick();
    });
    this.ctx.effect(() => {
      unregisterTick();
    });
  }

  public async tick(now = Date.now()): Promise<ScheduleRunRecord[]> {
    const due = this.db.listDueSchedules(now);
    if (due.length === 0) {
      return [];
    }

    const createdRuns: ScheduleRunRecord[] = [];
    for (const schedule of due) {
      const runs = await this.processDueSchedule(schedule, now);
      createdRuns.push(...runs);
    }
    return createdRuns;
  }

  private async processDueSchedule(schedule: ScheduleRecord, now: number): Promise<ScheduleRunRecord[]> {
    const scheduledFor = schedule.nextRunAt ?? schedule.runAt ?? now;
    const isMisfired = now - scheduledFor > MISFIRE_GRACE_MS;

    let ticksToFire: number[] = [];
    let nextRunAt: number | null = null;
    let nextStatus = schedule.status;

    if (schedule.kind === "once") {
      nextRunAt = null;
      nextStatus = "completed";
      if (!isMisfired) {
        ticksToFire = [scheduledFor];
      } else if (schedule.misfirePolicy !== "skip" && now - scheduledFor <= this.maxCatchUpMs) {
        ticksToFire = [scheduledFor];
      }
    } else {
      if (!schedule.cronExpr) {
        this.db.runAtomicWrite(() => {
          this.db.upsertSchedule({
            ...schedule,
            status: "error",
            lastError: "missing_cron_expr",
            updatedAt: now,
          });
        });
        return [];
      }
      nextRunAt = nextCronRunAfter(schedule.cronExpr, now, schedule.timezone);
      if (!isMisfired) {
        ticksToFire = [scheduledFor];
      } else {
        ticksToFire = this.resolveMissedCronTicks(schedule, scheduledFor, now);
      }
    }

    if (ticksToFire.length === 0) {
      this.db.runAtomicWrite(() => {
        this.db.upsertSchedule({
          ...schedule,
          status: nextStatus,
          nextRunAt,
          lastRunStatus: isMisfired && schedule.misfirePolicy === "skip" ? "skipped" : schedule.lastRunStatus,
          updatedAt: now,
        });
      });
      return [];
    }

    // Advance nextRunAt before triggering runs so concurrent/next ticks cannot double-process
    const updatedSchedule: ScheduleRecord = {
      ...schedule,
      status: nextStatus,
      nextRunAt,
      updatedAt: now,
    };
    this.db.runAtomicWrite(() => {
      this.db.upsertSchedule(updatedSchedule);
    });

    const dispatched: ScheduleRunRecord[] = [];
    for (const tickMs of ticksToFire) {
      const run = await this.dispatchScheduleTick(updatedSchedule, tickMs, `sched:${schedule.id}:${tickMs}`, now);
      if (run) {
        dispatched.push(run);
      }
    }
    return dispatched;
  }

  private resolveMissedCronTicks(schedule: ScheduleRecord, firstDueMs: number, now: number): number[] {
    if (!schedule.cronExpr || schedule.misfirePolicy === "skip") {
      return [];
    }

    const windowStart = Math.max(firstDueMs, now - this.maxCatchUpMs);
    if (now - windowStart < 0) {
      return [];
    }

    const ticks: number[] = [];
    // If firstDueMs itself falls in [windowStart, now], include it first then step forward
    let cursor = firstDueMs >= windowStart ? firstDueMs : nextCronRunAfter(schedule.cronExpr, windowStart - 1, schedule.timezone);
    const maxSteps = 2000;
    for (let i = 0; i < maxSteps && cursor <= now; i += 1) {
      if (now - cursor <= this.maxCatchUpMs) {
        ticks.push(cursor);
      }
      cursor = nextCronRunAfter(schedule.cronExpr, cursor, schedule.timezone);
    }

    if (ticks.length === 0) {
      return [];
    }

    if (schedule.misfirePolicy === "run_once_latest") {
      const latest = ticks[ticks.length - 1];
      return latest !== undefined ? [latest] : [];
    }

    const cap = Math.max(1, schedule.maxCatchUpRuns || 1);
    return ticks.slice(-cap);
  }

  private hasActiveRunOrMission(schedule: ScheduleRecord): {
    active: boolean;
    activeRuns: ScheduleRunRecord[];
  } {
    const recentRuns = this.db.listScheduleRuns(schedule.id, 20);
    const activeRuns = recentRuns.filter((r) => r.status === "running" || r.status === "queued");
    if (activeRuns.length > 0) {
      return { active: true, activeRuns };
    }

    const activeGoals = this.db
      .listTeamGoals(schedule.projectId)
      .filter((g) => g.scheduleId === schedule.id && g.status === "active");
    if (activeGoals.length > 0) {
      return { active: true, activeRuns: [] };
    }

    const activeGoalIds = new Set(activeGoals.map((g) => g.goalId));
    if (activeGoalIds.size > 0) {
      const runningTask = this.db
        .listTasks(schedule.projectId)
        .some(
          (t) =>
            t.missionId &&
            activeGoalIds.has(t.missionId) &&
            (t.status === "claimed" || t.status === "in_review" || t.status === "awaiting_human"),
        );
      if (runningTask) {
        return { active: true, activeRuns: [] };
      }
    }

    return { active: false, activeRuns: [] };
  }

  private async dispatchScheduleTick(
    schedule: ScheduleRecord,
    scheduledFor: number,
    idempotencyKey: string,
    now: number,
  ): Promise<ScheduleRunRecord | null> {
    const overlap = this.hasActiveRunOrMission(schedule);
    if (overlap.active && schedule.overlapPolicy === "skip_if_running") {
      const skippedRun: ScheduleRunRecord = {
        id: newId("srun"),
        scheduleId: schedule.id,
        projectId: schedule.projectId,
        missionId: null,
        idempotencyKey,
        scheduledFor,
        startedAt: null,
        finishedAt: now,
        status: "skipped",
        error: "overlap_skip_if_running",
        createdAt: now,
      };
      const inserted = this.db.runAtomicWrite(() => {
        const ok = this.db.insertScheduleRunIfAbsent(skippedRun);
        if (ok) {
          this.db.upsertSchedule({
            ...schedule,
            lastRunAt: now,
            lastRunStatus: "skipped",
            updatedAt: now,
          });
        }
        return ok;
      });
      return inserted ? skippedRun : null;
    }

    if (overlap.active && schedule.overlapPolicy === "cancel_prev") {
      if (this.onCancelPreviousRun) {
        await Promise.resolve(this.onCancelPreviousRun(schedule, overlap.activeRuns)).catch(() => {});
      }
      this.db.runAtomicWrite(() => {
        for (const activeRun of overlap.activeRuns) {
          this.db.updateScheduleRunStatus(activeRun.id, {
            status: "cancelled",
            finishedAt: now,
            error: "cancelled_by_overlap_policy",
          });
        }
      });
    }

    const run: ScheduleRunRecord = {
      id: newId("srun"),
      scheduleId: schedule.id,
      projectId: schedule.projectId,
      missionId: null,
      idempotencyKey,
      scheduledFor,
      startedAt: now,
      finishedAt: null,
      status: "queued",
      error: null,
      createdAt: now,
    };

    const inserted = this.db.runAtomicWrite(() => {
      const ok = this.db.insertScheduleRunIfAbsent(run);
      if (ok) {
        this.db.upsertSchedule({
          ...schedule,
          lastRunAt: now,
          lastRunStatus: "queued",
          lastError: null,
          updatedAt: now,
        });
      }
      return ok;
    });

    if (!inserted) {
      return null;
    }

    if (this.onTriggerRun) {
      try {
        const triggerResult = await this.onTriggerRun(schedule, run);
        const missionId = triggerResult && typeof triggerResult === "object" ? (triggerResult.missionId ?? null) : null;
        this.db.runAtomicWrite(() => {
          this.db.updateScheduleRunStatus(run.id, {
            status: "running",
            missionId,
            startedAt: now,
          });
          this.db.upsertSchedule({
            ...schedule,
            lastRunAt: now,
            lastRunStatus: "running",
            lastError: null,
            updatedAt: Date.now(),
          });
        });
        run.status = "running";
        run.missionId = missionId;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.db.runAtomicWrite(() => {
          this.db.updateScheduleRunStatus(run.id, {
            status: "failed",
            finishedAt: Date.now(),
            error: errMsg,
          });
          this.db.upsertSchedule({
            ...schedule,
            lastRunAt: now,
            lastRunStatus: "failed",
            lastError: errMsg,
            updatedAt: Date.now(),
          });
        });
        run.status = "failed";
        run.error = errMsg;
      }
    }

    this.core.emitDirectEvent(`project:${schedule.projectId}:board`, "schedule.triggered", {
      schedule,
      run,
    });
    this.core.emitDirectEvent("global:status", "status.updated", {
      scheduleId: schedule.id,
      runId: run.id,
      status: run.status,
    });
    return run;
  }

  public handleScheduleCreate(cmd: Extract<RpcCommand, { type: "schedule.create" }>): { schedule: ScheduleRecord } {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);

    const now = Date.now();
    const timezone = cmd.timezone?.trim() || "UTC";
    let nextRunAt: number | null = null;
    if (cmd.kind === "cron") {
      if (!cmd.cronExpr?.trim()) {
        throw new Error("schedule_missing_cron_expr");
      }
      nextRunAt = nextCronRunAfter(cmd.cronExpr, now, timezone);
    } else {
      if (typeof cmd.runAt !== "number" || !Number.isFinite(cmd.runAt)) {
        throw new Error("schedule_missing_run_at");
      }
      nextRunAt = Math.trunc(cmd.runAt);
    }

    const schedule: ScheduleRecord = {
      id: newId("sch"),
      projectId: project.id,
      name: cmd.name.trim(),
      kind: cmd.kind,
      cronExpr: cmd.kind === "cron" ? (cmd.cronExpr ?? null) : null,
      runAt: cmd.kind === "once" ? nextRunAt : null,
      timezone,
      misfirePolicy: cmd.misfirePolicy ?? "run_once_latest",
      overlapPolicy: cmd.overlapPolicy ?? "skip_if_running",
      maxCatchUpRuns: Math.max(0, Math.trunc(cmd.maxCatchUpRuns ?? 1)),
      status: "active",
      crewId: cmd.crewId ?? null,
      blueprintId: cmd.blueprintId ?? null,
      promptTemplate: cmd.promptTemplate,
      budgetUsd: cmd.budgetUsd ?? null,
      nextRunAt,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };

    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { schedule },
      applyProjections: () => {
        this.db.upsertSchedule(schedule);
      },
      events: [
        { topic: `project:${project.id}:board`, eventType: "schedule.created", payload: schedule },
        { topic: "global:status", eventType: "status.updated", payload: { scheduleId: schedule.id } },
      ],
      effects: [],
    }));
  }

  public handleScheduleUpdate(cmd: Extract<RpcCommand, { type: "schedule.update" }>): { schedule: ScheduleRecord } {
    const existing = this.db.getSchedule(cmd.scheduleId);
    if (!existing) throw new Error(`schedule_not_found:${cmd.scheduleId}`);

    const now = Date.now();
    const timezone = cmd.timezone?.trim() || existing.timezone;
    const cronExpr = cmd.cronExpr !== undefined ? cmd.cronExpr : existing.cronExpr;
    const runAt = cmd.runAt !== undefined ? cmd.runAt : existing.runAt;
    const status = cmd.status ?? existing.status;

    let nextRunAt = existing.nextRunAt ?? null;
    if (status === "active") {
      if (existing.kind === "cron") {
        if (!cronExpr?.trim()) throw new Error("schedule_missing_cron_expr");
        if (
          cmd.cronExpr !== undefined ||
          cmd.timezone !== undefined ||
          cmd.status === "active" ||
          nextRunAt === null ||
          nextRunAt <= now
        ) {
          nextRunAt = nextCronRunAfter(cronExpr, now, timezone);
        }
      } else {
        if (typeof runAt !== "number" || !Number.isFinite(runAt)) {
          throw new Error("schedule_missing_run_at");
        }
        nextRunAt = Math.trunc(runAt);
      }
    }

    const updated: ScheduleRecord = {
      ...existing,
      name: cmd.name !== undefined ? cmd.name.trim() : existing.name,
      cronExpr: cronExpr ?? null,
      runAt: runAt ?? null,
      timezone,
      misfirePolicy: cmd.misfirePolicy ?? existing.misfirePolicy,
      overlapPolicy: cmd.overlapPolicy ?? existing.overlapPolicy,
      maxCatchUpRuns:
        cmd.maxCatchUpRuns !== undefined ? Math.max(0, Math.trunc(cmd.maxCatchUpRuns)) : existing.maxCatchUpRuns,
      status,
      crewId: cmd.crewId !== undefined ? cmd.crewId : existing.crewId,
      blueprintId: cmd.blueprintId !== undefined ? cmd.blueprintId : existing.blueprintId,
      promptTemplate: cmd.promptTemplate !== undefined ? cmd.promptTemplate : existing.promptTemplate,
      budgetUsd: cmd.budgetUsd !== undefined ? cmd.budgetUsd : existing.budgetUsd,
      nextRunAt,
      updatedAt: now,
    };

    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { schedule: updated },
      applyProjections: () => {
        this.db.upsertSchedule(updated);
      },
      events: [
        { topic: `project:${updated.projectId}:board`, eventType: "schedule.updated", payload: updated },
        { topic: "global:status", eventType: "status.updated", payload: { scheduleId: updated.id } },
      ],
      effects: [],
    }));
  }

  public handleSchedulePause(cmd: Extract<RpcCommand, { type: "schedule.pause" }>): { schedule: ScheduleRecord } {
    const existing = this.db.getSchedule(cmd.scheduleId);
    if (!existing) throw new Error(`schedule_not_found:${cmd.scheduleId}`);

    const now = Date.now();
    const paused = cmd.paused ?? existing.status !== "paused";
    const status = paused ? ("paused" as const) : ("active" as const);
    let nextRunAt = existing.nextRunAt ?? null;
    if (!paused && existing.kind === "cron" && existing.cronExpr && (nextRunAt === null || nextRunAt <= now)) {
      nextRunAt = nextCronRunAfter(existing.cronExpr, now, existing.timezone);
    }

    const updated: ScheduleRecord = {
      ...existing,
      status,
      nextRunAt,
      updatedAt: now,
    };

    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { schedule: updated },
      applyProjections: () => {
        this.db.upsertSchedule(updated);
      },
      events: [
        { topic: `project:${updated.projectId}:board` as SubscriptionTopic, eventType: "schedule.updated", payload: updated },
        { topic: "global:status", eventType: "status.updated", payload: { scheduleId: updated.id, status } },
      ],
      effects: [],
    }));
  }

  public handleScheduleDelete(cmd: Extract<RpcCommand, { type: "schedule.delete" }>): {
    scheduleId: string;
    deleted: boolean;
  } {
    const existing = this.db.getSchedule(cmd.scheduleId);
    if (!existing) throw new Error(`schedule_not_found:${cmd.scheduleId}`);

    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { scheduleId: existing.id, deleted: true },
      applyProjections: () => {
        this.db.deleteSchedule(existing.id);
      },
      events: [
        {
          topic: `project:${existing.projectId}:board` as SubscriptionTopic,
          eventType: "schedule.deleted",
          payload: { scheduleId: existing.id, projectId: existing.projectId },
        },
        { topic: "global:status", eventType: "status.updated", payload: { scheduleId: existing.id, deleted: true } },
      ],
      effects: [],
    }));
  }

  public async handleScheduleTriggerNow(
    cmd: Extract<RpcCommand, { type: "schedule.trigger_now" }>,
  ): Promise<{ schedule: ScheduleRecord; run: ScheduleRunRecord | null }> {
    const existing = this.db.getSchedule(cmd.scheduleId);
    if (!existing) throw new Error(`schedule_not_found:${cmd.scheduleId}`);

    const now = Date.now();
    const run = await this.dispatchScheduleTick(
      existing,
      now,
      `sched:${existing.id}:manual:${cmd.commandId}`,
      now,
    );
    const latest = this.db.getSchedule(existing.id) ?? existing;
    return { schedule: latest, run };
  }
}
