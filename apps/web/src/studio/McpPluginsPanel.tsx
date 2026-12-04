import type { McpServerConfigRecord, McpServerTransport } from "@bot-factory/shared";
import { KeyRound, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import { useState, type JSX } from "react";
import type { McpServerTestResponse, McpServerUpsertInput } from "../client/useBotFactory";
import { BotThinkingOrb } from "../components/BotThinkingOrb";

const STATUS_META: Record<"ok" | "error" | "unknown", { label: string; toneClass: string; hint: string }> = {
  ok: { label: "Verbunden", toneClass: "success", hint: "Letzte Prüfung erfolgreich" },
  error: { label: "Fehler", toneClass: "danger", hint: "Letzte Prüfung fehlgeschlagen" },
  unknown: { label: "Ungeprüft", toneClass: "", hint: "Noch nicht getestet" },
};

export interface McpPluginsPanelProps {
  servers: McpServerConfigRecord[];
  busy: boolean;
  onRunSafe: (fn: () => Promise<void>, successNotice?: string) => Promise<void>;
  onUpsertServer?: (input: McpServerUpsertInput) => Promise<{ server: McpServerConfigRecord }>;
  onDeleteServer?: (id: string) => Promise<{ id: string; deleted: boolean }>;
  onTestServer?: (id: string) => Promise<McpServerTestResponse>;
}

export function McpPluginsPanel({
  servers,
  busy,
  onRunSafe,
  onUpsertServer,
  onDeleteServer,
  onTestServer,
}: McpPluginsPanelProps): JSX.Element {
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpServerTransport>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");
  const [enabled, setEnabled] = useState(true);
  // Maps env/header key -> saved Secret key name (secretRefs only, NEVER plaintext secret values)
  const [secretRefLines, setSecretRefLines] = useState("");

  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpServerTestResponse>>({});

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setTransport("stdio");
    setCommand("");
    setArgsText("");
    setUrl("");
    setEnabled(true);
    setSecretRefLines("");
  };

  const startCreate = () => {
    resetForm();
    setFormOpen((v) => !v);
  };

  const startEdit = (srv: McpServerConfigRecord) => {
    setEditingId(srv.id);
    setName(srv.name);
    setTransport(srv.transport);
    setCommand(srv.command ?? "");
    setArgsText((srv.args ?? []).join(" "));
    setUrl(srv.url ?? "");
    setEnabled(srv.enabled);
    setSecretRefLines(
      Object.entries(srv.secretRefs ?? {})
        .map(([k, ref]) => `${k}=${ref}`)
        .join("\n"),
    );
    setFormOpen(true);
  };

  const parseSecretRefs = (raw: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const targetKey = line.slice(0, idx).trim();
      const secretName = line.slice(idx + 1).trim();
      if (targetKey && secretName && /^[A-Z][A-Z0-9_]{1,63}$/.test(secretName)) {
        out[targetKey] = secretName;
      }
    }
    return out;
  };

  const handleSave = async () => {
    if (!onUpsertServer || !name.trim()) return;
    const args = argsText
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const secretRefs = parseSecretRefs(secretRefLines);
    await onRunSafe(async () => {
      await onUpsertServer({
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(),
        transport,
        command: transport === "stdio" ? command.trim() || null : null,
        args: transport === "stdio" ? args : [],
        url: transport !== "stdio" ? url.trim() || null : null,
        secretRefs,
        enabled,
      });
      setFormOpen(false);
      resetForm();
    }, `MCP-Server „${name.trim()}“ gespeichert.`);
  };

  const handleToggleEnabled = async (srv: McpServerConfigRecord) => {
    if (!onUpsertServer || busy) return;
    await onRunSafe(async () => {
      await onUpsertServer({
        id: srv.id,
        name: srv.name,
        transport: srv.transport,
        command: srv.command ?? null,
        args: srv.args ?? [],
        url: srv.url ?? null,
        secretRefs: srv.secretRefs ?? {},
        enabled: !srv.enabled,
      });
    }, `MCP-Server „${srv.name}“ ${!srv.enabled ? "aktiviert" : "deaktiviert"}.`);
  };

  const handleTest = async (id: string) => {
    if (!onTestServer || testingId) return;
    setTestingId(id);
    try {
      const res = await onTestServer(id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          server: servers.find((s) => s.id === id) as McpServerConfigRecord,
          tools: [],
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="settings-section" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="settings-callout" data-testid="mcp-safety-hint">
        <KeyRound size={14} strokeWidth={1.7} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
        <span>
          Externe MCP-Server nach T3-Standard (stdio, http, sse). Zugangsdaten werden nur als
          Schlüsselname hinterlegt, der auf einen Eintrag im Tab API-Schlüssel verweist. Klartext-Geheimnisse
          werden weder gespeichert noch angezeigt.
        </span>
      </div>

      <div className="settings-panel-head">
        <div className="section-eyebrow" style={{ padding: 0 }}>
          MCP-Server ({servers.length})
        </div>
        <button
          type="button"
          className={`btn xs ${formOpen ? "" : "primary"}`.trim()}
          disabled={busy || !onUpsertServer}
          onClick={startCreate}
          data-testid="add-mcp-server-btn"
          aria-expanded={formOpen}
        >
          <Plus size={12} strokeWidth={1.7} />
          <span>{formOpen ? "Formular schließen" : "Server hinzufügen"}</span>
        </button>
      </div>

      {formOpen && (
        <div className="task-card byos-form" style={{ background: "var(--bg-surface)", gap: 10 }}>
          <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
            {editingId ? "MCP-Server bearbeiten" : "Neuen MCP-Server hinzufügen"}
          </div>

          <div className="byos-form-grid">
            <label className="byos-field">
              <span>Name</span>
              <input
                className="field-input"
                placeholder="z. B. github-mcp"
                value={name}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="byos-field">
              <span>Transport</span>
              <select
                className="field-input"
                value={transport}
                disabled={busy}
                onChange={(e) => setTransport(e.target.value as McpServerTransport)}
              >
                <option value="stdio">stdio</option>
                <option value="http">http</option>
                <option value="sse">sse</option>
              </select>
            </label>
            <label className="byos-field byos-field-check">
              <input type="checkbox" checked={enabled} disabled={busy} onChange={(e) => setEnabled(e.target.checked)} />
              <span>Nach dem Speichern aktiv</span>
            </label>
          </div>

          {transport === "stdio" ? (
            <div className="byos-form-grid">
              <label className="byos-field">
                <span>Start-Befehl</span>
                <input
                  className="field-input"
                  placeholder="z. B. npx"
                  value={command}
                  disabled={busy}
                  onChange={(e) => setCommand(e.target.value)}
                />
              </label>
              <label className="byos-field">
                <span>Argumente</span>
                <input
                  className="field-input"
                  placeholder="-y @modelcontextprotocol/server-github"
                  value={argsText}
                  disabled={busy}
                  onChange={(e) => setArgsText(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <label className="byos-field">
              <span>Endpunkt-URL</span>
              <input
                className="field-input"
                placeholder="https://mcp.example.com/sse"
                value={url}
                disabled={busy}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          )}

          <label className="byos-field">
            <span>
              Secret-Referenzen (eine pro Zeile: <code>ZIEL_KEY=SECRET_NAME</code> aus dem Tab
              API-Schlüssel; nur Großbuchstaben, Ziffern und Unterstrich)
            </span>
            <textarea
              rows={2}
              className="field-textarea mono"
              placeholder="GITHUB_PERSONAL_ACCESS_TOKEN=GITHUB_TOKEN"
              value={secretRefLines}
              disabled={busy}
              onChange={(e) => setSecretRefLines(e.target.value)}
            />
          </label>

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
              disabled={busy || !name.trim() || !onUpsertServer}
              onClick={() => void handleSave()}
            >
              Speichern
            </button>
          </div>
        </div>
      )}

      {servers.length === 0 ? (
        <div className="settings-empty" data-testid="mcp-empty">
          Noch keine MCP-Server registriert.
        </div>
      ) : (
        <div className="settings-stack">
          {servers.map((srv) => {
            const tr = testResults[srv.id];
            const status = tr ? (tr.ok ? "ok" : "error") : (srv.lastStatus ?? "unknown");
            const statusMeta = STATUS_META[status] ?? STATUS_META.unknown;
            const toolCount = tr ? tr.tools.length : (srv.cachedTools?.length ?? 0);
            const refNames = Object.keys(srv.secretRefs ?? {});
            const isTesting = testingId === srv.id;

            return (
              <div
                key={srv.id}
                className={`task-card byos-card ${srv.enabled ? "" : "is-off"}`.trim()}
                style={{ gap: 8 }}
                data-testid={`mcp-server-${srv.id}`}
                data-enabled={srv.enabled ? "true" : "false"}
              >
                <div className="settings-provider-head">
                  <div className="settings-provider-id">
                    <Plug size={14} strokeWidth={1.6} color="var(--ink-secondary)" style={{ flexShrink: 0 }} aria-hidden="true" />
                    <span className="settings-provider-name">{srv.name}</span>
                    <span className="mono-tag">{srv.transport}</span>
                    <span className="mono-tag bf-tabular" data-testid="mcp-tool-count">
                      {toolCount} {toolCount === 1 ? "Werkzeug" : "Werkzeuge"}
                    </span>
                  </div>

                  <div className="settings-provider-actions">
                    <span
                      className={`pill auth-pill ${statusMeta.toneClass}`.trim()}
                      style={{ whiteSpace: "nowrap" }}
                      title={statusMeta.hint}
                      data-testid="mcp-status-pill"
                    >
                      {isTesting ? "Prüfe…" : statusMeta.label}
                    </span>
                    <button
                      type="button"
                      className={`btn xs ${srv.enabled ? "" : "ghost"}`.trim()}
                      disabled={busy || !onUpsertServer}
                      aria-pressed={srv.enabled}
                      onClick={() => void handleToggleEnabled(srv)}
                      title={srv.enabled ? "Server deaktivieren" : "Server aktivieren"}
                    >
                      {srv.enabled ? "Aktiv" : "Deaktiviert"}
                    </button>
                    {onTestServer && (
                      <button
                        type="button"
                        className="btn xs"
                        disabled={isTesting || busy}
                        onClick={() => void handleTest(srv.id)}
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
                    {onUpsertServer && (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={busy}
                        onClick={() => startEdit(srv)}
                        aria-label={`${srv.name} bearbeiten`}
                        title="Bearbeiten"
                      >
                        <Pencil size={12} strokeWidth={1.6} />
                      </button>
                    )}
                    {onDeleteServer &&
                      (confirmDeleteId === srv.id ? (
                        <>
                          <button
                            type="button"
                            className="btn xs danger"
                            disabled={busy}
                            onClick={() =>
                              void onRunSafe(async () => {
                                await onDeleteServer(srv.id);
                                setConfirmDeleteId(null);
                              }, `MCP-Server „${srv.name}“ entfernt.`)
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
                          onClick={() => setConfirmDeleteId(srv.id)}
                          aria-label={`${srv.name} löschen`}
                          title="Löschen"
                        >
                          <Trash2 size={12} strokeWidth={1.6} />
                        </button>
                      ))}
                  </div>
                </div>

                <div className="byos-meta byos-meta-mono">
                  {srv.transport === "stdio"
                    ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim() || "stdio"
                    : srv.url || "http"}
                </div>

                {refNames.length > 0 && (
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    {refNames.map((k) => (
                      <span key={k} className="mono-tag" title="Verweis auf einen Schlüssel im Tab API-Schlüssel">
                        Secret-Ref: {k} → {srv.secretRefs?.[k]}
                      </span>
                    ))}
                  </div>
                )}

                {tr?.error && (
                  <div
                    className="pill danger"
                    role="status"
                    style={{
                      borderRadius: "var(--radius-sm)",
                      padding: "5px 9px",
                      whiteSpace: "normal",
                      justifyContent: "flex-start",
                    }}
                  >
                    Fehler · {tr.error}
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
