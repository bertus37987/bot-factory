import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/geist-mono/400.css";
import "@fontsource/geist-mono/500.css";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles/tokens.css";
import "./styles/nous-glass-tokens.css";
import "./styles/app.css";

const MobileReviewApp = lazy(() =>
  import("./mobile/MobileReviewApp").then((module) => {
    void import("./mobile/mobile.css");
    return { default: module.MobileReviewApp };
  }),
);

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Bot Factory root element was not found.");
}

const isMobileReviewRoute =
  window.location.pathname === "/m" || window.location.pathname.startsWith("/m/");

createRoot(rootElement).render(
  <StrictMode>
    {isMobileReviewRoute ? (
      <Suspense fallback={null}>
        <MobileReviewApp />
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
);
