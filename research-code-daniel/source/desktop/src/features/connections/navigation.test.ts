import { describe, expect, it } from "vitest";
import { parseIntegrationLink } from "./navigation";

describe("integration navigation", () => {
  it("keeps the host and integration identities together", () => {
    expect(
      parseIntegrationLink(
        "harness://integration?hostId=vps&connectionId=connection-one",
      ),
    ).toEqual({
      hostId: "vps",
      view: "integrations",
      connectionId: "connection-one",
    });
    expect(
      parseIntegrationLink("harness://agent?hostId=vps&workerId=sofia"),
    ).toEqual({ hostId: "vps", view: "messages", workerId: "sofia" });
  });
  it("rejects duplicate identity, credential parameters and other destinations", () => {
    for (const value of [
      "harness://integration?hostId=vps&hostId=mac&connectionId=one",
      "harness://integration?hostId=vps&connectionId=one&secret=private",
      "https://example.com?hostId=vps&connectionId=one",
      "harness://integration/other?hostId=vps&connectionId=one",
      "harness://integration?hostId=vps&connectionId=../other",
      "harness://agent?hostId=vps&connectionId=one",
    ])
      expect(parseIntegrationLink(value)).toBeNull();
  });
});
