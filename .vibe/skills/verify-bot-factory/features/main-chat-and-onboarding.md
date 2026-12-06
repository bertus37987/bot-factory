# Feature: Main Chat, Onboarding Wizard & `/idea` -> Choice Cards

## User-Visible Contract
1. On a fresh daemon (`firstRun: true`), the header displays a non-blocking **Setup Wizard** button (`[data-testid="first-run-setup-btn"]`), and `/?onboarding=1` opens the 3-step `OnboardingWizardModal` directly.
2. Stepping through Hardware Profile -> Merge Authority -> API Keys completes cleanly, persists `bf.onboarding.completed=1`, and never intercepts clicks on `.icon-rail` or `[data-testid="theme-toggle-btn"]` once closed.
3. Sending `/idea <prompt>` emits a persisted interactive `ChoiceCardRecord` (`spec_1`, `spec_2`, `spec_3`, `design_sprint`). Answering locks `DEC-001` in SQLite `DecisionLedger`, `.botfactory/decisions.json`, and `Plan.md`.

## Drive Command
```powershell
bun .vibe/skills/verify-bot-factory/scripts/verify_harness.ts drive --state "$env:TEMP\bf-verify-state.json" --feature onboarding --evidence "$env:TEMP\bf-verify-evidence"
```

## Pass Criteria
- `onboarding-before.png` shows the frosted glass Onboarding Wizard modal cleanly framed on charcoal `#0D0E11`.
- `onboarding-after.png` shows the Studio workspace with the modal closed, theme toggled, and Mini-Browser drawer open.
- `onboarding-report.json` reports `"ok": true`, `"consoleErrors": []`, `"pageErrors": []`.
