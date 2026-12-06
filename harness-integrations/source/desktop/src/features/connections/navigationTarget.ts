export type IntegrationNavigation = {
  hostId: string;
  view: "integrations" | "messages";
  connectionId?: string;
  workerId?: string;
};
export function parseIntegrationLink(
  value: string,
): IntegrationNavigation | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "harness:" ||
      !["integration", "agent"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      url.pathname
    )
      return null;
    const hostId = url.searchParams.get("hostId");
    const field = url.hostname === "integration" ? "connectionId" : "workerId";
    const id = url.searchParams.get(field);
    if (
      [...url.searchParams.keys()].length !== 2 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(hostId ?? "") ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id ?? "")
    )
      return null;
    return {
      hostId: hostId!,
      view: url.hostname === "integration" ? "integrations" : "messages",
      [field]: id!,
    };
  } catch {
    return null;
  }
}
