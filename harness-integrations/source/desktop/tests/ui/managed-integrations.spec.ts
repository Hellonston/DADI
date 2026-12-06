import { test, expect } from "./fixtures";

test("agent-created connection requests a protected key in Integrations and provides host-specific links", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let connected = false;
    const row = () => ({
      id: "fixture-connection",
      hostId: "fixture-vps",
      workerId: "fixture-agent",
      integrationId: "unknown-provider",
      revision: "v1",
      name: "Unknown provider",
      state: connected ? "connected" : "needsKey",
      checkedAt: connected ? 1 : null,
      operations: ["read"],
      setup: {
        label: "Provider API key",
        guideUrl: "https://example.com/account/keys",
        permissions: ["read"],
      },
      probeCost: "Free fixture request",
      actions: [
        {
          label: "Continue with your agent",
          url: "harness://agent?hostId=fixture-vps&workerId=fixture-agent",
        },
      ],
    });
    window.__HARNESS_IPC_HANDLERS__ = {
      worker_host_request: (input: { action: string }) => {
        if (input.action === "integrations.list") return [row()];
        if (input.action === "integrations.connect") {
          connected = true;
          return row();
        }
        return [];
      },
    };
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Projects" })
    .getByRole("button", { name: "Inbox", exact: true })
    .click();
  const hub = page.getByTestId("personal-inbox");
  await hub.getByRole("button", { name: "Integrations", exact: true }).click();
  const row = hub.getByRole("article", { name: "Unknown provider connection" });
  await expect(
    row.getByRole("link", { name: "Create your key" }),
  ).toHaveAttribute("href", "https://example.com/account/keys");
  await expect(
    row.getByRole("link", { name: "Continue with your agent" }),
  ).toHaveAttribute(
    "href",
    "harness://agent?hostId=fixture-vps&workerId=fixture-agent",
  );
  const key = row.getByLabel("Provider API key");
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("fixture-private-key");
  await row.getByRole("button", { name: "Connect and continue" }).click();
  await expect(row.getByRole("status")).toHaveText("Connected");
  await expect(key).toHaveCount(0);
  await expect(hub).not.toContainText("fixture-private-key");
});
