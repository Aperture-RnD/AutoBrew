/**
 * Bootstrap: load and validate `/config.json`, pick the auth implementation, start the
 * dev-only mock API when configured, then render. Any configuration problem renders a safe
 * error screen instead of a half-working app (fail closed).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createAuthService } from "./auth/createAuthService";
import { ConfigError, loadRuntimeConfig } from "./config/runtimeConfig";
import "./styles/global.css";

/** Renders the fatal-configuration screen (text only, escaped by React). */
function ConfigErrorScreen({ message }: { message: string }) {
  return (
    <main id="main" className="card auth-card">
      <h1>AutoBrew can't start</h1>
      <p>{message}</p>
      <p>Please try again later. If this keeps happening, contact support.</p>
    </main>
  );
}

async function bootstrap(): Promise<void> {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  const root = createRoot(rootEl);
  try {
    // Next to the app: "/config.json" for the real app, "/demo/config.json" for the demo.
    const config = await loadRuntimeConfig(fetch, `${import.meta.env.BASE_URL}config.json`);
    if (__AUTOBREW_DEV_TOOLS__ && config.mocks === true) {
      const { startMockApi } = await import("./mocks/browser");
      await startMockApi(config.apiBaseUrl);
    }
    const auth = await createAuthService(config);
    root.render(
      <StrictMode>
        <App config={config} auth={auth} />
      </StrictMode>,
    );
  } catch (err) {
    const message =
      err instanceof ConfigError ? err.message : "The app failed to load its configuration.";
    root.render(<ConfigErrorScreen message={message} />);
  }
}

void bootstrap();
