import test from "node:test";
import assert from "node:assert/strict";
import { createMobileCreator } from "../src/mobile-creator.mjs";

test("Creator resolves only project-owned uploads and forwards a stable version receipt", async () => {
  const calls = [];
  const creator = createMobileCreator({
    projects: () => [{ id: "project", path: "/fixture/project" }],
    assets: { get: (id) => ({ id, projectId: id === "foreign" ? "other" : "project" }), filePath: () => "/fixture/upload.txt" },
    owner: async (action, input) => { calls.push({ action, input }); return { asset: { id: "asset", projectId: "desktop-key" } }; },
  });
  await assert.rejects(creator.request("import", { projectId: "project", uploadAssetId: "foreign" }, "receipt"), { code: "forbidden_project" });
  assert.equal(calls.length, 0);
  const result = await creator.request("import", { projectId: "project", uploadAssetId: "upload", baseAssetId: "base", baseSha256: "a".repeat(64), operation: "edit-content" }, "receipt");
  assert.equal(result.asset.projectId, "project");
  assert.deepEqual(calls[0], { action: "creator", input: { projectPath: "/fixture/project", command: { operation: "import", path: "/fixture/upload.txt", version: { operationId: "receipt", operation: "edit-content", baseAssetId: "base", baseSha256: "a".repeat(64) } } } });
});
