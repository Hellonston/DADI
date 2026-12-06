// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ManagedConnections } from "./ManagedConnections";
import { serverQueryClient } from "../../shared/data/serverQueries";
import type { ManagedConnection } from "./managed";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
afterEach(() => {
  serverQueryClient.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("requests the key on the selected host, shows action links, and clears the protected field on submit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const row: ManagedConnection = {
    id: "connection-one",
    hostId: "vps",
    workerId: "sofia",
    integrationId: "fixture",
    revision: "v1",
    name: "Fixture provider",
    state: "needsKey",
    checkedAt: null,
    operations: ["search"],
    setup: {
      label: "API key",
      guideUrl: "https://example.com/keys",
      permissions: ["search.read"],
    },
    probeCost: "One fixture request",
    actions: [
      {
        label: "Continue with your agent",
        url: "harness://agent?hostId=vps&workerId=sofia",
      },
    ],
  };
  let release: (value: ManagedConnection) => void = () => {};
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
    if ((args as { action: string }).action === "integrations.list")
      return [row];
    return new Promise((resolve) => {
      release = resolve as (value: ManagedConnection) => void;
    });
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => {
    root.render(<ManagedConnections hostId="vps" />);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(
    node.querySelector('a[href="https://example.com/keys"]')?.textContent,
  ).toBe("Create your key");
  expect(
    node.querySelector('a[href="harness://agent?hostId=vps&workerId=sofia"]'),
  ).not.toBeNull();
  const input = node.querySelector("input")!;
  expect(input.type).toBe("password");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, "fixture-private-key");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    node
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(invoke).toHaveBeenCalledWith("worker_host_request", {
    action: "integrations.connect",
    expectedHostId: "vps",
    input: {
      connectionId: "connection-one",
      secret: "fixture-private-key",
      requestId: expect.any(String),
    },
  });
  expect(input.value).toBe("");
  expect(node.textContent).not.toContain("fixture-private-key");
  await act(async () => {
    release({ ...row, state: "connected" });
  });
  await act(async () => root.unmount());
});
