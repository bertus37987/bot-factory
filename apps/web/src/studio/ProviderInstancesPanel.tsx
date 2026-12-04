import type {
  ProviderInstanceAuthMode,
  ProviderInstanceAuthStatus,
  ProviderInstanceConfig,
  ProviderInstanceDriver,
} from "@bot-factory/shared";
import { Cpu, Pencil, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { useState, type JSX } from "react";
import type { ProviderInstanceTestResponse, ProviderInstanceUpsertInput } from "../client/useBotFactory";
import { BotThinkingOrb } from "../components/BotThinkingOrb";

/** Driver ids are the shared `ProviderInstanceDriver` union (what the daemon validates). */
const DRIVER_OPTIONS: ReadonlyArray<{ value: ProviderInstanceDriver; label: string; defaultCmd: string }> = [
  { value: "claude_cli", label: "Claude Code CLI", defaultCmd: "claude" },
  { value: "codex_cli", label: "Codex CLI", defaultCmd: "codex" },
  { value: "gemini_cli", label: "Gemini CLI", defaultCmd: "gemini" },
  { value: "opencode_cli", label: "OpenCode", defaultCmd: "opencode" },
  { value: "acp_stdio", label: "Antigravity / ACP", defaultCmd: "antigravity" },
  { value: "native_http", label: "Native HTTP", defaultCmd: "" },
];

const DRIVER_LABEL: Record<ProviderInstanceDriver, string> = {
  claude_cli: "Claude Code CLI",
  codex_cli: "Codex CLI",
  gemini_cli: "Gemini CLI",
  opencode_cli: "OpenCode",
  acp_stdio: "Antigravity / ACP",
  native_http: "Native HTTP",
};

const AUTH_STATUS_META: Record<
  ProviderInstanceAuthStatus,
  { label: string; toneClass: string; hint: string }
> = {
  ready: { label: "Bereit", toneClass: "success", hint: "CLI-Login erkannt, Instanz nutzbar" },
  login_required: {
    label: "CLI-Login nötig",
    toneClass: "warning",
    hint: "Einmalig per offiziellem CLI-Login anmelden (z. B. claude login)",
  },
  missing_binary: { label: "Binary fehlt", toneClass: "danger", hint: "CLI-Programm nicht im PATH gefunden" },
  error: { label: "Fehler", toneClass: "danger", hint: "Prüfung fehlgeschlagen" },
  unknown: { label: "Ungeprüft", toneClass: "", hint: "Noch nicht getestet" },
};

export interface ProviderInstancesPanelProps {
  instances: ProviderInstanceConfig[];
  busy: boolean;
  onRunSafe: (fn: () => Promise<void>, successNotice?: string) => Promise<void>;
  onUpsertInstance?: (input: ProviderInstanceUpsertInput) => Promise<{ instance: ProviderInstanceConfig }>;
  onDeleteInstance?: (id: string) => Promise<{ id: string; deleted: boolean }>;
  onTestInstance?: (id: string) => Promise<ProviderInstanceTestResponse>;
}

export function ProviderInstancesPanel({
  instances,
  busy,
  onRunSafe,
  onUpsertInstance,
  onDeleteInstance,
  onTestInstance,
}: ProviderInstancesPanelProps): JSX.Element {
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [driver, setDriver] = useState<ProviderInstanceDriver>("claude_cli");
  const [authMode, setAuthMode] = useState<ProviderInstanceAuthMode>("cli_login");
  const [command, setCommand] = useState("claude");
  const [argsText, setArgsText] = useState("");
  const [configDir, setConfigDir] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [providerKey, setProviderKey] = useState("");

  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ProviderInstanceTestResponse>>({});

  const resetForm = () => {
    setEditingId(null);
    setLabel("");
    setDriver("claude_cli");
    setAuthMode("cli_login");
    setCommand("claude");
    setArgsText("");
    setConfigDir("");
    setDefaultModel("");
    setProviderKey("");
  };

  const startCreate = () => {
    resetForm();
    setFormOpen((v) => !v);
  };

  const startEdit = (inst: ProviderInstanceConfig) => {
    setEditingId(inst.id);
    setLabel(inst.label);
    setDriver(inst.driver);
    setAuthMode(inst.authMode);
    setCommand(inst.command ?? "");
    setArgsText((inst.args ?? []).join(" "));
    setConfigDir(inst.configDir ?? "");
    setDefaultModel(inst.defaultModel ?? "");
    setProviderKey(inst.providerKey ?? "");
    setFormOpen(true);
  };

  const handleSave = async () => {
    if (!onUpsertInstance || !label.trim()) return;
    const args = argsText
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await onRunSafe(async () => {
      await onUpsertInstance({
        ...(editingId ? { id: editingId } : {}),
        label: label.trim(),
        driver,
        authMode,
        command: command.trim() || null,
        args,
        configDir: configDir.trim() || null,
        defaultModel: defaultModel.trim() || null,
        providerKey: providerKey.trim() || null,
      });
      setFormOpen(false);
      resetForm();
    }, `Provider-Instanz „${label.trim()}“ gespeichert.`);
  };

  const handleTest = async (id: string) => {
    if (!onTestInstance || testingId) return;
    setTestingId(id);
    try {
      const res = await onTestInstance(id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          instanceId: id,
          driver: "native_http",
          authStatus: "error",
          command: null,
          configDir: null,
          isolatedEnvKeys: [],
          detail: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="settings-section byos-panel" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="settings-callout" data-testid="byos-safety-hint">
        <ShieldCheck size={14} strokeWidth={1.7} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
        <span>
          Offizielle Original-Harnesses laufen über dein eigenes CLI-Login in einem isolierten
          Konfigurationsverzeichnis. Bot-Factory nutzt keine inoffiziellen Token- oder Cookie-Umwege, damit
          deine Konten nicht gesperrt werden.
        </span>
      </div>

      <div className="settings-panel-head">
        <div className="section-eyebrow" style={{ padding: 0 }}>
          Provider-Instanzen ({instances.length})
        </div>
        <button
          type="button"
          className={`btn xs ${formOpen ? "" : "primary"}`.trim()}
          disabled={busy || !onUpsertInstance}
          onClick={startCreate}
          data-testid="add-provider-instance-btn"
          aria-expanded={formOpen}
        >
          <Plus size={12} strokeWidth={1.7} />
          <span>{formOpen ? "Formular schließen" : "Instanz hinzufügen"}</span>
        </button>
      </div>

      {formOpen && (
        <div className="task-card byos-form" style={{ background: "var(--bg-surface)", gap: 10 }}>
          <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
            {editingId ? "Provider-Instanz bearbeiten" : "Neue Provider-Instanz anlegen"}
          </div>

          <div className="byos-form-grid">
            <label className="byos-field">
              <span>Anzeigename</span>
              <input
                className="field-input"
                placeholder="z. B. Claude Persönlich"
                value={label}
                disabled={busy}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            <label className="byos-field">
              <span>Treiber</span>
              <select
                className="field-input"
                value={driver}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value as ProviderInstanceDriver;
                  setDriver(next);
                  const preset = DRIVER_OPTIONS.find((d) => d.value === next);
                  if (preset) setCommand(preset.defaultCmd);
                  setAuthMode(next === "native_http" ? "api_key" : "cli_login");
                }}
              >
                {DRIVER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="byos-field">
              <span>Anmeldung</span>
              <select
                className="field-input"
                value={authMode}
                disabled={busy}
                onChange={(e) => setAuthMode(e.target.value as ProviderInstanceAuthMode)}
              >
                <option value="cli_login">CLI-Login</option>
                <option value="api_key">API-Schlüssel</option>
              </select>
            </label>

            <label className="byos-field">
              <span>Standardmodell</span>
              <input
                className="field-input"
                placeholder="z. B. claude-sonnet-4-5"
                value={defaultModel}
                disabled={busy}
                onChange={(e) => setDefaultModel(e.target.value)}
              />
            </label>
            <label className="byos-field">
              <span>Config-Verzeichnis (isoliert)</span>
              <input
                className="field-input"
                placeholder="leer = automatisch isoliert"
                value={configDir}
                disabled={busy}
                onChange={(e) => setConfigDir(e.target.value)}
              />
            </label>
            <label className="byos-field">
              <span>{driver === "native_http" ? "Provider-Key (optional)" : "CLI-Befehl"}</span>
              <input
                className="field-input"
                placeholder={driver === "native_http" ? "z. B. openai" : "z. B. claude"}
                value={driver === "native_http" ? providerKey : command}
                disabled={busy}
                onChange={(e) =>
                  driver === "native_http" ? setProviderKey(e.target.value) : setCommand(e.target.value)
                }
              />
            </label>
          </div>

          {driver !== "native_http" && (
            <label className="byos-field">
              <span>Zusätzliche CLI-Argumente (optional, durch Leerzeichen getrennt)</span>
              <input
                className="field-input"
                placeholder="--dangerously-skip-permissions nicht verwenden"
                value={argsText}
                disabled={busy}
                onChange={(e) => setArgsText(e.target.value)}
              />
            </label>
          )}

          <div className="settings-form-actions">
            <button
              type="button"
              className="btn xs ghost"
              disabled={busy}
              onClick={() => {
                setFormOpen(false);
                resetForm();
              }}
            >
              Abbrechen
            </button>
            <button
              type="button"
              className="btn xs primary"
              disabled={busy || !label.trim() || !onUpsertInstance}
              onClick={() => void handleSave()}
            >
              Speichern
            </button>
          </div>
        </div>
      )}

      {instances.length === 0 ? (
        <div className="settings-empty" data-testid="byos-empty">
          Noch keine Provider-Instanzen registriert. Lege eine Instanz für Claude Code, Codex, Gemini,
          OpenCode oder Antigravity / ACP an.
        </div>
      ) : (
        <div className="settings-stack">
          {instances.map((inst) => {
            const tr = testResults[inst.id];
            const effectiveStatus = tr?.authStatus ?? inst.authStatus ?? "unknown";
            const statusMeta = AUTH_STATUS_META[effectiveStatus] ?? AUTH_STATUS_META.unknown;
            const isTesting = testingId === inst.id;
            return (
              <div
                key={inst.id}
                className="task-card byos-card"
                style={{ gap: 8 }}
                data-testid={`provider-inst-${inst.id}`}
                data-auth-status={effectiveStatus}
              >
                <div className="settings-provider-head">
                  <div className="settings-provider-id">
                    <Cpu size={14} strokeWidth={1.6} color="var(--ink-secondary)" style={{ flexShrink: 0 }} aria-hidden="true" />
                    <span className="settings-provider-name">{inst.label}</span>
                    <span className="mono-tag">{DRIVER_LABEL[inst.driver] ?? inst.driver}</span>
                  </div>

                  <div className="settings-provider-actions">
                    <span
                      className={`pill auth-pill ${statusMeta.toneClass}`.trim()}
                      style={{ whiteSpace: "nowrap" }}
                      title={statusMeta.hint}
                      data-testid="provider-auth-pill"
                    >
                      {isTesting ? "Prüfe…" : statusMeta.label}
                    </span>
                    {onTestInstance && (
                      <button
                        type="button"
                        className="btn xs"
                        disabled={isTesting || busy}
                        onClick={() => void handleTest(inst.id)}
                      >
                        {isTesting ? (
                          <>
                            <BotThinkingOrb activity="connecting" size={18} shell={false} />
                            <span>Testen</span>
                          </>
                        ) : (
                          <span>Testen</span>
                        )}
                      </button>
                    )}
                    {onUpsertInstance && (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={busy}
                        onClick={() => startEdit(inst)}
                        aria-label={`${inst.label} bearbeiten`}
                        title="Bearbeiten"
                      >
                        <Pencil size={12} strokeWidth={1.6} />
                      </button>
                    )}
                    {onDeleteInstance &&
                      (confirmDeleteId === inst.id ? (
                        <>
                          <button
                            type="button"
                            className="btn xs danger"
                            disabled={busy}
                            onClick={() =>
                              void onRunSafe(async () => {
                                await onDeleteInstance(inst.id);
                                setConfirmDeleteId(null);
                              }, `Instanz „${inst.label}“ entfernt.`)
                            }
                          >
                            Löschen bestätigen
                          </button>
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Abbrechen
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(inst.id)}
                          aria-label={`${inst.label} löschen`}
                          title="Löschen"
                        >
                          <Trash2 size={12} strokeWidth={1.6} />
                        </button>
                      ))}
                  </div>
                </div>

                <dl className="byos-meta">
                  <div>
                    <dt>Treiber</dt>
                    <dd>{DRIVER_LABEL[inst.driver] ?? inst.driver}</dd>
                  </div>
                  <div>
                    <dt>Config-Verzeichnis</dt>
                    <dd title={inst.configDir ?? "automatisch isoliert"}>
                      {inst.configDir || "isoliert (automatisch)"}
                    </dd>
                  </div>
                  <div>
                    <dt>Standardmodell</dt>
                    <dd>{inst.defaultModel || "Standard"}</dd>
                  </div>
                  {inst.command && (
                    <div>
                      <dt>Befehl</dt>
                      <dd>{inst.command}</dd>
                    </div>
                  )}
                </dl>

                {tr && (
                  <div
                    className={`pill byos-test-result ${tr.ok ? "success" : "danger"}`.trim()}
                    role="status"
                    style={{ borderRadius: "var(--radius-sm)", padding: "5px 9px", whiteSpace: "normal", justifyContent: "flex-start" }}
                  >
                    {tr.ok ? "Bereit" : "Prüfung fehlgeschlagen"} · {tr.detail}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
