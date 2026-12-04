import type {
  HubConfig,
  McpServerConfigRecord,
  ProjectRecord,
  ProviderConfig,
  ProviderInstanceConfig,
  RouteTarget,
} from "@bot-factory/shared";
import {
  CheckCircle2,
  Cpu,
  KeyRound,
  Layers,
  Moon,
  Plug,
  Plus,
  RefreshCw,
  Route,
  Server,
  Shield,
  Sliders,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState, type JSX } from "react";
import type { ThemeMode } from "../appUtils";

const LazyProviderInstancesPanel = lazy(() =>
  import("./ProviderInstancesPanel").then((m) => ({ default: m.ProviderInstancesPanel })),
);
const LazyMcpPluginsPanel = lazy(() =>
  import("./McpPluginsPanel").then((m) => ({ default: m.McpPluginsPanel })),
);
import type {
  McpServerTestResponse,
  McpServerUpsertInput,
  ProviderInstanceTestResponse,
  ProviderInstanceUpsertInput,
  ProviderSummary,
  RpcCommandInput,
} from "../client/useBotFactory";
import { BotThinkingOrb } from "../components/BotThinkingOrb";
import { ModalDialog } from "../components/ModalDialog";

export interface SettingsViewProps {
  open: boolean;
  onClose: () => void;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  config: HubConfig | null;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  providers: ProviderSummary[];
  secretsPresence: Array<{ key: string; present: boolean; source: string }>;
  onRefresh: () => Promise<void>;
  onSaveSecret: (key: string, value: string) => Promise<void>;
  onDeleteSecret: (key: string) => Promise<void>;
  onTestProvider: (provider: string) => Promise<{ ok: boolean; detail: string }>;
  onSendCommand: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  // Wave 6 wired BYOS Provider Instances & MCP Plugins (for Wave 7B UI integration)
  providerInstances?: ProviderInstanceConfig[];
  mcpServers?: McpServerConfigRecord[];
  onRefreshProviderInstances?: () => Promise<ProviderInstanceConfig[]>;
  onUpsertProviderInstance?: (input: ProviderInstanceUpsertInput) => Promise<{ instance: ProviderInstanceConfig }>;
  onDeleteProviderInstance?: (id: string) => Promise<{ id: string; deleted: boolean }>;
  onTestProviderInstance?: (id: string) => Promise<ProviderInstanceTestResponse>;
  onRefreshMcpServers?: () => Promise<McpServerConfigRecord[]>;
  onUpsertMcpServer?: (input: McpServerUpsertInput) => Promise<{ server: McpServerConfigRecord }>;
  onDeleteMcpServer?: (id: string) => Promise<{ id: string; deleted: boolean }>;
  onTestMcpServer?: (id: string) => Promise<McpServerTestResponse>;
}

type SettingsTab = "providers" | "instances" | "mcp" | "secrets" | "routing" | "guardrails";

const STANDARD_INTENTS = [
  "meta_orchestrator",
  "project_manager",
  "coding_deep",
  "coding_parallel",
  "multimodal_review",
  "vision_fix",
  "sidekick",
  "memory_dreaming",
  "verifier_default",
];

const SECRET_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export function SettingsView({
  open,
  onClose,
  theme,
  onChangeTheme,
  config,
  projects,
  activeProject,
  providers,
  secretsPresence,
  onRefresh,
  onSaveSecret,
  onDeleteSecret,
  onTestProvider,
  onSendCommand,
  providerInstances = [],
  mcpServers = [],
  onRefreshProviderInstances,
  onUpsertProviderInstance,
  onDeleteProviderInstance,
  onTestProviderInstance,
  onRefreshMcpServers,
  onUpsertMcpServer,
  onDeleteMcpServer,
  onTestMcpServer,
}: SettingsViewProps): JSX.Element | null {
  const [tab, setTab] = useState<SettingsTab>("providers");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Provider testing & config patching
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>({});
  const [testingProvider, setTestingProvider] = useState<string | null>(null);
  const [showAddProvider, setShowAddProvider] = useState(false);
  const [newProvId, setNewProvId] = useState("");
  const [newProvRuntime, setNewProvRuntime] = useState<"native_http" | "acp_stdio" | "cli_stream">("native_http");
  const [newProvProtocol, setNewProvProtocol] = useState<"openai_compatible" | "google_gemini" | "anthropic">(
    "openai_compatible",
  );
  const [newProvAdapter, setNewProvAdapter] = useState<"claude" | "codex">("claude");
  const [newProvBaseUrl, setNewProvBaseUrl] = useState("https://api.openai.com/v1");
  const [newProvCommand, setNewProvCommand] = useState("");
  const [newProvApiKeyEnv, setNewProvApiKeyEnv] = useState("");
  const [newProvModelId, setNewProvModelId] = useState("");
  const [patchJson, setPatchJson] = useState("");

  // Write-only API keys
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [customSecretKey, setCustomSecretKey] = useState("");
  const [customSecretValue, setCustomSecretValue] = useState("");
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  // Project routing & checks
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [draftOverrides, setDraftOverrides] = useState<Record<string, RouteTarget | null>>({});

  // Guardrails
  const [maxConcurrentBots, setMaxConcurrentBots] = useState(4);
  const [maxTaskAutoRetries, setMaxTaskAutoRetries] = useState(2);
  const [maxSubagentsPerBot, setMaxSubagentsPerBot] = useState(3);
  const [maxDebateRounds, setMaxDebateRounds] = useState(3);
  const [maxAnnotationRetries, setMaxAnnotationRetries] = useState(2);
  const [crossFamilyVerification, setCrossFamilyVerification] = useState(true);

  useEffect(() => {
    if (!open) {
      setSecretInputs({});
      setCustomSecretKey("");
      setCustomSecretValue("");
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    setConfirmDeleteKey(null);
    void Promise.allSettled([
      onRefresh(),
      ...(onRefreshProviderInstances ? [onRefreshProviderInstances()] : []),
      ...(onRefreshMcpServers ? [onRefreshMcpServers()] : []),
    ]).then(([cfgRes]) => {
      if (cfgRes?.status === "rejected") {
        setErrorMsg(cfgRes.reason instanceof Error ? cfgRes.reason.message : String(cfgRes.reason));
      }
    });
  }, [open, onRefresh, onRefreshProviderInstances, onRefreshMcpServers]);

  const requestClose = () => {
    if (!busy) onClose();
  };

  useEffect(() => {
    if (!config) return;
    setMaxConcurrentBots(config.guardrails.maxConcurrentBotsPerProject);
    setMaxTaskAutoRetries(config.guardrails.maxTaskAutoRetries);
    setMaxSubagentsPerBot(config.guardrails.maxSubagentsPerBot);
    setMaxDebateRounds(config.guardrails.maxDebateRounds);
    setMaxAnnotationRetries(config.guardrails.maxAnnotationFixRetries);
    setCrossFamilyVerification(config.routing.crossFamilyVerification);
  }, [config]);

  useEffect(() => {
    const nextId = activeProject?.id ?? projects[0]?.id ?? "";
    setSelectedProjectId((prev) => (prev && projects.some((p) => p.id === prev) ? prev : nextId));
  }, [activeProject?.id, projects]);

  const targetProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? activeProject ?? projects[0] ?? null,
    [projects, selectedProjectId, activeProject],
  );

  const targetProjectId = targetProject?.id ?? null;

  useEffect(() => {
    void targetProjectId;
    setDraftOverrides({});
  }, [targetProjectId]);

  const providerList = useMemo<Array<{ name: string; cfg: ProviderConfig | null; models: string[]; runtime: string }>>(
    () => {
      if (config) {
        return Object.entries(config.providers).map(([name, cfg]) => ({
          name,
          cfg,
          models: Object.keys(cfg.models),
          runtime: cfg.runtime,
        }));
      }
      return providers.map((p) => ({
        name: p.name,
        cfg: null,
        models: p.models,
        runtime: p.runtime,
      }));
    },
    [config, providers],
  );

  const allSecretEntries = useMemo(() => {
    const map = new Map<string, { key: string; present: boolean; source: string }>();
    for (const s of secretsPresence) {
      map.set(s.key, s);
    }
    if (config) {
      for (const p of Object.values(config.providers)) {
        if (p.apiKeyEnv && !map.has(p.apiKeyEnv)) {
          map.set(p.apiKeyEnv, { key: p.apiKeyEnv, present: false, source: "none" });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
  }, [secretsPresence, config]);

  const intentNames = useMemo(() => {
    const set = new Set(STANDARD_INTENTS);
    if (config) {
      for (const k of Object.keys(config.routing.defaultsByIntent)) set.add(k);
    }
    if (targetProject) {
      for (const k of Object.keys(targetProject.routingOverrides)) set.add(k);
    }
    return Array.from(set);
  }, [config, targetProject]);

  const runSafe = async (fn: () => Promise<void>, successNotice?: string) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await fn();
      if (successNotice) setStatusMsg(successNotice);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (providerName: string) => {
    setTestingProvider(providerName);
    setErrorMsg(null);
    try {
      const res = await onTestProvider(providerName);
      setTestResults((prev) => ({ ...prev, [providerName]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [providerName]: { ok: false, detail: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setTestingProvider(null);
    }
  };

  const handleAddProvider = async () => {
    const id = newProvId.trim();
    const modelId = newProvModelId.trim();
    if (!id || !modelId) {
      setErrorMsg("Anbieter-ID und Start-Modell-ID sind erforderlich.");
      return;
    }
    const providerEntry: Record<string, unknown> = {
      runtime: newProvRuntime,
      models: {
        [modelId]: {
          id: modelId,
          capabilities: ["reasoning", "coding"],
          tier: "balanced",
        },
      },
    };
    if (newProvRuntime === "native_http") {
      providerEntry.protocol = newProvProtocol;
      providerEntry.baseUrl = newProvBaseUrl.trim();
      if (newProvApiKeyEnv.trim()) {
        providerEntry.apiKeyEnv = newProvApiKeyEnv.trim();
      }
    } else {
      providerEntry.command = newProvCommand.trim();
      if (newProvRuntime === "cli_stream") {
        providerEntry.adapter = newProvAdapter;
      }
    }
    await runSafe(async () => {
      await onSendCommand({
        type: "config.update",
        patchJson: JSON.stringify({ providers: { [id]: providerEntry } }),
      });
      await onRefresh();
      setShowAddProvider(false);
      setNewProvId("");
      setNewProvModelId("");
      setNewProvCommand("");
      setNewProvApiKeyEnv("");
    }, `Anbieter "${id}" gespeichert und aktiv.`);
  };

  const handleApplyPatch = async () => {
    const raw = patchJson.trim();
    if (!raw) return;
    await runSafe(async () => {
      JSON.parse(raw);
      await onSendCommand({ type: "config.update", patchJson: raw });
      await onRefresh();
      setPatchJson("");
    }, "Konfigurations-Patch angewendet und aktiv.");
  };

  const handleSaveGuardrails = async () => {
    await runSafe(async () => {
      await onSendCommand({
        type: "config.update",
        patchJson: JSON.stringify({
          routing: { crossFamilyVerification },
          guardrails: {
            maxConcurrentBotsPerProject: Math.max(1, Math.trunc(maxConcurrentBots)),
            maxTaskAutoRetries: Math.max(0, Math.min(5, Math.trunc(maxTaskAutoRetries))),
            maxSubagentsPerBot: Math.max(1, Math.min(6, Math.trunc(maxSubagentsPerBot))),
            maxDebateRounds: Math.max(1, Math.min(10, Math.trunc(maxDebateRounds))),
            maxAnnotationFixRetries: Math.max(1, Math.min(5, Math.trunc(maxAnnotationRetries))),
          },
        }),
      });
      await onRefresh();
    }, "Leitplanken und Prüfregeln aktualisiert.");
  };

  return (
    <ModalDialog
      open={open}
      onClose={requestClose}
      titleId="settings-modal-title"
      className="wide settings-modal"
      closeOnBackdrop={!busy}
    >
        <div
          className="modal-header settings-header"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "var(--hairline)",
            background: "var(--bg-surface)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <Sliders size={16} strokeWidth={1.6} color="var(--ink-secondary)" />
            <div>
              <h2
                id="settings-modal-title"
                style={{ margin: 0, fontSize: "var(--text-base)", fontWeight: 600, color: "var(--ink-primary)" }}
              >
                Einstellungen &amp; Anbieter
              </h2>
              <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-muted)" }}>
                Anbieter, API-Schlüssel, Projekt-Routing und Schutz-Leitplanken
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={() =>
                void runSafe(async () => {
                  await onRefresh();
                  if (onRefreshProviderInstances) await onRefreshProviderInstances();
                  if (onRefreshMcpServers) await onRefreshMcpServers();
                }, "Konfiguration aktualisiert.")
              }
              title="Aktive Konfiguration und Schlüsselstatus neu laden"
            >
              <RefreshCw size={12} strokeWidth={1.6} />
              <span>Aktualisieren</span>
            </button>
            <button
              type="button"
              className="btn xs ghost"
              onClick={requestClose}
              disabled={busy}
              aria-label="Einstellungen schließen"
            >
              <X size={14} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        <div className="settings-tabs-bar">
          <div className="subview-tabs">
            <button
              type="button"
              className={`subview-tab ${tab === "providers" ? "active" : ""}`}
              onClick={() => setTab("providers")}
            >
              <Server size={12} strokeWidth={1.6} />
              <span>Anbieter ({providerList.length})</span>
            </button>
            <button
              type="button"
              className={`subview-tab ${tab === "instances" ? "active" : ""}`}
              onClick={() => setTab("instances")}
              data-testid="settings-tab-instances"
            >
              <Layers size={12} strokeWidth={1.6} />
              <span>Provider-Instanzen ({providerInstances.length})</span>
            </button>
            <button
              type="button"
              className={`subview-tab ${tab === "mcp" ? "active" : ""}`}
              onClick={() => setTab("mcp")}
              data-testid="settings-tab-mcp"
            >
              <Plug size={12} strokeWidth={1.6} />
              <span>MCP-Plugins ({mcpServers.length})</span>
            </button>
            <button
              type="button"
              className={`subview-tab ${tab === "secrets" ? "active" : ""}`}
              onClick={() => setTab("secrets")}
            >
              <KeyRound size={12} strokeWidth={1.6} />
              <span>API-Schlüssel ({allSecretEntries.filter((s) => s.present).length}/{allSecretEntries.length})</span>
            </button>
            <button
              type="button"
              className={`subview-tab ${tab === "routing" ? "active" : ""}`}
              onClick={() => setTab("routing")}
            >
              <Route size={12} strokeWidth={1.6} />
              <span>Routing &amp; Prüfungen</span>
            </button>
            <button
              type="button"
              className={`subview-tab ${tab === "guardrails" ? "active" : ""}`}
              onClick={() => setTab("guardrails")}
            >
              <Shield size={12} strokeWidth={1.6} />
              <span>Leitplanken</span>
            </button>
          </div>

          <div className="settings-tabs-meta" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div className="subview-tabs">
              <button
                type="button"
                className={`subview-tab ${theme === "vanta" ? "active" : ""}`}
                aria-pressed={theme === "vanta"}
                onClick={() => onChangeTheme("vanta")}
                title="Dunkles Erscheinungsbild"
              >
                <Moon size={12} strokeWidth={1.6} />
                <span>Dunkel</span>
              </button>
              <button
                type="button"
                className={`subview-tab ${theme === "light" ? "active" : ""}`}
                aria-pressed={theme === "light"}
                onClick={() => onChangeTheme("light")}
                title="Helles Erscheinungsbild"
              >
                <Sun size={12} strokeWidth={1.6} />
                <span>Hell</span>
              </button>
            </div>
            {config && (
              <span className="mono-tag">
                {config.hub.host}:{config.hub.port} · {config.routing.policy}
              </span>
            )}
          </div>
        </div>

        <div
          className="modal-body settings-body"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: 16,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          {errorMsg && (
            <div className="inline-error" role="alert">
              <span>{errorMsg}</span>
              <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
                Schließen
              </button>
            </div>
          )}

          {statusMsg && (
            <div
              className="pill success"
              style={{ padding: "7px 11px", borderRadius: "var(--radius-sm)", justifyContent: "space-between" }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <CheckCircle2 size={13} strokeWidth={1.6} />
                <span>{statusMsg}</span>
              </span>
            </div>
          )}

          {tab === "instances" && (
            <Suspense fallback={<div className="task-card">Lade Provider-Instanzen…</div>}>
              <LazyProviderInstancesPanel
                instances={providerInstances}
                busy={busy}
                onRunSafe={runSafe}
                onUpsertInstance={onUpsertProviderInstance}
                onDeleteInstance={onDeleteProviderInstance}
                onTestInstance={onTestProviderInstance}
              />
            </Suspense>
          )}

          {tab === "mcp" && (
            <Suspense fallback={<div className="task-card">Lade MCP-Plugins…</div>}>
              <LazyMcpPluginsPanel
                servers={mcpServers}
                busy={busy}
                onRunSafe={runSafe}
                onUpsertServer={onUpsertMcpServer}
                onDeleteServer={onDeleteMcpServer}
                onTestServer={onTestMcpServer}
              />
            </Suspense>
          )}

          {tab === "providers" && (
            <div className="settings-section" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div className="section-eyebrow" style={{ padding: 0 }}>
                  Konfigurierte BYOS-Laufzeiten &amp; Modelle
                </div>
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={busy}
                  onClick={() => setShowAddProvider((v) => !v)}
                >
                  <Plus size={12} strokeWidth={1.6} />
                  <span>{showAddProvider ? "Formular ausblenden" : "Anbieter hinzufügen"}</span>
                </button>
              </div>

              {showAddProvider && (
                <div className="task-card" style={{ background: "var(--bg-surface)", gap: 10 }}>
                  <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
                    Anbieter hinzufügen oder aktualisieren
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                    <input
                      className="field-input"
                      aria-label="Anbieter-ID"
                      placeholder="Anbieter-ID (z. B. openai-custom)"
                      value={newProvId}
                      disabled={busy}
                      onChange={(e) => setNewProvId(e.target.value)}
                    />
                    <select
                      className="field-input"
                      aria-label="Laufzeitumgebung"
                      value={newProvRuntime}
                      disabled={busy}
                      onChange={(e) =>
                        setNewProvRuntime(e.target.value as "native_http" | "acp_stdio" | "cli_stream")
                      }
                    >
                      <option value="native_http">native_http</option>
                      <option value="acp_stdio">acp_stdio</option>
                      <option value="cli_stream">cli_stream</option>
                    </select>
                    <input
                      className="field-input"
                      aria-label="Start-Modell-ID"
                      placeholder="Start-Modell-ID (z. B. gpt-5)"
                      value={newProvModelId}
                      disabled={busy}
                      onChange={(e) => setNewProvModelId(e.target.value)}
                    />
                  </div>

                  {newProvRuntime === "native_http" ? (
                    <div style={{ display: "grid", gridTemplateColumns: "0.9fr 1.3fr 0.8fr", gap: 8 }}>
                      <select
                        className="field-input"
                        aria-label="Protokoll"
                        value={newProvProtocol}
                        disabled={busy}
                        onChange={(e) =>
                          setNewProvProtocol(
                            e.target.value as "openai_compatible" | "google_gemini" | "anthropic",
                          )
                        }
                      >
                        <option value="openai_compatible">openai_compatible</option>
                        <option value="google_gemini">google_gemini</option>
                        <option value="anthropic">anthropic</option>
                      </select>
                      <input
                        className="field-input"
                        aria-label="Basis-URL"
                        placeholder="https://api.example.com/v1"
                        value={newProvBaseUrl}
                        disabled={busy}
                        onChange={(e) => setNewProvBaseUrl(e.target.value)}
                      />
                      <input
                        className="field-input"
                        aria-label="ENV-Schlüsselname"
                        style={{ fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)" }}
                        placeholder="ENV-Schlüssel (optional)"
                        value={newProvApiKeyEnv}
                        disabled={busy}
                        onChange={(e) => setNewProvApiKeyEnv(e.target.value.toUpperCase())}
                      />
                    </div>
                  ) : (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <input
                        className="field-input"
                        aria-label="CLI-Programm"
                        placeholder="CLI-Befehl (z. B. claude oder devin)"
                        value={newProvCommand}
                        disabled={busy}
                        onChange={(e) => setNewProvCommand(e.target.value)}
                      />
                      {newProvRuntime === "cli_stream" && (
                        <select
                          className="field-input"
                          aria-label="CLI-Adapter"
                          value={newProvAdapter}
                          disabled={busy}
                          onChange={(e) => setNewProvAdapter(e.target.value as "claude" | "codex")}
                        >
                          <option value="claude">claude</option>
                          <option value="codex">codex</option>
                        </select>
                      )}
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                    <button type="button" className="btn xs" onClick={() => setShowAddProvider(false)} disabled={busy}>
                      Abbrechen
                    </button>
                    <button type="button" className="btn xs primary" onClick={() => void handleAddProvider()} disabled={busy}>
                      Anbieter speichern
                    </button>
                  </div>
                </div>
              )}

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {providerList.map((prov) => {
                  const secretStatus = prov.cfg?.apiKeyEnv
                    ? allSecretEntries.find((s) => s.key === prov.cfg?.apiKeyEnv)
                    : null;
                  const testResult = testResults[prov.name];
                  const isTesting = testingProvider === prov.name;
                  return (
                    <div key={prov.name} className="task-card" style={{ gap: 7 }}>
                      <div className="settings-provider-head">
                        <div className="settings-provider-id">
                          <Cpu size={14} strokeWidth={1.6} color="var(--ink-secondary)" style={{ flexShrink: 0 }} />
                          <span className="settings-provider-name">
                            {prov.name}
                          </span>
                          <span className="mono-tag">{prov.runtime}</span>
                          {prov.cfg?.protocol && <span className="mono-tag">{prov.cfg.protocol}</span>}
                          {prov.cfg?.adapter && <span className="mono-tag">{prov.cfg.adapter}</span>}
                        </div>

                        <div className="settings-provider-actions">
                          {prov.cfg?.apiKeyEnv && (
                            <span
                              className={`pill ${secretStatus?.present ? "success" : "warning"}`}
                              style={{ whiteSpace: "nowrap" }}
                            >
                              {prov.cfg.apiKeyEnv}: {secretStatus?.present ? "Konfiguriert" : "Fehlt"}
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn xs"
                            disabled={isTesting}
                            onClick={() => void handleTest(prov.name)}
                          >
                            {isTesting ? (
                              <>
                                <BotThinkingOrb activity="connecting" size={20} shell={false} />
                                <span>Prüfe…</span>
                              </>
                            ) : (
                              <span>Verbindung testen</span>
                            )}
                          </button>
                        </div>
                      </div>

                      <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-muted)", fontFamily: "var(--font-mono)" }}>
                        {prov.cfg?.baseUrl ??
                          (prov.cfg?.command ? `${prov.cfg.command} ${(prov.cfg.args ?? []).join(" ")}` : "Konfiguriert")}
                      </div>

                      <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                        {prov.models.map((m) => (
                          <span key={m} className="mono-tag">
                            {m}
                          </span>
                        ))}
                      </div>

                      {testResult && (
                        <div
                          className={`pill ${testResult.ok ? "success" : "danger"}`}
                          style={{
                            borderRadius: "var(--radius-sm)",
                            padding: "5px 9px",
                            whiteSpace: "normal",
                            lineHeight: 1.4,
                          }}
                        >
                          {testResult.ok ? "OK" : "Fehler"} · {testResult.detail}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="task-card" style={{ gap: 8 }}>
                <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
                  Erweiterter Konfigurations-Patch (<code>config.update</code>)
                </div>
                <textarea
                  className="field-textarea mono"
                  aria-label="JSON-Patch für Konfiguration"
                  rows={4}
                  placeholder='{"routing":{"policy":"task_adaptive"}}'
                  value={patchJson}
                  disabled={busy}
                  onChange={(e) => setPatchJson(e.target.value)}
                />
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: "var(--text-2xs)", color: "var(--ink-muted)" }}>
                    Klartext-Secrets und geschützte <code>hub.*</code>-Pfade werden vom Daemon abgelehnt.
                  </span>
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={busy || !patchJson.trim()}
                    onClick={() => void handleApplyPatch()}
                  >
                    Konfiguration anwenden
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === "secrets" && (
            <div className="settings-section" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div
                style={{
                  padding: "9px 11px",
                  borderRadius: "var(--radius-md)",
                  border: "var(--hairline)",
                  background: "var(--bg-surface)",
                  fontSize: "var(--text-xs)",
                  color: "var(--ink-secondary)",
                  lineHeight: 1.45,
                }}
              >
                API-Schlüssel sind <b>nur schreibbar (write-only)</b>. Vorhandene Werte aus <code>secrets.env</code>{" "}
                oder Umgebungsvariablen werden niemals zurück in den Browser übertragen.
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {allSecretEntries.map((entry) => {
                  const draft = secretInputs[entry.key] ?? "";
                  return (
                    <div key={entry.key} className="task-card" style={{ gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", fontWeight: 600 }}>
                            {entry.key}
                          </span>
                          <span className={`pill ${entry.present ? "success" : "warning"}`}>
                            {entry.present ? "Konfiguriert" : "Fehlt"}
                          </span>
                          {entry.present && entry.source !== "none" && (
                            <span className="mono-tag">{entry.source}</span>
                          )}
                        </div>
                        {entry.present &&
                          (confirmDeleteKey === entry.key ? (
                            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                              <button
                                type="button"
                                className="btn xs danger"
                                disabled={busy}
                                onClick={() =>
                                  void runSafe(async () => {
                                    await onDeleteSecret(entry.key);
                                    setConfirmDeleteKey(null);
                                    await onRefresh();
                                  }, `${entry.key} aus secrets.env entfernt.`)
                                }
                              >
                                <Trash2 size={11} strokeWidth={1.6} />
                                <span>Löschen bestätigen</span>
                              </button>
                              <button
                                type="button"
                                className="btn xs"
                                disabled={busy}
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                Abbrechen
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn xs danger"
                              disabled={busy}
                              onClick={() => setConfirmDeleteKey(entry.key)}
                            >
                              <Trash2 size={11} strokeWidth={1.6} />
                              <span>Löschen</span>
                            </button>
                          ))}
                      </div>

                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          type="password"
                          autoComplete="new-password"
                          className="field-input"
                          aria-label={`Neuer Wert für ${entry.key}`}
                          placeholder={`Neuen Wert für ${entry.key} eingeben (write-only)`}
                          value={draft}
                          disabled={busy}
                          onChange={(e) => setSecretInputs((prev) => ({ ...prev, [entry.key]: e.target.value }))}
                        />
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busy || !draft.trim()}
                          onClick={() =>
                            void runSafe(async () => {
                              await onSaveSecret(entry.key, draft.trim());
                              setSecretInputs((prev) => ({ ...prev, [entry.key]: "" }));
                              await onRefresh();
                            }, `${entry.key} gespeichert.`)
                          }
                        >
                          Schlüssel speichern
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="task-card" style={{ gap: 8 }}>
                <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
                  Eigenen API-Schlüssel hinzufügen
                </div>
                <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-muted)", lineHeight: 1.45 }}>
                  Großbuchstaben, Ziffern und Unterstriche — z. B. <code>MY_PROVIDER_API_KEY</code>
                </div>
                {customSecretKey.trim() && !SECRET_KEY_RE.test(customSecretKey.trim()) && (
                  <div role="alert" style={{ fontSize: "var(--text-2xs)", color: "var(--status-danger-ink)" }}>
                    Ungültiges Schlüsselformat — bitte mit Buchstabe beginnen, nur Großbuchstaben/Ziffern/Unterstriche (2–64 Zeichen).
                  </div>
                )}
                <div style={{ display: "grid", gridTemplateColumns: "0.9fr 1.4fr auto", gap: 6 }}>
                  <input
                    className="field-input"
                    style={{ fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)" }}
                    placeholder="CUSTOM_API_KEY"
                    aria-label="Name des benutzerdefinierten Schlüssels"
                    aria-invalid={customSecretKey.trim() ? !SECRET_KEY_RE.test(customSecretKey.trim()) : undefined}
                    value={customSecretKey}
                    disabled={busy}
                    onChange={(e) => setCustomSecretKey(e.target.value.toUpperCase())}
                  />
                  <input
                    type="password"
                    autoComplete="new-password"
                    className="field-input"
                    aria-label="Geheimer Schlüsselwert"
                    placeholder="Geheimer Wert (write-only)"
                    value={customSecretValue}
                    disabled={busy}
                    onChange={(e) => setCustomSecretValue(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={
                      busy || !SECRET_KEY_RE.test(customSecretKey.trim()) || !customSecretValue.trim()
                    }
                    onClick={() =>
                      void runSafe(async () => {
                        const k = customSecretKey.trim();
                        await onSaveSecret(k, customSecretValue.trim());
                        setCustomSecretKey("");
                        setCustomSecretValue("");
                        await onRefresh();
                      }, "Schlüssel gespeichert.")
                    }
                  >
                    Speichern
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === "routing" && (
            <div className="settings-section" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {projects.length === 0 ? (
                <div className="task-card" style={{ fontSize: "var(--text-xs)", color: "var(--ink-muted)" }}>
                  Lege zuerst ein Projekt an, um Routing-Overrides und Prüfkommandos einzurichten.
                </div>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-secondary)" }}>
                        Projekt:
                      </span>
                      <select
                        className="field-input"
                        style={{ width: 240 }}
                        value={targetProject?.id ?? ""}
                        onChange={(e) => setSelectedProjectId(e.target.value)}
                      >
                        {projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.slug})
                          </option>
                        ))}
                      </select>
                    </label>

                    {targetProject && (
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span className="mono-tag">Status: {targetProject.status}</span>
                        {targetProject.status !== "archived" ? (
                          <button
                            type="button"
                            className="btn xs"
                            disabled={busy}
                            onClick={() =>
                              void runSafe(async () => {
                                await onSendCommand({
                                  type: "project.archive",
                                  projectId: targetProject.id,
                                  status: "archived",
                                });
                              }, `Projekt "${targetProject.name}" archiviert.`)
                            }
                          >
                            Projekt archivieren
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn xs"
                            disabled={busy}
                            onClick={() =>
                              void runSafe(async () => {
                                await onSendCommand({
                                  type: "project.archive",
                                  projectId: targetProject.id,
                                  status: "active",
                                });
                              }, `Projekt "${targetProject.name}" reaktiviert.`)
                            }
                          >
                            Reaktivieren
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {targetProject && (
                    <>
                      <div className="section-eyebrow" style={{ padding: 0 }}>
                        Routing-Overrides je Intent (<code>routing.set_override</code>)
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {intentNames.map((intent) => {
                          const defaultTarget = config?.routing.defaultsByIntent[intent];
                          const savedOverride = targetProject.routingOverrides[intent] ?? null;
                          const draft = intent in draftOverrides ? draftOverrides[intent] : savedOverride;
                          const selectedProv = draft?.provider ?? defaultTarget?.provider ?? providerList[0]?.name ?? "";
                          const provModels =
                            providerList.find((p) => p.name === selectedProv)?.models ?? [];
                          const selectedModel =
                            draft?.model && provModels.includes(draft.model)
                              ? draft.model
                              : provModels[0] ?? defaultTarget?.model ?? "";

                          return (
                            <div
                              key={intent}
                              className="task-card"
                              style={{
                                display: "grid",
                                gridTemplateColumns: "1.1fr 1fr 1fr auto",
                                alignItems: "center",
                                gap: 8,
                              }}
                            >
                              <div style={{ minWidth: 0 }}>
                                <div
                                  style={{
                                    fontFamily: "var(--font-mono)",
                                    fontSize: "var(--text-xs)",
                                    fontWeight: 600,
                                    color: "var(--ink-primary)",
                                  }}
                                >
                                  {intent}
                                </div>
                                <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-muted)" }}>
                                  Standard:{" "}
                                  {defaultTarget ? `${defaultTarget.provider}/${defaultTarget.model}` : "auto"}
                                </div>
                              </div>

                              <select
                                className="field-input"
                                aria-label={`Anbieter für ${intent}`}
                                value={selectedProv}
                                disabled={busy}
                                onChange={(e) => {
                                  const nextProv = e.target.value;
                                  const nextModels =
                                    providerList.find((p) => p.name === nextProv)?.models ?? [];
                                  setDraftOverrides((prev) => ({
                                    ...prev,
                                    [intent]: { provider: nextProv, model: nextModels[0] ?? "" },
                                  }));
                                }}
                              >
                                {providerList.map((p) => (
                                  <option key={p.name} value={p.name}>
                                    {p.name}
                                  </option>
                                ))}
                              </select>

                              <select
                                className="field-input"
                                aria-label={`Modell für ${intent}`}
                                value={selectedModel}
                                disabled={busy || provModels.length === 0}
                                onChange={(e) => {
                                  setDraftOverrides((prev) => ({
                                    ...prev,
                                    [intent]: { provider: selectedProv, model: e.target.value },
                                  }));
                                }}
                              >
                                {provModels.map((m) => (
                                  <option key={m} value={m}>
                                    {m}
                                  </option>
                                ))}
                              </select>

                              <div style={{ display: "flex", gap: 4 }}>
                                <button
                                  type="button"
                                  className="btn xs primary"
                                  disabled={busy || !selectedProv || !selectedModel}
                                  onClick={() =>
                                    void runSafe(async () => {
                                      await onSendCommand({
                                        type: "routing.set_override",
                                        projectId: targetProject.id,
                                        intent,
                                        target: { provider: selectedProv, model: selectedModel },
                                      });
                                    }, `Routing für "${intent}" gespeichert.`)
                                  }
                                >
                                  Übernehmen
                                </button>
                                {savedOverride && (
                                  <button
                                    type="button"
                                    className="btn xs"
                                    disabled={busy}
                                    onClick={() =>
                                      void runSafe(async () => {
                                        await onSendCommand({
                                          type: "routing.set_override",
                                          projectId: targetProject.id,
                                          intent,
                                          target: null,
                                        });
                                        setDraftOverrides((prev) => ({ ...prev, [intent]: null }));
                                      }, `Routing für "${intent}" zurückgesetzt.`)
                                    }
                                  >
                                    Zurücksetzen
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <div className="section-eyebrow" style={{ padding: "4px 0 0" }}>
                        Projekt-Prüfbefehle
                      </div>
                      <div className="task-card" style={{ gap: 6 }}>
                        {(targetProject.verifyChecks ?? []).length === 0 ? (
                          <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-muted)" }}>
                            Keine statischen Prüfbefehle hinterlegt. Prüfungen werden beim Erstellen des Projekts
                            oder direkt beim Ausführen einer Aufgabenprüfung festgelegt.
                          </div>
                        ) : (
                          (targetProject.verifyChecks ?? []).map((vc, idx) => (
                            <div
                              key={`${vc.name}-${idx}`}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                padding: "5px 8px",
                                borderRadius: "var(--radius-sm)",
                                background: "var(--bg-surface)",
                                border: "var(--hairline)",
                              }}
                            >
                              <span style={{ fontSize: "var(--text-xs)", fontWeight: 600 }}>{vc.name}</span>
                              <code style={{ fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>{vc.cmd}</code>
                              {vc.timeoutMs && (
                                <span className="mono-tag">{Math.round(vc.timeoutMs / 1000)}s</span>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {tab === "guardrails" && (
            <div className="settings-section" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="task-card" style={{ gap: 12 }}>
                <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
                  Ausführungs- &amp; Autonomie-Leitplanken
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                      Max. parallele Bots / Projekt
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      className="field-input"
                      value={maxConcurrentBots}
                      disabled={busy}
                      onChange={(e) => setMaxConcurrentBots(Number(e.target.value) || 1)}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                      Max. Auto-Wiederholungen (0–5)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      className="field-input"
                      value={maxTaskAutoRetries}
                      disabled={busy}
                      onChange={(e) => setMaxTaskAutoRetries(Number(e.target.value) || 0)}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                      Max. Subagents / Bot (1–6)
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={6}
                      className="field-input"
                      value={maxSubagentsPerBot}
                      disabled={busy}
                      onChange={(e) => setMaxSubagentsPerBot(Number(e.target.value) || 1)}
                    />
                  </label>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                      Max. Debattenrunden (1–10)
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      className="field-input"
                      value={maxDebateRounds}
                      disabled={busy}
                      onChange={(e) => setMaxDebateRounds(Number(e.target.value) || 1)}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                      Max. Korrekturläufe (1–5)
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={5}
                      className="field-input"
                      value={maxAnnotationRetries}
                      disabled={busy}
                      onChange={(e) => setMaxAnnotationRetries(Number(e.target.value) || 1)}
                    />
                  </label>
                </div>

                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-surface)",
                    border: "var(--hairline)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={crossFamilyVerification}
                    disabled={busy}
                    onChange={(e) => setCrossFamilyVerification(e.target.checked)}
                    style={{ accentColor: "var(--accent-orange)" }}
                  />
                  <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-primary)" }}>
                    Unabhängige Cross-Family-Prüfung erzwingen (Autor-Anbieter ausschließen)
                  </span>
                </label>

                {config && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <span className="mono-tag">
                      Worktree-Grenze: {String(config.guardrails.acpWorktreeBoundaryEnforced)}
                    </span>
                    <span className="mono-tag">
                      Secret-Schwärzung: {String(config.guardrails.redactSecretsInLogsAndMemory)}
                    </span>
                    <span className="mono-tag">
                      Self-Mod-Staging: {String(config.guardrails.selfModRequiresStagingAndVerifier)}
                    </span>
                    <span className="mono-tag">
                      Komprimierung: {config.guardrails.autoCompactThresholdTokens.toLocaleString()} tok
                    </span>
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy || !config}
                    onClick={() => void handleSaveGuardrails()}
                  >
                    Leitplanken speichern
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
    </ModalDialog>
  );
}
