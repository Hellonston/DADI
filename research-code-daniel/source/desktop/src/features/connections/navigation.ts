import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { hostConnections } from "../../platform/tauri/hostConnections";
import { setHostCatalog } from "../devices/hostCatalog";

export {
  parseIntegrationLink,
  type IntegrationNavigation,
} from "./navigationTarget";
import {
  parseIntegrationLink,
  type IntegrationNavigation,
} from "./navigationTarget";

export async function selectIntegrationHost(
  destination: IntegrationNavigation,
) {
  const hosts = await hostConnections("status", {});
  const local = await invoke<{ hostId: string }>("worker_host_request", {
    action: "host.status",
    input: {},
    expectedHostId: "local",
  });
  const hostId =
    destination.hostId === local.hostId ? null : destination.hostId;
  if (hostId !== null && !hosts.hosts.some((host) => host.id === hostId))
    throw new Error("This computer is not connected");
  if (hosts.selectedHostId !== hostId)
    setHostCatalog(await hostConnections("select", { hostId }));
}

export function useIntegrationNavigation(
  navigate: (target: IntegrationNavigation) => Promise<void>,
) {
  const [error, setError] = useState<string>();
  useEffect(() => {
    const click = (event: MouseEvent) => {
      const target =
        event.target instanceof Element ? event.target.closest("a") : null;
      if (!target?.href.startsWith("harness:")) return;
      const destination = parseIntegrationLink(target.href);
      if (!destination) return;
      event.preventDefault();
      setError(undefined);
      void navigate(destination).catch(() =>
        setError(
          "Could not open this link. Check that its computer is connected.",
        ),
      );
    };
    document.addEventListener("click", click, true);
    return () => document.removeEventListener("click", click, true);
  }, [navigate]);
  return error;
}
