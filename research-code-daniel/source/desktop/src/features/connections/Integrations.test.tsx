// @vitest-environment happy-dom
import { notifyManager } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { Integrations } from "./Integrations";
import { serverQueryClient } from "../../shared/data/serverQueries";
beforeEach(() => {
  serverQueryClient.clear();
  notifyManager.setScheduler(queueMicrotask);
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("submits one scoped catalog issue and reports a rejected launch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === "integrations_catalog_list"
      ? [
          {
            id: "shopify",
            name: "Shopify",
            category: "Commerce",
            svg: "",
            adapterId: null,
            revision: 1,
          },
        ]
      : [],
  );
  let reject!: (error: Error) => void;
  const fix = vi.fn(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<Integrations onFixIntegration={fix} />));
  const button = [...node.querySelectorAll("button")].find(
    (item) => item.textContent === "Fix with agent",
  )!;
  await act(async () => {
    button.click();
    button.click();
  });
  expect(fix).toHaveBeenCalledTimes(1);
  expect(fix).toHaveBeenCalledWith({
    integrationId: "shopify",
    integrationName: "Shopify",
    state: "notAvailable",
  });
  expect(button.disabled).toBe(true);
  await act(async () => reject(new Error("secret")));
  expect(node.querySelector('[role="alert"]')!.textContent).toContain(
    "Could not start troubleshooting. Try again.",
  );
  expect(node.querySelector('[role="alert"]')!.textContent).not.toContain(
    "secret",
  );
  expect(button.disabled).toBe(false);
  await act(async () => root.unmount());
});

it("recovers a failed catalog read without displaying the native exception", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let fail = true;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "integrations_catalog_list" && fail)
      throw new Error("private native trace /user/token");
    return [];
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<Integrations />));
  expect(node.textContent).toContain("Could not load integrations");
  expect(node.textContent).not.toContain("private");
  fail = false;
  await act(async () => node.querySelector("button")!.click());
  expect(node.querySelector('[role="alert"]')).toBeNull();
  await act(async () => root.unmount());
});

it("merges agent definitions into one catalog without duplicating native integrations", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="4" cy="4" r="3"/></svg>';
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === "integrations_catalog_list"
      ? [
          {
            id: "meta",
            name: "Meta",
            category: "Advertising",
            svg,
            adapterId: "meta",
            revision: 1,
          },
        ]
      : [],
  );
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      <Integrations
        catalog={[
          {
            id: "meta",
            revision: "1",
            name: "Meta",
            category: "Advertising",
            svg,
            driver: "native",
            executable: true,
          },
          {
            id: "research",
            revision: "1",
            name: "Research tool",
            category: "Research",
            svg,
            driver: "http",
            executable: true,
          },
        ]}
      />,
    ),
  );
  const rows = [...node.querySelectorAll(".pi-integration")];
  expect(rows).toHaveLength(2);
  expect(rows.filter((row) => row.textContent?.includes("Meta"))).toHaveLength(
    1,
  );
  expect(rows[1].textContent).toContain("Research tool");
  expect(
    rows[1].querySelector('[role="img"]')?.getAttribute("aria-label"),
  ).toBe("Available to use; account connection unknown");
  expect(rows[1].querySelector("img")?.getAttribute("src")).toMatch(
    /^data:image\/svg\+xml/,
  );
  await act(async () => root.unmount());
});

it("keeps cached catalog rows after a failed read and retries only the read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let fail = false;
  vi.mocked(invoke).mockClear();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "integrations_catalog_list") {
      if (fail) throw new Error("private credential");
      return [
        {
          id: "one",
          name: "One",
          category: "Work",
          svg: "<svg/>",
          adapterId: null,
          revision: 1,
        },
      ];
    }
    return [];
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      <Integrations
        onFixIntegration={() => Promise.reject(new Error("private"))}
      />,
    ),
  );
  await act(async () =>
    [...node.querySelectorAll("button")]
      .find((item) => item.textContent === "Fix with agent")!
      .click(),
  );
  expect(node.textContent).toContain("One");
  expect(node.textContent).not.toContain("private");
  expect(
    vi
      .mocked(invoke)
      .mock.calls.filter(
        ([command]) => command === "integrations_catalog_list",
      ),
  ).toHaveLength(1);
  fail = true;
  await act(async () =>
    [...node.querySelectorAll("button")]
      .find((item) => item.getAttribute("aria-label") === "Refresh catalog")!
      .click(),
  );
  expect(node.textContent).toContain("Could not load integrations");
  expect(node.textContent).toContain("One");
  expect(node.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
    "Connection status unknown",
  );
  fail = false;
  await act(async () =>
    [...node.querySelectorAll("button")]
      .find((item) => item.textContent === "Retry")!
      .click(),
  );
  expect(node.textContent).not.toContain("Could not load integrations");
  expect(node.textContent).toContain("One");
  await act(async () => root.unmount());
});

it("reuses loaded server data after navigating away and refreshes only on request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(invoke).mockClear();
  vi.mocked(invoke).mockResolvedValue([]);
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<Integrations />));
  await act(async () => root.render(null));
  await act(async () => root.render(<Integrations />));
  expect(
    vi
      .mocked(invoke)
      .mock.calls.filter(([name]) => name === "integrations_catalog_list"),
  ).toHaveLength(1);
  const refresh = node.querySelector<HTMLButtonElement>(
    '[aria-label="Refresh catalog"]',
  )!;
  expect(refresh.textContent).toBe("");
  expect(refresh.querySelector("svg")).not.toBeNull();
  await act(async () => refresh.click());
  expect(
    vi
      .mocked(invoke)
      .mock.calls.filter(([name]) => name === "integrations_catalog_list"),
  ).toHaveLength(2);
  await act(async () => root.unmount());
});

it("waits for the scoped catalog and never reads local accounts for a remote computer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(invoke).mockClear();
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      <Integrations hostId="remote" catalogState={{ status: "loading" }} />,
    ),
  );
  expect(
    node.querySelector('[aria-label="Loading integrations"]'),
  ).not.toBeNull();
  expect(node.textContent).not.toContain("No integrations yet");
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it.each(["cli", "mcp"] as const)(
  "shows one checked %s connection when its catalog definition also exists",
  async (driver) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const row = {
      id: "connection",
      hostId: "vps",
      workerId: "agent",
      integrationId: "custom",
      revision: "v1",
      name: "Custom tool",
      state: "connected",
      checkedAt: 1,
      operations: ["read"],
      setup: {
        label: "API key",
        guideUrl: "https://example.com/keys",
        permissions: ["read"],
      },
      probeCost: "Free check",
      actions: [],
    };
    vi.mocked(invoke).mockImplementation(async (_command, args) =>
      (args as { action?: string })?.action === "integrations.list"
        ? [row]
        : [],
    );
    const node = document.createElement("div");
    const root = createRoot(node);
    await act(async () =>
      root.render(
        <Integrations
          hostId="vps"
          catalog={[
            {
              id: "custom",
              revision: "v1",
              name: "Custom tool",
              category: "Work",
              svg: "<svg/>",
              driver,
              executable: true,
            },
          ]}
        />,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(node.querySelectorAll(".pi-integration")).toHaveLength(1);
    expect(node.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      "Connected",
    );
    expect(node.textContent).not.toContain("account connection unknown");
    await act(async () => root.unmount());
  },
);
