# Bot-Factory Security Architecture

## Trust Model & Isolation Tiers

Bot-Factory separates **accidental-edit containment** (Tier 0) from **untrusted-code sandboxing** (Tier 1). Treat these tiers honestly when deciding what repositories and prompts you run locally.

### Tier 0 — Local Containment (Windows / macOS / Linux Host)

Tier 0 runs the daemon, verification checks, and agent CLIs under your local OS user account using:

- **Git worktree isolation:** Author bots operate inside isolated worktrees rather than your main checkout.
- **Environment scrubbing & allowlisting:** Child processes (`acpSubprocessRuntime`, `cliStreamRuntime`, `runProjectVerifyChecks`, `probeCliVersion`, and verifier `git` invocations) receive allowlisted environment variables instead of raw `process.env`. `BOT_FACTORY_TOKEN` is never forwarded to child environments or stored in `secrets.env`.
- **Untrusted repo git hardening:** Verifier `git` commands run with `-c core.hooksPath=NUL` (`/dev/null` on POSIX) and `-c core.fsmonitor=false` so malicious repository hooks or fsmonitor helpers are not triggered during inspection.
- **Spawn & path hardening:** Windows `.cmd`/`.bat` shims are resolved directly to their contained entrypoint (without `cmd.exe` where possible) or escaped against BatBadBut (`cmd.exe /d /s /c` + caret escaping). Path checks reject traversal (`..`), UNC paths, NTFS Alternate Data Streams (`::$DATA`), Windows 8.3 short names, and symlink escapes.
- **Process tree management:** Subprocesses are attached to a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and tracked in `system/tracked-pids.json` so orphaned trees are swept on boot (with start-time and executable-hint verification to prevent PID-reuse kills).
- **Secret redaction & SSRF guards:** `SecretScrubber` redacts configured API keys, session tokens, PEM blocks, and Bearer tokens from logs, handoffs, and memory. Outbound HTTP provider probes block loopback self-ports and private/link-local metadata ranges (`169.254.169.254`, RFC1918).

> **CRITICAL LIMITATION ON WINDOWS (TIER 0 IS NOT A SECURITY BOUNDARY):**
>
> Tier 0 on Windows is **containment against accidental edits and inadvertent secret leakage**, **NOT a security boundary against malicious repositories, hostile npm scripts, or adversarial code execution**:
>
> 1. **NTFS ignores POSIX file modes (`0o600`):** Passing `0o600` when writing `secrets.env` or `.daemon-token` does not restrict NTFS ACLs on Windows.
> 2. **Same-user filesystem & process access:** Any subprocess running as your Windows user (including `verifyChecks`, build tools, or agent shell commands) can read local files accessible to your user (such as `~/bot-factory/system/secrets.env`, `.daemon-token`, SSH keys, browser profiles, or sibling repos) and communicate with local services.
> 3. **Prompt/approval guardrails are defense-in-depth, not OS sandboxing:** ACP permission filters and worktree path guards mitigate unintended actions by cooperative tools, not deliberate OS-level evasion by arbitrary native binaries.

### Tier 1 — Untrusted Code Isolation (WSL2 / Docker / VM)

Whenever you work with **untrusted repositories, unvetted third-party dependencies, or autonomous execution of arbitrary code**, run Bot-Factory's execution environment inside **Tier 1 isolation**:

- **Docker / DevContainer or dedicated WSL2 distro:** Run the untrusted repo, build/test commands (`verifyChecks`), and agent subprocesses inside an unprivileged container or dedicated VM/WSL2 instance with no host credential mounts (`secrets.env`, `~/.ssh`, `~/.aws`, etc. kept outside the container).
- **Least-privilege credentials:** Supply dedicated, spend-capped API keys scoped only to the task rather than personal or production tokens.

## Reporting Security Issues

If you discover a vulnerability in Bot-Factory's path guards, command spawning, RPC authentication, or secret handling, avoid exposing live secrets in bug reports and include reproduction steps, platform (`win32`/POSIX), and affected module paths.
