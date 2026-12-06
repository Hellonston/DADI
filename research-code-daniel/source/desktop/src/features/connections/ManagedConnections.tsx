import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { serverKeys, serverQueryClient } from "../../shared/data/serverQueries";
import { managedConnections, type ManagedConnection } from "./managed";
import { IntegrationStatus } from "./IntegrationStatus";

const labels = {
  needsKey: "Enter your key to continue.",
  checking: "Checking access…",
  connected: "Connected",
  disconnected: "Disconnected",
  expired: "Replace the expired key.",
  scopeDenied: "Check the key's permissions.",
  quotaReached: "Check your provider quota, then retry.",
  unavailable: "Check your key and provider connection, then retry.",
};

export function useManagedConnections(hostId: string | null, enabled = true) {
  return useQuery(
    {
      queryKey: serverKeys.host(hostId, "integration-connections"),
      queryFn: () => managedConnections(hostId, "list", {}),
      enabled,
      refetchInterval: enabled ? 3000 : false,
    },
    serverQueryClient,
  );
}

export function ManagedConnections({
  hostId,
  selectedId,
}: {
  hostId: string | null;
  selectedId?: string;
}) {
  const resource = useManagedConnections(hostId);
  useEffect(() => {
    if (selectedId && resource.data?.some((row) => row.id === selectedId))
      document
        .getElementById(`connection-${selectedId}`)
        ?.scrollIntoView({ block: "center" });
  }, [selectedId, resource.data]);
  if (!resource.data?.length)
    return resource.isError ? (
      <p role="status">
        Could not check integration requests.{" "}
        <button onClick={() => void resource.refetch()}>Retry</button>
      </p>
    ) : null;
  return (
    <section aria-label="Agent integration requests">
      {resource.data.map((row) => (
        <Connection
          key={row.id}
          row={row}
          hostId={hostId}
          onChanged={() => void resource.refetch()}
        />
      ))}
    </section>
  );
}

function Connection({
  row,
  hostId,
  onChanged,
}: {
  row: ManagedConnection;
  hostId: string | null;
  onChanged: () => void;
}) {
  const [key, setKey] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const act = async (action: "connect" | "check" | "disconnect") => {
    if (pending) return;
    setPending(true);
    setError("");
    const secret = key;
    setKey("");
    try {
      await managedConnections(hostId, action, {
        connectionId: row.id,
        ...(action === "connect" ? { secret } : {}),
      });
      onChanged();
    } catch {
      setError(
        "Could not complete this action. Check the connection and try again.",
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <article
      id={`connection-${row.id}`}
      className="pi-integration"
      aria-label={`${row.name} connection`}
    >
      <div className="pi-integration-row">
        <strong>{row.name}</strong>
        <IntegrationStatus
          status={
            row.state === "needsKey" || row.state === "disconnected"
              ? "unconfigured"
              : row.state === "checking"
                ? "connecting"
                : row.state
          }
        />
      </div>
      <p role="status">{labels[row.state]}</p>
      {row.checkedAt && (
        <small>Last checked: {new Date(row.checkedAt).toLocaleString()}</small>
      )}
      <ul>
        <li>
          Required access:{" "}
          {row.setup.permissions.join(", ") || row.operations.join(", ")}.
        </li>
        {row.state !== "connected" && (
          <li>
            <a
              href={row.setup.guideUrl}
              onClick={(event) => {
                event.preventDefault();
                void openUrl(row.setup.guideUrl);
              }}
            >
              Create your key
            </a>{" "}
            on the provider website.
          </li>
        )}
        <li>Connection check: {row.probeCost}</li>
      </ul>
      {row.state !== "connected" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void act("connect");
          }}
        >
          <label>
            {row.setup.label}
            <input
              type="password"
              autoComplete="off"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              disabled={pending}
            />
          </label>
          <button type="submit" disabled={!key.trim() || pending}>
            Connect and continue
          </button>
        </form>
      )}
      {["unavailable", "quotaReached", "scopeDenied"].includes(row.state) && (
        <button disabled={pending} onClick={() => void act("check")}>
          Retry connection check
        </button>
      )}
      {row.state === "connected" && (
        <>
          <button disabled={pending} onClick={() => void act("check")}>
            Check connection
          </button>
          <button disabled={pending} onClick={() => void act("disconnect")}>
            Disconnect
          </button>
        </>
      )}
      <ul>
        {row.actions
          .filter((action) => action.label === "Continue with your agent")
          .map((action) => (
            <li key={action.url}>
              <a href={action.url}>{action.label}</a>
            </li>
          ))}
      </ul>
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
