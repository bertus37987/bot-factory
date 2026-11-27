import type {
  SkillEventRecord,
  SkillIndexCaps,
  SkillRecord,
  SkillScanResult,
  TaskRecord,
} from "@bot-factory/shared";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Hammer,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import type { RpcCommandInput } from "../client/useBotFactory";
import { ModalDialog } from "./ModalDialog";

export interface SkillStudioProps {
  open: boolean;
  onClose: () => void;
  tasks: TaskRecord[];
  onSendCommand: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  onToast?: (message: string, tone?: "info" | "success" | "error") => void;
}

interface SkillListPayload {
  skills: SkillRecord[];
  eventsBySkill?: Record<string, SkillEventRecord[]>;
  caps?: SkillIndexCaps;
}

const DEFAULT_NEW_SKILL_MD = `---
name: "New Engineering Skill"
description: "Concise description of when bots should apply this skill."
category: "workflow"
version: "bf-skill/v1"
---

# New Engineering Skill

## When to Use

Describe the concrete trigger conditions and repository scope.

## Procedure

1. Inspect the relevant modules first.
2. Apply minimal, verified edits.
3. Run typecheck and tests before completing.
`;

export function SkillStudio({
  open,
  onClose,
  tasks,
  onSendCommand,
  onToast,
}: SkillStudioProps): JSX.Element | null {
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [eventsBySkill, setEventsBySkill] = useState<Record<string, SkillEventRecord[]>>({});
  const [caps, setCaps] = useState<SkillIndexCaps>({ maxEntries: 100, maxDescChars: 200, maxTotalBytes: 8192 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [enabledOnly, setEnabledOnly] = useState(false);

  const [draftSlug, setDraftSlug] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftCategory, setDraftCategory] = useState("workflow");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftContentMd, setDraftContentMd] = useState(DEFAULT_NEW_SKILL_MD);

  const [scanResult, setScanResult] = useState<SkillScanResult | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const [forgeTaskId, setForgeTaskId] = useState("");
  const [forgeBusy, setForgeBusy] = useState(false);

  const eligibleTasks = useMemo(
    () => tasks.filter((t) => t.status === "verified" || t.status === "merged"),
    [tasks],
  );

  useEffect(() => {
    if (!forgeTaskId && eligibleTasks.length > 0) {
      setForgeTaskId(eligibleTasks[0]?.id ?? "");
    }
  }, [eligibleTasks, forgeTaskId]);

  const loadSkills = useCallback(async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      let data: SkillListPayload;
      try {
        data = await onSendCommand<SkillListPayload>({ type: "skill.list" });
      } catch {
        const res = await fetch("/api/skills", { cache: "no-store" });
        if (!res.ok) throw new Error(`Failed to load skills (${res.status})`);
        data = (await res.json()) as SkillListPayload;
      }
      setSkills(data.skills ?? []);
      setEventsBySkill(data.eventsBySkill ?? {});
      if (data.caps) setCaps(data.caps);
      setSelectedId((prev) => {
        if (prev && (data.skills ?? []).some((s) => s.id === prev)) return prev;
        return data.skills?.[0]?.id ?? null;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [onSendCommand]);

  useEffect(() => {
    if (!open) return;
    void loadSkills();
  }, [open, loadSkills]);

  const selectedSkill = useMemo(
    () => (creating ? null : skills.find((s) => s.id === selectedId) ?? null),
    [creating, skills, selectedId],
  );

  useEffect(() => {
    if (creating) return;
    if (selectedSkill) {
      setDraftSlug(selectedSkill.slug);
      setDraftName(selectedSkill.name);
      setDraftCategory(selectedSkill.category);
      setDraftDescription(selectedSkill.description);
      setDraftContentMd(selectedSkill.contentMd);
    }
  }, [creating, selectedSkill]);

  const runLiveScan = useCallback(
    async (contentMd: string, slug?: string) => {
      setScanBusy(true);
      try {
        const res = await onSendCommand<{ scan: SkillScanResult }>({
          type: "skill.scan",
          contentMd,
          ...(slug?.trim() ? { slug: slug.trim() } : {}),
        });
        setScanResult(res.scan);
      } catch {
        try {
          const httpRes = await fetch("/api/skills/scan", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ contentMd, ...(slug?.trim() ? { slug: slug.trim() } : {}) }),
          });
          if (httpRes.ok) {
            const payload = (await httpRes.json()) as { scan?: SkillScanResult };
            if (payload.scan) setScanResult(payload.scan);
          }
        } catch {
          // ignore offline live-scan failures
        }
      } finally {
        setScanBusy(false);
      }
    },
    [onSendCommand],
  );

  useEffect(() => {
    if (!open || (!creating && !selectedSkill)) return;
    const timer = setTimeout(() => {
      void runLiveScan(draftContentMd, creating ? draftSlug || undefined : selectedSkill?.slug);
    }, 240);
    return () => clearTimeout(timer);
  }, [open, creating, selectedSkill, draftContentMd, draftSlug, runLiveScan]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of skills) set.add(s.category);
    return ["all", ...Array.from(set).sort((a, b) => a.localeCompare(b))];
  }, [skills]);

  const filteredSkills = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return skills.filter((s) => {
      if (enabledOnly && !s.enabled) return false;
      if (categoryFilter !== "all" && s.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        s.slug.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q) ||
        s.contentMd.toLowerCase().includes(q)
      );
    });
  }, [skills, enabledOnly, categoryFilter, searchQuery]);

  const selectedEvents = selectedSkill ? (eventsBySkill[selectedSkill.id] ?? []) : [];

  const handleStartCreate = () => {
    setCreating(true);
    setSelectedId(null);
    setErrorMsg(null);
    setStatusBanner(null);
    setDraftSlug("new-engineering-skill");
    setDraftName("New Engineering Skill");
    setDraftCategory("workflow");
    setDraftDescription("Concise description of when bots should apply this skill.");
    setDraftContentMd(DEFAULT_NEW_SKILL_MD);
  };

  const handleSave = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusBanner(null);
    try {
      if (creating) {
        const res = await onSendCommand<{ skill: SkillRecord; scan: SkillScanResult }>({
          type: "skill.create",
          slug: draftSlug.trim() || undefined,
          name: draftName.trim() || undefined,
          description: draftDescription.trim() || undefined,
          category: draftCategory.trim() || undefined,
          contentMd: draftContentMd,
          source: "local",
          enabled: true,
        });
        setScanResult(res.scan);
        setCreating(false);
        setSelectedId(res.skill.id);
        setStatusBanner(`Created skill '${res.skill.slug}'`);
        onToast?.(`Created skill '${res.skill.slug}'`, "success");
      } else if (selectedSkill) {
        const res = await onSendCommand<{ skill: SkillRecord; scan: SkillScanResult }>({
          type: "skill.update",
          idOrSlug: selectedSkill.id,
          name: draftName.trim() || undefined,
          description: draftDescription.trim() || undefined,
          category: draftCategory.trim() || undefined,
          contentMd: draftContentMd,
        });
        setScanResult(res.scan);
        setStatusBanner(`Saved '${res.skill.slug}'`);
        onToast?.(`Updated skill '${res.skill.slug}'`, "success");
      }
      await loadSkills();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onToast?.(msg, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (skill: SkillRecord) => {
    setBusy(true);
    setErrorMsg(null);
    setStatusBanner(null);
    try {
      const res = await onSendCommand<{ skill: SkillRecord; scan: SkillScanResult }>({
        type: "skill.toggle",
        idOrSlug: skill.id,
        enabled: !skill.enabled,
      });
      setScanResult(res.scan);
      setStatusBanner(`${res.skill.slug} ${res.skill.enabled ? "enabled" : "disabled"}`);
      await loadSkills();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (skill: SkillRecord) => {
    setBusy(true);
    setErrorMsg(null);
    setStatusBanner(null);
    try {
      await onSendCommand({ type: "skill.delete", idOrSlug: skill.id });
      setStatusBanner(`Deleted '${skill.slug}'`);
      if (selectedId === skill.id) setSelectedId(null);
      await loadSkills();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgeFromTask = async () => {
    const targetTaskId = forgeTaskId.trim();
    if (!targetTaskId) {
      setErrorMsg("Select or enter a verified task ID to forge a skill.");
      return;
    }
    setForgeBusy(true);
    setErrorMsg(null);
    setStatusBanner(null);
    try {
      const res = await onSendCommand<{ skill: SkillRecord | null; scan: SkillScanResult; promoted: boolean }>({
        type: "skill.forge_from_task",
        taskId: targetTaskId,
        autoPromote: true,
      });
      setScanResult(res.scan);
      setCreating(false);
      await loadSkills();
      if (res.skill) {
        setSelectedId(res.skill.id);
        setStatusBanner(`Forged & promoted '${res.skill.slug}' from ${targetTaskId}`);
        onToast?.(`Forged skill '${res.skill.slug}'`, "success");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onToast?.(msg, "error");
    } finally {
      setForgeBusy(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      titleId="skill-studio-title"
      className="wide skill-studio-modal"
      closeOnBackdrop={!busy && !forgeBusy}
    >
      <div
        className="modal-header"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "12px 16px",
          borderBottom: "var(--nous-hairline, 1px solid rgba(169,198,220,0.12))",
          background: "var(--nous-obsidian, #080b0f)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <BookOpen size={17} strokeWidth={1.6} color="var(--nous-cobalt-ice, #6eddff)" />
          <div>
            <h2
              id="skill-studio-title"
              style={{
                margin: 0,
                fontSize: "var(--text-base)",
                fontWeight: 600,
                color: "var(--nous-alabaster, #f7fafd)",
              }}
            >
              Skill Studio — Native bf-skill v1 Registry &amp; Forge
            </h2>
            <div style={{ fontSize: "var(--text-2xs)", color: "var(--nous-ink-muted, #8b9db0)" }}>
              Static security scanning, frozen-prefix index caps ({caps.maxEntries} entries / {caps.maxDescChars} chars /{" "}
              {caps.maxTotalBytes}B), and Hermes delta notes
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" className="btn xs" onClick={handleStartCreate} disabled={busy}>
            <Plus size={12} strokeWidth={1.7} />
            <span>New Skill</span>
          </button>
          <button type="button" className="btn xs" onClick={() => void loadSkills()} disabled={busy}>
            <RefreshCw size={12} strokeWidth={1.6} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="btn xs ghost"
            onClick={onClose}
            disabled={busy || forgeBusy}
            aria-label="Close Skill Studio"
          >
            <X size={14} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      <div
        className="modal-body"
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          gap: 12,
          padding: 16,
          background: "var(--nous-vanta, #000000)",
          color: "var(--nous-alabaster, #f7fafd)",
          overflowY: "auto",
        }}
      >
        {/* Forge from Task bar */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "10px 12px",
            borderRadius: "var(--radius-sm)",
            border: "var(--nous-hairline, 1px solid rgba(169,198,220,0.14))",
            background: "var(--nous-obsidian, #080b0f)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Hammer size={14} strokeWidth={1.6} color="var(--nous-amber, #ffcd42)" />
            <span style={{ fontSize: "var(--text-xs)", fontWeight: 600 }}>Forge from Verified Task</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "1 1 320px", justifyContent: "flex-end" }}>
            {eligibleTasks.length > 0 ? (
              <select
                className="field-input"
                aria-label="Verified task to forge"
                value={forgeTaskId}
                onChange={(e) => setForgeTaskId(e.target.value)}
                style={{ minWidth: 220, maxWidth: 360 }}
              >
                {eligibleTasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} ({t.status})
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                className="field-input"
                placeholder="Verified task ID (e.g. tsk_...)"
                value={forgeTaskId}
                onChange={(e) => setForgeTaskId(e.target.value)}
                style={{ minWidth: 220, maxWidth: 320 }}
              />
            )}
            <button
              type="button"
              className="btn xs primary"
              data-testid="skill-forge-btn"
              disabled={forgeBusy || !forgeTaskId.trim()}
              onClick={() => void handleForgeFromTask()}
            >
              <Hammer size={12} strokeWidth={1.6} />
              <span>{forgeBusy ? "Forging..." : "Forge from Task"}</span>
            </button>
          </div>
        </div>

        {errorMsg && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "8px 12px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--nous-vermilion-border, rgba(255,132,66,0.45))",
              background: "var(--nous-vermilion-soft, rgba(255,132,66,0.14))",
              color: "var(--nous-vermilion, #ff8442)",
              fontSize: "var(--text-xs)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <AlertTriangle size={14} strokeWidth={1.6} />
              <span>{errorMsg}</span>
            </div>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              Dismiss
            </button>
          </div>
        )}

        {statusBanner && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "7px 11px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--nous-mint-border, rgba(110,255,214,0.32))",
              background: "var(--nous-mint-soft, rgba(110,255,214,0.1))",
              color: "var(--nous-mint, #6effd6)",
              fontSize: "var(--text-xs)",
            }}
          >
            <CheckCircle2 size={13} strokeWidth={1.6} />
            <span>{statusBanner}</span>
          </div>
        )}

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(250px, 310px) 1fr",
            gap: 14,
            minHeight: 420,
            flex: 1,
          }}
        >
          {/* Left: Registry list & filters */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: 10,
              borderRadius: "var(--radius-sm)",
              border: "var(--nous-hairline, 1px solid rgba(169,198,220,0.14))",
              background: "var(--nous-obsidian, #080b0f)",
              minHeight: 0,
            }}
          >
            <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
              <Search
                size={13}
                strokeWidth={1.6}
                style={{ position: "absolute", left: 9, color: "var(--nous-ink-muted, #8b9db0)" }}
              />
              <input
                type="text"
                className="field-input"
                aria-label="Search skills"
                placeholder="Search skills (FTS)..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{ width: "100%", paddingLeft: 28 }}
              />
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <select
                className="field-input"
                aria-label="Filter by category"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                style={{ flex: 1 }}
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c === "all" ? "All categories" : c}
                  </option>
                ))}
              </select>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: "var(--text-2xs)",
                  color: "var(--nous-mist, #a9c6dc)",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                <input
                  type="checkbox"
                  checked={enabledOnly}
                  onChange={(e) => setEnabledOnly(e.target.checked)}
                />
                Enabled
              </label>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6, overflowY: "auto", flex: 1 }}>
              {filteredSkills.length === 0 ? (
                <div
                  style={{
                    padding: 14,
                    fontSize: "var(--text-xs)",
                    color: "var(--nous-ink-muted, #8b9db0)",
                    textAlign: "center",
                  }}
                >
                  No skills match the current filter.
                </div>
              ) : (
                filteredSkills.map((skill) => {
                  const isActive = !creating && selectedId === skill.id;
                  return (
                    <button
                      key={skill.id}
                      type="button"
                      onClick={() => {
                        setCreating(false);
                        setSelectedId(skill.id);
                        setErrorMsg(null);
                      }}
                      style={{
                        textAlign: "left",
                        padding: "9px 10px",
                        borderRadius: "var(--radius-sm)",
                        border: isActive
                          ? "1px solid var(--nous-cobalt-border, rgba(110,221,255,0.42))"
                          : "var(--nous-hairline, 1px solid rgba(169,198,220,0.1))",
                        background: isActive
                          ? "var(--nous-cobalt-soft, rgba(8,71,196,0.22))"
                          : "rgba(255,255,255,0.02)",
                        color: "var(--nous-alabaster, #f7fafd)",
                        cursor: "pointer",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span style={{ fontSize: "var(--text-xs)", fontWeight: 600 }}>{skill.name}</span>
                        <span
                          style={{
                            fontSize: "10px",
                            padding: "1px 6px",
                            borderRadius: 999,
                            border: skill.enabled
                              ? "1px solid var(--nous-mint-border, rgba(110,255,214,0.35))"
                              : "1px solid rgba(169,198,220,0.2)",
                            color: skill.enabled
                              ? "var(--nous-mint, #6effd6)"
                              : "var(--nous-ink-muted, #8b9db0)",
                          }}
                        >
                          {skill.enabled ? "active" : "off"}
                        </span>
                      </div>
                      <div
                        style={{
                          fontFamily: "var(--font-mono)",
                          fontSize: "11px",
                          color: "var(--nous-cobalt-ice, #6eddff)",
                        }}
                      >
                        {skill.slug} · {skill.category} · {skill.source}
                      </div>
                      <div
                        style={{
                          fontSize: "11px",
                          color: "var(--nous-ink-muted, #8b9db0)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {skill.description}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Inspector, SKILL.md editor, live scan, and Hermes delta notes */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              padding: 12,
              borderRadius: "var(--radius-sm)",
              border: "var(--nous-hairline, 1px solid rgba(169,198,220,0.14))",
              background: "var(--nous-obsidian, #080b0f)",
              minWidth: 0,
            }}
          >
            {!creating && !selectedSkill ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 10,
                  color: "var(--nous-ink-muted, #8b9db0)",
                  fontSize: "var(--text-xs)",
                }}
              >
                <span>Select a skill to inspect SKILL.md &amp; Hermes delta notes, or create a new skill.</span>
                <button type="button" className="btn xs primary" onClick={handleStartCreate}>
                  <Plus size={12} strokeWidth={1.7} />
                  <span>Create Skill</span>
                </button>
              </div>
            ) : (
              <>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: "var(--text-sm)", fontWeight: 600 }}>
                      {creating ? "Create bf-skill v1" : selectedSkill?.name}
                    </span>
                    {selectedSkill && (
                      <span
                        style={{
                          fontFamily: "var(--font-mono)",
                          fontSize: "11px",
                          color: "var(--nous-cobalt-ice, #6eddff)",
                        }}
                      >
                        skills/{selectedSkill.slug}/SKILL.md
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {selectedSkill && (
                      <>
                        <button
                          type="button"
                          className="btn xs"
                          disabled={busy}
                          onClick={() => void handleToggle(selectedSkill)}
                        >
                          {selectedSkill.enabled ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={busy}
                          onClick={() => void handleDelete(selectedSkill)}
                          aria-label={`Delete ${selectedSkill.slug}`}
                        >
                          <Trash2 size={12} strokeWidth={1.6} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={busy || (scanResult !== null && !scanResult.safe)}
                      onClick={() => void handleSave()}
                    >
                      <Save size={12} strokeWidth={1.6} />
                      <span>{creating ? "Create Skill" : "Save Skill"}</span>
                    </button>
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "11px" }}>
                    <span style={{ color: "var(--nous-ink-muted, #8b9db0)" }}>Slug</span>
                    <input
                      type="text"
                      className="field-input"
                      value={draftSlug}
                      disabled={!creating}
                      onChange={(e) => setDraftSlug(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "11px" }}>
                    <span style={{ color: "var(--nous-ink-muted, #8b9db0)" }}>Name</span>
                    <input
                      type="text"
                      className="field-input"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "11px" }}>
                    <span style={{ color: "var(--nous-ink-muted, #8b9db0)" }}>Category</span>
                    <input
                      type="text"
                      className="field-input"
                      value={draftCategory}
                      onChange={(e) => setDraftCategory(e.target.value)}
                    />
                  </label>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "11px" }}>
                  <span style={{ color: "var(--nous-ink-muted, #8b9db0)" }}>
                    Description (frozen-index capped at {caps.maxDescChars} chars)
                  </span>
                  <input
                    type="text"
                    className="field-input"
                    value={draftDescription}
                    onChange={(e) => setDraftDescription(e.target.value)}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "11px", flex: 1 }}>
                  <span style={{ color: "var(--nous-ink-muted, #8b9db0)" }}>SKILL.md (bf-skill v1 frontmatter + body)</span>
                  <textarea
                    className="field-input"
                    aria-label="SKILL.md editor"
                    rows={12}
                    value={draftContentMd}
                    onChange={(e) => setDraftContentMd(e.target.value)}
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: "12px",
                      lineHeight: 1.5,
                      resize: "vertical",
                      minHeight: 200,
                      background: "var(--nous-vanta, #000000)",
                    }}
                  />
                </label>

                {/* Live security scan feedback */}
                <div
                  data-testid="skill-scan-status"
                  style={{
                    padding: "9px 11px",
                    borderRadius: "var(--radius-sm)",
                    border: scanResult?.safe === false
                      ? "1px solid var(--nous-vermilion-border, rgba(255,132,66,0.45))"
                      : "1px solid var(--nous-mint-border, rgba(110,255,214,0.32))",
                    background: scanResult?.safe === false
                      ? "var(--nous-vermilion-soft, rgba(255,132,66,0.12))"
                      : "var(--nous-mint-soft, rgba(110,255,214,0.08))",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: "var(--text-xs)",
                        fontWeight: 600,
                        color: scanResult?.safe === false
                          ? "var(--nous-vermilion, #ff8442)"
                          : "var(--nous-mint, #6effd6)",
                      }}
                    >
                      {scanResult?.safe === false ? (
                        <ShieldAlert size={14} strokeWidth={1.7} />
                      ) : (
                        <ShieldCheck size={14} strokeWidth={1.7} />
                      )}
                      <span>
                        {scanBusy
                          ? "Scanning SKILL.md..."
                          : scanResult
                            ? scanResult.safe
                              ? "Static Security Scan: SAFE"
                              : `Static Security Scan: BLOCKED (${scanResult.findings.length} finding${scanResult.findings.length === 1 ? "" : "s"})`
                            : "Static Security Scan pending"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={scanBusy}
                      onClick={() => void runLiveScan(draftContentMd, creating ? draftSlug : selectedSkill?.slug)}
                    >
                      Scan Now
                    </button>
                  </div>
                  {scanResult && scanResult.findings.length > 0 && (
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: "11px", color: "var(--nous-alabaster, #f7fafd)" }}>
                      {scanResult.findings.map((f, idx) => (
                        <li key={`${f.code}-${f.line ?? idx}`}>
                          <code>{f.code}</code>
                          {f.line ? ` (line ${f.line})` : ""}: {f.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Hermes Delta Notes & Audit Events */}
                {selectedSkill && (
                  <div
                    style={{
                      padding: "9px 11px",
                      borderRadius: "var(--radius-sm)",
                      border: "var(--nous-hairline, 1px solid rgba(169,198,220,0.14))",
                      background: "var(--nous-vanta, #000000)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--nous-mist, #a9c6dc)" }}>
                      Hermes Delta Notes &amp; Lifecycle Events ({selectedEvents.length})
                    </div>
                    {selectedEvents.length === 0 ? (
                      <div style={{ fontSize: "11px", color: "var(--nous-ink-muted, #8b9db0)" }}>
                        No Hermes usage delta notes recorded yet.
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 130, overflowY: "auto" }}>
                        {selectedEvents.map((ev) => (
                          <div
                            key={ev.id}
                            style={{
                              fontSize: "11px",
                              display: "flex",
                              alignItems: "baseline",
                              justifyContent: "space-between",
                              gap: 8,
                              borderBottom: "1px solid rgba(169,198,220,0.06)",
                              paddingBottom: 3,
                            }}
                          >
                            <span>
                              <strong style={{ color: "var(--nous-cobalt-ice, #6eddff)" }}>{ev.eventType}</strong>
                              {typeof ev.detail.note === "string" ? `: ${ev.detail.note}` : ""}
                              {ev.taskId ? ` (${ev.taskId})` : ""}
                            </span>
                            <span style={{ color: "var(--nous-ink-faint, #667788)", fontSize: "10px", whiteSpace: "nowrap" }}>
                              {new Date(ev.createdAt).toLocaleString()}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
