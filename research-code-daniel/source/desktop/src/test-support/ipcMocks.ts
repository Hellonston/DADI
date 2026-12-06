import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import catalogSeed from "../../src-tauri/src/connectors/catalog_seed_v1.json" with { type: "json" };

/**
 * Test-only Tauri IPC layer for the headless UI suite (`npm run test:ui`).
 * Only bundled when the web build is made with `VITE_HARNESS_UI_TEST=1`.
 *
 * Keep every command answer in `commandFixtures` so later tasks extend this
 * table instead of forking it. Shapes follow the Rust command responses.
 * Per-test overrides come from `window.__HARNESS_IPC_OVERRIDES__`
 * (command name -> JSON value), set with `page.addInitScript`.
 */
export const commandFixtures: Record<string, unknown> = {
  creative_brief_list: [],
  // Startup
  home_dir: "/Users/tester",
  default_cwd: "/Users/tester/Projects/demo",
  harness_runtime_binary_paths: {},
  take_window_transfer: null,
  workspace_get_snapshot: null,
  workspace_set_snapshot: null,
  // Projects and sessions
  resolve_project_location: {
    path: "/Users/tester/Projects/demo",
    name: "demo",
    exists: true,
  },
  list_project_files: [],
  list_external_editors: [],
  list_skills: [],
  list_dir: [],
  session_list_by_project: [],
  session_list_linked: [],
  session_list_in_flight: [],
  session_search: { hits: [], total: 0 },
  session_get: null,
  session_upsert: null,
  session_set_in_flight: null,
  provider_discover_sessions: [],
  // Providers and usage
  worker_host_request: { selectedHostId: null, hosts: [] },
  harness_link_status: { enabled: false, devices: [] },
  harness_link_settings_get: { enabled: false },
  connectors_bindings_list: [],
  connectors_list: [],
  integrations_catalog_list: catalogSeed.map((record) => ({
    ...record,
    revision: 1,
  })),
  creative_assets_list: [],
  creative_generation_list: [],
  creative_generation_allowance: null,
  creative_generation_proposals: [],
  harness_resolve_configured: null,
  claude_usage: { state: "not-signed-in" },
  harness_resolve_claude: { path: "/usr/local/bin/claude" },
  harness_resolve_codex: { path: "/usr/local/bin/codex" },
  harness_resolve_omp: { path: "/usr/local/bin/omp" },
  github_monocode_star_status: { starred: true },
  control_load: null,
  claude_shell_commands: {},
  // Window chrome and misc
  set_window_glass_enabled: null,
  set_window_background_blur: null,
  set_traffic_lights_visible: null,
  set_dock_badge: null,
  reminder_list: [],
  reminder_register_window: null,
  notes_list: [],
  keybindings_set_overrides: null,
  quit_ready: null,
};

declare global {
  interface Window {
    __HARNESS_IPC_OVERRIDES__?: Record<string, unknown>;
    /** Stateful command handlers a spec installs with `page.addInitScript`. */
    __HARNESS_IPC_HANDLERS__?: Record<string, (args: unknown) => unknown>;
    __HARNESS_IPC_CALLS__?: { cmd: string; args: unknown }[];
  }
}

export function installIpcMocks(): void {
  mockWindows("main");
  window.__HARNESS_IPC_CALLS__ = [];
  mockIPC(
    async (cmd, args) => {
      window.__HARNESS_IPC_CALLS__?.push({ cmd, args });
      const handler = window.__HARNESS_IPC_HANDLERS__?.[cmd];
      if (handler) return structuredClone(await handler(args));
      const overrides = window.__HARNESS_IPC_OVERRIDES__ ?? {};
      if (cmd in overrides) return structuredClone(overrides[cmd]);
      if (cmd === "worker_host_request") {
        const action = (args as { action?: string } | undefined)?.action;
        if (action === "integrations.list") return [];
        return action === "client.status" ? structuredClone(commandFixtures[cmd]) : null;
      }
      if (cmd in commandFixtures) return structuredClone(commandFixtures[cmd]);
      // Unknown commands resolve to null; specs can assert on the call log.
      return null;
    },
    { shouldMockEvents: true },
  );
}
