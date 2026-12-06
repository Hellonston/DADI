import {
  ManagedConnections,
  useManagedConnections,
} from "./ManagedConnections";
import { useRef, useState } from "react";
import { IntegrationStatus, integrationStatus } from "./IntegrationStatus";
import { useOnlineStatus } from "../../shared/hooks/useOnlineStatus";
import { PanelSkeleton } from "../../shared/ui/PanelSkeleton";
import { IllustratedEmptyState } from "../../shared/ui/IllustratedEmptyState";
import { Link, RefreshCw } from "../../shared/ui/icons";
import { ManageIntegration } from "./ManageIntegration";
import type { IntegrationIssue, IntegrationRecord } from "./types";
import "./integrations.css";
import { ActionNotice } from "../../shared/ui/ActionNotice";
import { useIntegrationResources } from "./useIntegrationResources";
import type { CatalogLoadState } from "../personal-inbox/workerUi";
import type { CatalogItem } from "../../platform/tauri/workerHost";

type IntegrationRow = Pick<
  IntegrationRecord,
  "id" | "name" | "category" | "svg" | "adapterId"
> & { executable?: boolean };

function mergeCatalog(
  records: IntegrationRecord[],
  catalog: CatalogItem[],
): IntegrationRow[] {
  const rows = new Map<string, IntegrationRow>(
    records.map((record) => [record.id, record]),
  );
  for (const item of catalog) {
    const existing = rows.get(item.id);
    if (item.svg || existing)
      rows.set(item.id, {
        id: item.id,
        name: existing?.name ?? item.name,
        category: existing?.category ?? item.category ?? "",
        svg: existing?.svg ?? item.svg!,
        adapterId: existing?.adapterId ?? item.adapterId ?? null,
        executable:
          ["http", "mcp", "cli"].includes(item.driver ?? "") &&
          item.executable === true,
      });
  }
  return [...rows.values()];
}

export function Integrations({
  onFixIntegration,
  catalog = [],
  hostId = null,
  catalogState = { status: "ready" },
  onRefresh,
  selectedConnectionId,
}: {
  onFixIntegration?: (issue: IntegrationIssue) => void | Promise<void>;
  catalog?: CatalogItem[];
  hostId?: string | null;
  catalogState?: CatalogLoadState;
  onRefresh?: () => Promise<void>;
  selectedConnectionId?: string;
} = {}) {
  const resource = useIntegrationResources(hostId);
  const records = resource.data?.records ?? [];
  const connectors = resource.data?.connectors ?? [];
  const markStale = (id: string) => {
    void resource.updateConnectors((list) =>
      list.map((item) =>
        item.id === id
          ? { ...item, status: { ...item.status, stale: true } }
          : item,
      ),
    );
  };
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const readError =
    (hostId === null && resource.isError) || catalogState.status === "failed";
  const loaded =
    (hostId !== null || resource.data !== undefined) &&
    catalogState.status !== "loading";
  const managed = useManagedConnections(hostId, loaded);
  const rows = mergeCatalog(records, catalog).filter(
    (record) =>
      !managed.data?.some(
        (connection) => connection.integrationId === record.id,
      ),
  );
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        hostId === null
          ? resource.refetch({ cancelRefetch: false })
          : Promise.resolve(),
        onRefresh?.(),
      ]);
    } catch {
      // Each read retains its last confirmed data and reports its own failure.
    } finally {
      setRefreshing(false);
    }
  };
  const online = useOnlineStatus();
  const pendingFix = useRef(new Set<string>());
  const [pending, setPending] = useState<string[]>([]);
  const fixUnavailable = async (record: IntegrationRow) => {
    if (!onFixIntegration || pendingFix.current.has(record.id)) return;
    pendingFix.current.add(record.id);
    setPending([...pendingFix.current]);
    try {
      await onFixIntegration({
        integrationId: record.id,
        integrationName: record.name,
        state: "notAvailable",
      });
    } catch {
      setError("Could not start troubleshooting. Try again.");
    } finally {
      pendingFix.current.delete(record.id);
      setPending([...pendingFix.current]);
    }
  };
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="pi-integrations" aria-label="Integrations">
      <div className="pi-integrations-heading">
        <h2>Integrations</h2>
        <button
          className="pi-integrations-refresh"
          aria-label="Refresh catalog"
          title="Refresh catalog"
          disabled={refreshing || resource.isFetching}
          aria-busy={refreshing || resource.isFetching}
          onClick={() => void refresh()}
        >
          <RefreshCw size={17} aria-hidden="true" />
        </button>
      </div>
      {loaded && (
        <ManagedConnections hostId={hostId} selectedId={selectedConnectionId} />
      )}
      {error && <ActionNotice message={error} />}
      {!loaded && !readError && (
        <PanelSkeleton label="Loading integrations" layout="list" />
      )}
      {readError && (
        <IllustratedEmptyState
          compact
          icon={Link}
          title="Could not load integrations"
          description="Try again to check the catalog."
        >
          <button onClick={() => void refresh()}>Retry</button>
        </IllustratedEmptyState>
      )}
      {loaded && !readError && rows.length === 0 && !managed.data?.length && (
        <IllustratedEmptyState
          compact
          icon={Link}
          title="No integrations yet"
        />
      )}
      {rows.map((record) => {
        const connector = connectors.find(
          (item) => item.id === record.adapterId,
        );
        const available = connector?.available === true;
        return (
          <div className="pi-integration" key={record.id}>
            <div className="pi-integration-row">
              <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(record.svg)}`}
                alt=""
              />
              <div className="pi-integration-identity">
                <strong>{record.name}</strong>
                <small>{record.category}</small>
              </div>
              <IntegrationStatus
                status={integrationStatus(
                  connector,
                  record.executable === true,
                  online,
                  readError,
                )}
              />
              {!available && !record.executable && onFixIntegration && (
                <button
                  disabled={pending.includes(record.id)}
                  onClick={() => void fixUnavailable(record)}
                >
                  Fix with agent
                </button>
              )}
              {available && (
                <button
                  aria-expanded={open === record.id}
                  onClick={() => setOpen(open === record.id ? null : record.id)}
                >
                  {open === record.id ? "Close" : "Manage"}
                </button>
              )}
            </div>
            {available && open === record.id && (
              <ManageIntegration
                connector={connector}
                onChanged={(list) => void resource.updateConnectors(() => list)}
                onRefreshFailed={markStale}
                onFixIntegration={onFixIntegration}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}
