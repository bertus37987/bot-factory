# Bot-Factory — Design System ("Vanta Omarchy Purple")

> **Guiding Principle:** High-craft **Omarchy-inspired Vanta Black (`#000000`)** terminal precision — razor-sharp `0px` architectural edges, exposed `1px` hairlines, crisp **16×16 pixel-grid SVG icons**, monospace-anchored chrome (`JetBrains Mono`), and **glowing dark purple accents (`#7C3AED` / `#A855F7` / `#C4B5FD`)** reserved strictly for focus, active selection, user intent, and live execution signals. Includes a crisp sharp-edged **Light Mode** fallback (`[data-theme="light"]`).

---

## 1. Core Principles & Anti-Slop Rules

1. **Vanta Black Foundation:** Pure `#000000` canvas with stepped obsidian surfaces (`#050508` -> `#08080E` -> `#0F0F17` -> `#161324`) and crisp `1px` purple-charcoal hairlines (`#201C30`, `#372B57`).
2. **Razor-Sharp Omarchy Geometry:** `0px` corner radii across workspace chrome, chat cards, bubbles, buttons, inputs, popovers, modals, tabs, and pills. Hierarchy comes from sharp alignment, surface luminance, hairline framing, and typography — never puffy `16px` bubbles or pill-clutter.
3. **Glowing Dark Purple Signal:** Active navigation, focused composer, selected items, primary/accent CTAs, progress fills, and user turns carry restrained dark-purple borders (`#7C3AED` / `#A855F7`) and tight glowing halos (`--glow-purple-sm` / `--glow-purple-md`) without ever sacrificing WCAG AA+ text contrast (`#C4B5FD` / `#F4EEFF` on dark surfaces).
4. **Crisp Pixel-Style Iconography:** All custom Studio chrome icons live on a strict integer `16×16` pixel grid (`shape-rendering="crispEdges"`, zero smooth curves, zero emojis, zero external CDNs).
5. **Two Worlds, One Grammar:** `Main Agent` (airy editorial stream) and `Bots` (compact multi-bot group chat, Todo Board, and In-App Browser workbench) share exact tokens, sharp geometry, and pixel iconography.

---

## 2. Color Palette

Canonical CSS variables live in `apps/web/src/styles/tokens.css`.

### Vanta Black Default (`[data-theme="vanta"]`)
| Role | Token | Value | Usage |
| :--- | :--- | :--- | :--- |
| Canvas | `--bg-canvas` | `#000000` | Main stream, workbench background |
| Surface | `--bg-surface` | `#050508` | Icon rail, subtle recessed panels |
| Studio Panel | `--studio-panel` | `#08080E` | Drawer, composer card, modal headers/footers |
| Assistant Message | `--studio-message` | `#0F0F17` | Assistant / Orchestrator response frame |
| Selected Fill | `--studio-selected` | `#1A1130` | Active nav, selected drawer/list/model row |
| User Outgoing | `--studio-outgoing` | `#241042` | Human prompt card (`#F4EEFF` ink, `#7C3AED` edge) |
| Hairline / Strong | `--border-hairline` / `--border-strong` | `#201C30` / `#372B57` | `1px` crisp structural framing |
| Primary Purple | `--accent-purple` | `#7C3AED` | Glowing accent fill, progress bars, active bars |
| Purple Ink | `--accent-purple-ink` | `#C4B5FD` | High-contrast purple labels/badges on `#000000` |
| Ink Scale | `--ink-primary` / `--ink-secondary` / `--ink-muted` | `#F0EEF8` / `#B6B1C9` / `#8F89A6` | WCAG AA+ readable typography |

### Crisp Light Mode Fallback (`[data-theme="light"]`)
- Canvas `#FFFFFF`, Panel `#F8F6FC`, Assistant `#F1EEF7`, Selected `#EAE2FA`, Outgoing `#4C1D95` (`#FFFFFF` ink), Primary Purple `#6D28D9`, Ink `#14121D`.
