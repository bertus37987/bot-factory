import "@fontsource/eb-garamond/400.css";
import "@fontsource/eb-garamond/400-italic.css";
import "@fontsource/eb-garamond/500.css";
import "@fontsource/eb-garamond/600.css";
import "@fontsource/oswald/400.css";
import "@fontsource/oswald/500.css";
import "@fontsource/oswald/600.css";
import "@fontsource-variable/mona-sans";
import "@fontsource-variable/mona-sans/wght-italic.css";
import "@fontsource/geist-mono/400.css";
import "@fontsource/geist-mono/500.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { MobileReviewApp } from "./mobile/MobileReviewApp";
import "./styles/tokens.css";
import "./styles/nous-glass-tokens.css";
import "./styles/app.css";
import "./mobile/mobile.css";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Bot Factory root element was not found.");
}

const isMobileReviewRoute =
  window.location.pathname === "/m" || window.location.pathname.startsWith("/m/");

createRoot(rootElement).render(
  <StrictMode>{isMobileReviewRoute ? <MobileReviewApp /> : <App />}</StrictMode>,
);
