import { invoke } from "@tauri-apps/api/core";

export type ManagedConnection = {
  id: string;
  hostId: string;
  workerId: string;
  integrationId: string;
  revision: string;
  name: string;
  state:
    | "needsKey"
    | "checking"
    | "connected"
    | "disconnected"
    | "expired"
    | "scopeDenied"
    | "quotaReached"
    | "unavailable";
  checkedAt: number | null;
  operations: string[];
  setup: { label: string; guideUrl: string; permissions: string[] };
  probeCost: string;
  actions: { label: string; url: string }[];
};

export async function managedConnections(
  hostId: string | null,
  action: "list",
  input: Record<string, never>,
): Promise<ManagedConnection[]>;
export async function managedConnections(
  hostId: string | null,
  action: "connect" | "check" | "disconnect",
  input: { connectionId: string; secret?: string; requestId?: string },
): Promise<ManagedConnection>;
export async function managedConnections(
  hostId: string | null,
  action: string,
  input: object,
): Promise<ManagedConnection[] | ManagedConnection> {
  const value: unknown = await invoke("worker_host_request", {
    action: `integrations.${action}`,
    input:
      action === "list" ? input : { requestId: crypto.randomUUID(), ...input },
    expectedHostId: hostId ?? "local",
  });
  const valid = (entry: unknown): entry is ManagedConnection => {
    if (!entry || typeof entry !== "object") return false;
    const row = entry as ManagedConnection;
    return (
      typeof row.id === "string" &&
      typeof row.hostId === "string" &&
      (hostId === null || row.hostId === hostId) &&
      typeof row.integrationId === "string" &&
      typeof row.name === "string" &&
      [
        "needsKey",
        "checking",
        "connected",
        "disconnected",
        "expired",
        "scopeDenied",
        "quotaReached",
        "unavailable",
      ].includes(row.state) &&
      Array.isArray(row.operations) &&
      row.operations.every((item) => typeof item === "string") &&
      typeof row.setup?.label === "string" &&
      typeof row.setup.guideUrl === "string" &&
      Array.isArray(row.setup.permissions) &&
      typeof row.probeCost === "string" &&
      Array.isArray(row.actions) &&
      row.actions.every(
        (item) =>
          typeof item.label === "string" && typeof item.url === "string",
      )
    );
  };
  if (action === "list" && Array.isArray(value) && value.every(valid))
    return value;
  if (action !== "list" && valid(value)) return value;
  throw new Error("Invalid integration connection response");
}
