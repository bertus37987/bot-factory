import type { PreviewMeta } from "@gallery/lib/manifest";
import { BotAvatar, ROLE_META, type BotRoleKind } from "../../../web/src/components/BotAvatars";

export const meta: PreviewMeta = {
  title: "Real components from apps/web",
  kind: "element",
  description: "Bot avatars imported straight from the web app source, drawn by inline SVG because the frame has no web stylesheet.",
  tags: ["web", "cross-app", "avatars"],
};

const ROLES = Object.keys(ROLE_META) as BotRoleKind[];
const SIZES = [24, 40, 64] as const;

export default function WebBotAvatarsPreview() {
  return (
    <div style={{ boxSizing: "border-box", width: "100%", maxWidth: 660, padding: 24, border: "1px solid var(--f-border)", borderRadius: 14 }}>
      <p
        style={{
          margin: 0,
          fontFamily: "var(--f-mono)",
          fontSize: 10,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--f-ink-muted)",
        }}
      >
        web / cross-app
      </p>
      <h2 style={{ margin: "8px 0 4px", fontSize: 19, fontWeight: 600, letterSpacing: "-0.01em" }}>Bot avatars</h2>
      <p style={{ margin: "0 0 6px", fontSize: 12.5, color: "var(--f-ink-muted)", maxWidth: 470, lineHeight: 1.55 }}>
        Imported from the real web app, with none of its stylesheet. The sphere, visor and body layers are inline SVG,
        so they survive the trip. The badge and the waiting dot are positioned by the web stylesheet, so they do not.
      </p>
      <p
        style={{
          margin: "0 0 22px",
          padding: "6px 9px",
          border: "1px solid var(--f-border)",
          borderRadius: 6,
          fontFamily: "var(--f-mono)",
          fontSize: 10.5,
          color: "var(--f-ink-muted)",
          display: "inline-block",
        }}
      >
        import {"{ BotAvatar }"} from "apps/web/src/components/BotAvatars"
      </p>

      <ul
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(74px, 1fr))",
          gap: 18,
          margin: 0,
          padding: 0,
          listStyle: "none",
        }}
      >
        {ROLES.map((role) => (
          <li key={role} style={{ display: "grid", justifyItems: "center", alignContent: "start", gap: 7 }}>
            <BotAvatar role={role} size={64} />
            <span style={{ fontSize: 11.5, fontWeight: 550 }}>{ROLE_META[role].displayName}</span>
            <span style={{ fontSize: 10.5, lineHeight: 1.3, minHeight: 28, color: "var(--f-ink-muted)", textAlign: "center" }}>
              {ROLE_META[role].jobTitle}
            </span>
          </li>
        ))}
      </ul>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          marginTop: 6,
          paddingTop: 18,
          borderTop: "1px solid var(--f-border)",
        }}
      >
        <div>
          <p style={{ margin: 0, fontSize: 12.5, fontWeight: 550 }}>One component, three sizes</p>
          <p style={{ margin: "2px 0 0", fontSize: 11, color: "var(--f-ink-muted)" }}>24, 40 and 64 pixels</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          {SIZES.map((size) => (
            <BotAvatar key={size} role="builder" size={size} seed={`preview-${size}`} />
          ))}
        </div>
      </div>
    </div>
  );
}
