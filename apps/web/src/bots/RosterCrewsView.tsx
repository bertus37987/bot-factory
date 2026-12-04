import type {
  AgentRecord,
  BotProfileRecord,
  CrewMemberSpec,
  CrewRecord,
  FailurePolicy,
  McpServerConfigRecord,
  ProjectEngagementRecord,
  ProjectRecord,
  ProviderInstanceConfig,
  ProviderInstanceDriver,
  SkillRecord,
} from "@bot-factory/shared";
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Layers,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  Users,
  Wrench,
} from "lucide-react";
import { useMemo, useState, type FormEvent, type JSX } from "react";
import type { ProviderSummary, RpcCommandInput, UpdateBotProfileInput } from "../client/useBotFactory";

export interface RosterCrewsViewProps {
  profiles: BotProfileRecord[];
  crews: CrewRecord[];
  agents: AgentRecord[];
  providers: ProviderSummary[];
  providerInstances?: ProviderInstanceConfig[];
  mcpServers?: McpServerConfigRecord[];
  activeProject: ProjectRecord | null;
  skillsCatalog?: SkillRecord[];
  onSendCommand: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  onRefresh?: () => Promise<void>;
  onUpdateBotProfile?: (input: UpdateBotProfileInput) => Promise<{ profile: BotProfileRecord }>;
  onBindMcpServerToBot?: (profileId: string, serverId: string, bound: boolean) => Promise<unknown>;
  onInspectProfile?: (profile: BotProfileRecord, linkedAgent?: AgentRecord | null) => void;
  onEngagementAssigned?: (engagement: ProjectEngagementRecord) => void;
  onNotifyError?: (msg: string) => void;
}

/** Display labels for the shared `ProviderInstanceDriver` ids. */
const HARNESS_DRIVER_LABEL: Record<string, string> = {
  claude_cli: "Claude Code CLI",
  codex_cli: "Codex CLI",
  gemini_cli: "Gemini CLI",
  opencode_cli: "OpenCode",
  acp_stdio: "Antigravity / ACP",
  native_http: "Native HTTP",
};

export function RosterCrewsView({
  profiles,
  crews,
  agents,
  providers,
  providerInstances = [],
  mcpServers = [],
  activeProject,
  skillsCatalog = [],
  onSendCommand,
  onRefresh,
  onInspectProfile,
  onEngagementAssigned,
  onNotifyError,
}: RosterCrewsViewProps): JSX.Element {
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [botName, setBotName] = useState("");
  const [botRole, setBotRole] = useState("Engineer");
  const [botPurpose, setBotPurpose] = useState("");
  const [botScope, setBotScope] = useState<"peer" | "project" | "verifier">("peer");
  const [botProvider, setBotProvider] = useState("");
  const [botInstanceId, setBotInstanceId] = useState("");
  const [botHarness, setBotHarness] = useState<string>("");
  const [botModel, setBotModel] = useState("");
  const [botPromptSuffix, setBotPromptSuffix] = useState("");
  const [botAllowedTools, setBotAllowedTools] = useState("");
  const [creatingBot, setCreatingBot] = useState(false);

  const [newCrewOpen, setNewCrewOpen] = useState(false);
  const [crewName, setCrewName] = useState("");
  const [crewDesc, setCrewDesc] = useState("");
  const [crewLeadProfileId, setCrewLeadProfileId] = useState("");
  const [crewFailurePolicy, setCrewFailurePolicy] = useState<FailurePolicy>("retry_then_escalate");
  const [selectedMembers, setSelectedMembers] = useState<Record<string, { enabled: boolean; roleLabel: string }>>({});
  const [creatingCrew, setCreatingCrew] = useState(false);

  const [assignRoleByCrew, setAssignRoleByCrew] = useState<Record<string, "primary" | "reviewer" | "parallel">>({});
  const [assignNameByCrew, setAssignNameByCrew] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const providerRuntimeMap = useMemo(() => {
    const map = new Map<string, ProviderSummary>();
    for (const p of providers) map.set(p.name, p);
    return map;
  }, [providers]);

  const profileById = useMemo(() => {
    const map = new Map<string, BotProfileRecord>();
    for (const p of profiles) map.set(p.id, p);
    return map;
  }, [profiles]);

  const skillNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of skillsCatalog) map.set(s.id, s.name);
    return map;
  }, [skillsCatalog]);

  const activeAgentsByProfile = useMemo(() => {
    const map = new Map<string, AgentRecord[]>();
    for (const ag of agents) {
      if (!ag.profileId) continue;
      if (activeProject && ag.projectId !== activeProject.id) continue;
      const list = map.get(ag.profileId) ?? [];
      list.push(ag);
      map.set(ag.profileId, list);
    }
    return map;
  }, [agents, activeProject]);

  const selectedProviderModels = useMemo(() => {
    if (!botProvider) return [];
    return providerRuntimeMap.get(botProvider)?.models ?? [];
  }, [botProvider, providerRuntimeMap]);

  const handleRefresh = async () => {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleCreateBot = async (e: FormEvent) => {
    e.preventDefault();
    if (!botName.trim() || !botRole.trim() || creatingBot) return;
    setCreatingBot(true);
    setStatusNote(null);
    try {
      const parsedTools = botAllowedTools
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await onSendCommand({
        type: "profile.create",
        name: botName.trim(),
        role: botRole.trim(),
        purpose: botPurpose.trim() || undefined,
        description: botPurpose.trim() || `${botRole.trim()} persistent identity`,
        scope: botScope,
        ...(botProvider ? { defaultProvider: botProvider } : {}),
        ...(botModel ? { defaultModel: botModel } : {}),
        ...(botInstanceId ? { providerInstanceId: botInstanceId } : {}),
        ...(botHarness ? { harness: botHarness as ProviderInstanceDriver } : {}),
        ...(botPromptSuffix.trim() ? { systemPromptSuffix: botPromptSuffix.trim() } : {}),
        ...(parsedTools.length > 0 ? { allowedTools: parsedTools } : {}),
      });
      setBotName("");
      setBotRole("Engineer");
      setBotPurpose("");
      setBotScope("peer");
      setBotInstanceId("");
      setBotHarness("");
      setBotPromptSuffix("");
      setBotAllowedTools("");
      setNewBotOpen(false);
      setStatusNote("Persistentes Bot-Profil angelegt.");
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingBot(false);
    }
  };

  const handleCreateCrew = async (e: FormEvent) => {
    e.preventDefault();
    if (!crewName.trim() || creatingCrew) return;
    const members: CrewMemberSpec[] = Object.entries(selectedMembers)
      .filter(([, cfg]) => cfg.enabled)
      .map(([profileId, cfg]) => ({
        profileId,
        ...(cfg.roleLabel.trim() ? { roleLabel: cfg.roleLabel.trim() } : {}),
      }));
    if (members.length === 0) {
      onNotifyError?.("Select at least one bot identity for the crew.");
      return;
    }
    setCreatingCrew(true);
    setStatusNote(null);
    try {
      await onSendCommand({
        type: "crew.create",
        ...(activeProject ? { projectId: activeProject.id } : {}),
        name: crewName.trim(),
        description: crewDesc.trim() || `${members.length}-bot crew`,
        ...(crewLeadProfileId ? { leadProfileId: crewLeadProfileId } : {}),
        members,
        defaultFailurePolicy: crewFailurePolicy,
      });
      setCrewName("");
      setCrewDesc("");
      setCrewLeadProfileId("");
      setSelectedMembers({});
      setNewCrewOpen(false);
      setStatusNote("Persistent crew template created.");
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingCrew(false);
    }
  };

  const handleAssignCrew = async (crew: CrewRecord) => {
    if (!activeProject) {
      onNotifyError?.("Select or create a project first to assign a crew.");
      return;
    }
    const key = `assign:${crew.id}`;
    if (busyKey) return;
    setBusyKey(key);
    setStatusNote(null);
    try {
      const role = assignRoleByCrew[crew.id] ?? "primary";
      const customName = assignNameByCrew[crew.id]?.trim();
      const res = await onSendCommand<{ engagement?: ProjectEngagementRecord }>({
        type: "engagement.assign",
        projectId: activeProject.id,
        crewId: crew.id,
        name: customName || crew.name,
        role,
      });
      setStatusNote(`Assigned "${crew.name}" to ${activeProject.name} with fresh context.`);
      if (res?.engagement) {
        onEngagementAssigned?.(res.engagement);
      }
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleNewContext = async (agent: AgentRecord, profileName: string) => {
    const key = `ctx:${agent.id}`;
    if (busyKey) return;
    setBusyKey(key);
    setStatusNote(null);
    try {
      await onSendCommand({
        type: "bot.new_context",
        agentId: agent.id,
        preserveSummary: true,
        reason: "Manual context reset from Roster & Crews",
      });
      setStatusNote(`Started fresh context for ${profileName} (personal memory preserved).`);
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="w6-studio-view" data-testid="roster-crews-view">
      <div className="w6-studio-header">
        <div>
          <h2 className="w6-studio-title">Roster &amp; Crews</h2>
          <p className="w6-studio-subtitle">
            Persistent bot identities carry their own memory, skills, and evolution across engagements; project assignments always start in fresh context.
          </p>
        </div>
        <div className="w6-studio-header-actions">
          {onRefresh && (
            <button
              type="button"
              className="btn xs ghost"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={12} strokeWidth={1.6} />
              <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="new-bot-toggle-btn"
            className="btn xs"
            onClick={() => setNewBotOpen((v) => !v)}
          >
            <Plus size={12} strokeWidth={1.8} />
            <span>New Bot</span>
            {newBotOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
          </button>
          <button
            type="button"
            data-testid="new-crew-toggle-btn"
            className="btn xs primary"
            onClick={() => setNewCrewOpen((v) => !v)}
          >
            <Users size={12} strokeWidth={1.7} />
            <span>New Crew</span>
          </button>
        </div>
      </div>

      {statusNote && (
        <div className="w6-status-banner" role="status">
          <span>{statusNote}</span>
          <button type="button" className="btn xs ghost" onClick={() => setStatusNote(null)}>
            Schließen
          </button>
        </div>
      )}

      {newBotOpen && (
        <form className="w6-card w6-form-card" onSubmit={(e) => void handleCreateBot(e)}>
          <div className="w6-card-head">
            <span className="w6-card-title">Dauerhafte Bot-Identität anlegen</span>
          </div>
          <div className="w6-form-grid">
            <label className="w6-field">
              <span>Name</span>
              <input
                type="text"
                required
                placeholder="z. B. Atlas Reviewer"
                value={botName}
                onChange={(e) => setBotName(e.target.value)}
              />
            </label>
            <label className="w6-field">
              <span>Rolle</span>
              <input
                type="text"
                required
                placeholder="z. B. Security Auditor"
                value={botRole}
                onChange={(e) => setBotRole(e.target.value)}
              />
            </label>
            <label className="w6-field">
              <span>Bereich</span>
              <select
                value={botScope}
                onChange={(e) => setBotScope(e.target.value as "peer" | "project" | "verifier")}
              >
                <option value="peer">Spezialist (Peer)</option>
                <option value="project">Team-PM (Projekt)</option>
                <option value="verifier">Unabhängiger Prüfer</option>
              </select>
            </label>
            <label className="w6-field">
              <span>Provider-Instanz / Harness</span>
              <select
                value={botInstanceId}
                onChange={(e) => {
                  const id = e.target.value;
                  setBotInstanceId(id);
                  const inst = providerInstances.find((p) => p.id === id);
                  if (inst) {
                    setBotHarness(inst.driver);
                    if (inst.defaultModel) setBotModel(inst.defaultModel);
                  }
                }}
              >
                <option value="">Standard-Routing</option>
                {providerInstances.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.label} ({HARNESS_DRIVER_LABEL[inst.driver] ?? inst.driver})
                  </option>
                ))}
              </select>
            </label>
            <label className="w6-field">
              <span>Anbieter (ACP / CLI / HTTP)</span>
              <select
                value={botProvider}
                onChange={(e) => {
                  const nextProv = e.target.value;
                  setBotProvider(nextProv);
                  const firstModel = providerRuntimeMap.get(nextProv)?.models[0] ?? "";
                  setBotModel(firstModel);
                }}
              >
                <option value="">Projekt / Standard-Routing</option>
                {providers.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} ({p.runtime})
                  </option>
                ))}
              </select>
            </label>
            <label className="w6-field">
              <span>Standardmodell</span>
              <select
                value={botModel}
                disabled={!botProvider}
                onChange={(e) => setBotModel(e.target.value)}
              >
                <option value="">{botProvider ? "Modell wählen…" : "Automatisch"}</option>
                {selectedProviderModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label className="w6-field">
              <span>Tool-Allowlist (kommagetrennt, leer = alle erlaubt)</span>
              <input
                type="text"
                placeholder="z. B. bf_task_complete, bf_bot_memory_read"
                value={botAllowedTools}
                onChange={(e) => setBotAllowedTools(e.target.value)}
              />
            </label>
            <label className="w6-field w6-field-wide">
              <span>Zweck</span>
              <input
                type="text"
                placeholder="Worauf sich dieser Bot spezialisiert und wofür er verantwortlich ist…"
                value={botPurpose}
                onChange={(e) => setBotPurpose(e.target.value)}
              />
            </label>
            <label className="w6-field w6-field-wide">
              <span>System-Prompt-Anhang (Direktiven)</span>
              <textarea
                rows={2}
                placeholder="Optionale dauerhafte Engineering-Direktiven…"
                value={botPromptSuffix}
                onChange={(e) => setBotPromptSuffix(e.target.value)}
              />
            </label>
          </div>
          <div className="w6-form-actions">
            <button type="button" className="btn xs ghost" onClick={() => setNewBotOpen(false)}>
              Abbrechen
            </button>
            <button type="submit" className="btn xs primary" disabled={creatingBot || !botName.trim()}>
              {creatingBot ? "Wird angelegt…" : "Bot anlegen"}
            </button>
          </div>
        </form>
      )}

      {newCrewOpen && (
        <form className="w6-card w6-form-card" onSubmit={(e) => void handleCreateCrew(e)}>
          <div className="w6-card-head">
            <span className="w6-card-title">Create Persistent Crew</span>
          </div>
          <div className="w6-form-grid">
            <label className="w6-field">
              <span>Crew Name</span>
              <input
                type="text"
                required
                placeholder="e.g. Core Build Squad"
                value={crewName}
                onChange={(e) => setCrewName(e.target.value)}
              />
            </label>
            <label className="w6-field">
              <span>Team Lead Profile (optional)</span>
              <select
                value={crewLeadProfileId}
                onChange={(e) => setCrewLeadProfileId(e.target.value)}
              >
                <option value="">Auto-provision Team PM</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.role})
                  </option>
                ))}
              </select>
            </label>
            <label className="w6-field">
              <span>Failure Policy</span>
              <select
                value={crewFailurePolicy}
                onChange={(e) => setCrewFailurePolicy(e.target.value as FailurePolicy)}
              >
                <option value="retry_then_escalate">Retry then escalate</option>
                <option value="degrade_partial">Degrade partial</option>
                <option value="fail_mission">Fail mission</option>
              </select>
            </label>
            <label className="w6-field w6-field-wide">
              <span>Description</span>
              <input
                type="text"
                placeholder="Squad focus and responsibilities..."
                value={crewDesc}
                onChange={(e) => setCrewDesc(e.target.value)}
              />
            </label>
          </div>
          <div className="w6-field">
            <span>Crew Members</span>
            {profiles.length === 0 ? (
              <div className="w6-muted-note">Create at least one bot identity first.</div>
            ) : (
              <div className="w6-member-picker">
                {profiles.map((prof) => {
                  const sel = selectedMembers[prof.id];
                  const enabled = Boolean(sel?.enabled);
                  return (
                    <div key={prof.id} className={`w6-member-pick-row ${enabled ? "is-selected" : ""}`.trim()}>
                      <label className="w6-checkbox-label">
                        <input
                          type="checkbox"
                          checked={enabled}
                          onChange={(e) =>
                            setSelectedMembers((prev) => ({
                              ...prev,
                              [prof.id]: {
                                enabled: e.target.checked,
                                roleLabel: prev[prof.id]?.roleLabel ?? prof.role,
                              },
                            }))
                          }
                        />
                        <span>{prof.name}</span>
                        <span className="w6-pill">{prof.role}</span>
                      </label>
                      {enabled && (
                        <input
                          type="text"
                          className="w6-compact-input"
                          aria-label={`Role label for ${prof.name}`}
                          placeholder="Squad role label"
                          value={sel?.roleLabel ?? ""}
                          onChange={(e) =>
                            setSelectedMembers((prev) => ({
                              ...prev,
                              [prof.id]: { enabled: true, roleLabel: e.target.value },
                            }))
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <div className="w6-form-actions">
            <button type="button" className="btn xs ghost" onClick={() => setNewCrewOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn xs primary" disabled={creatingCrew || !crewName.trim()}>
              {creatingCrew ? "Creating…" : "Create Crew"}
            </button>
          </div>
        </form>
      )}

      {/* Persistent Bot Identities */}
      <section className="w6-section">
        <div className="w6-section-head">
          <div className="w6-section-title-wrap">
            <Bot size={14} strokeWidth={1.7} />
            <h3 className="w6-section-title">Persistent Bot Identities</h3>
            <span className="w6-count-pill">{profiles.length}</span>
          </div>
        </div>

        {profiles.length === 0 ? (
          <div className="w6-empty-box">
            No persistent bot profiles yet. Click <strong>+ New Bot</strong> to create a reusable bot identity with its own memory and evolution history.
          </div>
        ) : (
          <div className="w6-grid">
            {profiles.map((profile) => {
              const linkedAgents = activeAgentsByProfile.get(profile.id) ?? [];
              const primaryLinked = linkedAgents[0] ?? null;
              const runtime = profile.defaultProvider
                ? providerRuntimeMap.get(profile.defaultProvider)?.runtime
                : undefined;
              const boundSkills = profile.boundSkillIds ?? [];

              return (
                <article key={profile.id} className="w6-card w6-profile-card" data-testid={`profile-card-${profile.id}`}>
                  <div className="w6-card-head">
                    <div className="w6-card-title-group">
                      <span className="w6-card-title">{profile.name}</span>
                      <span className="w6-pill">{profile.role}</span>
                      <span className="w6-pill is-subtle">{profile.scope}</span>
                    </div>
                    <div className="w6-card-actions">
                      {primaryLinked && (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={busyKey === `ctx:${primaryLinked.id}`}
                          onClick={() => void handleNewContext(primaryLinked, profile.name)}
                          title="Start fresh context window while preserving BOT_MEMORY.md"
                        >
                          <RotateCcw size={11} strokeWidth={1.7} />
                          <span>{busyKey === `ctx:${primaryLinked.id}` ? "Resetting…" : "New Context"}</span>
                        </button>
                      )}
                      {onInspectProfile && (
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => onInspectProfile(profile, primaryLinked)}
                        >
                          <span>Profil &amp; Werkzeuge</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="w6-card-desc">
                    {profile.purpose?.trim() || profile.description?.trim() || "Keine Beschreibung hinterlegt."}
                  </p>

                  <div className="w6-meta-row">
                    <span className="w6-mono-meta">
                      {profile.providerInstanceId
                        ? providerInstances.find((i) => i.id === profile.providerInstanceId)?.label ??
                          profile.providerInstanceId
                        : profile.defaultProvider && profile.defaultModel
                          ? `${profile.defaultProvider}/${profile.defaultModel}`
                          : "Standard-Routing"}
                      {profile.harness ? ` · ${profile.harness}` : runtime ? ` · ${runtime}` : ""}
                    </span>
                    {(profile.boundMcpServerIds?.length ?? 0) > 0 && (
                      <span
                        className="w6-pill is-subtle"
                        title={(profile.boundMcpServerIds ?? [])
                          .map((id) => mcpServers.find((s) => s.id === id)?.name ?? id)
                          .join(", ")}
                      >
                        <Plug size={10} strokeWidth={1.7} />
                        <span>{profile.boundMcpServerIds?.length} MCP</span>
                      </span>
                    )}
                    {profile.allowedTools && profile.allowedTools.length > 0 && (
                      <span className="w6-pill is-subtle" title={profile.allowedTools.join(", ")}>
                        <Wrench size={10} strokeWidth={1.7} />
                        <span>{profile.allowedTools.length} Tools</span>
                      </span>
                    )}
                    {(profile.disabledSkills?.length ?? 0) > 0 && (
                      <span className="w6-pill is-subtle">
                        {profile.disabledSkills?.length} Skills aus
                      </span>
                    )}
                  </div>

                  <div className="w6-stats-strip">
                    <span>
                      <strong>{profile.tasksCompleted ?? 0}</strong> tasks
                    </span>
                    <span>·</span>
                    <span>
                      <strong>{profile.evolutionCount ?? 0}</strong> evolutions
                    </span>
                    <span>·</span>
                    <span>
                      <strong>{boundSkills.length}</strong> skills
                    </span>
                    {linkedAgents.length > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          <strong>{linkedAgents.length}</strong> active
                        </span>
                      </>
                    )}
                  </div>

                  {boundSkills.length > 0 && (
                    <div className="w6-chip-row">
                      {boundSkills.slice(0, 4).map((sid) => (
                        <span key={sid} className="w6-pill is-subtle">
                          {skillNameById.get(sid) ?? sid}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Persistent Bot Teams (Crews) */}
      <section className="w6-section">
        <div className="w6-section-head">
          <div className="w6-section-title-wrap">
            <Layers size={14} strokeWidth={1.7} />
            <h3 className="w6-section-title">Persistent Bot Teams (Crews)</h3>
            <span className="w6-count-pill">{crews.length}</span>
          </div>
        </div>

        {crews.length === 0 ? (
          <div className="w6-empty-box">
            No persistent crews yet. Click <strong>New Crew</strong> to compose a reusable PM + specialist squad.
          </div>
        ) : (
          <div className="w6-grid">
            {crews.map((crew) => {
              const leadProf = crew.leadProfileId ? profileById.get(crew.leadProfileId) : null;
              const assignRole = assignRoleByCrew[crew.id] ?? "primary";
              const assignBusy = busyKey === `assign:${crew.id}`;

              return (
                <article key={crew.id} className="w6-card w6-crew-card" data-testid={`crew-card-${crew.id}`}>
                  <div className="w6-card-head">
                    <div className="w6-card-title-group">
                      <span className="w6-card-title">{crew.name}</span>
                      <span className="w6-pill is-subtle">{crew.members.length} members</span>
                    </div>
                    <span className="w6-mono-meta">{crew.defaultFailurePolicy}</span>
                  </div>

                  {crew.description && <p className="w6-card-desc">{crew.description}</p>}

                  <div className="w6-chip-row">
                    {leadProf && (
                      <span className="w6-pill">
                        <Shield size={10} strokeWidth={1.7} />
                        <span>PM: {leadProf.name}</span>
                      </span>
                    )}
                    {crew.members.map((m, idx) => {
                      const prof = profileById.get(m.profileId);
                      return (
                        <span key={`${m.profileId}-${idx}`} className="w6-pill is-subtle">
                          {m.roleLabel || prof?.name || m.profileId}
                          {m.count && m.count > 1 ? ` ×${m.count}` : ""}
                        </span>
                      );
                    })}
                  </div>

                  <div className="w6-crew-assign-row">
                    <input
                      type="text"
                      className="w6-compact-input"
                      placeholder={crew.name}
                      aria-label={`Engagement name for ${crew.name}`}
                      value={assignNameByCrew[crew.id] ?? ""}
                      onChange={(e) =>
                        setAssignNameByCrew((prev) => ({ ...prev, [crew.id]: e.target.value }))
                      }
                    />
                    <select
                      className="todo-board-select"
                      aria-label={`Engagement role for ${crew.name}`}
                      value={assignRole}
                      onChange={(e) =>
                        setAssignRoleByCrew((prev) => ({
                          ...prev,
                          [crew.id]: e.target.value as "primary" | "reviewer" | "parallel",
                        }))
                      }
                    >
                      <option value="primary">primary</option>
                      <option value="reviewer">reviewer</option>
                      <option value="parallel">parallel</option>
                    </select>
                    <button
                      type="button"
                      data-testid={`assign-crew-${crew.id}`}
                      className="btn xs primary"
                      disabled={!activeProject || assignBusy}
                      onClick={() => void handleAssignCrew(crew)}
                      title={
                        activeProject
                          ? `Assign ${crew.name} to ${activeProject.name} with fresh context`
                          : "Select an active project first"
                      }
                    >
                      <span>{assignBusy ? "Assigning…" : "Assign to Project (Fresh Context)"}</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
