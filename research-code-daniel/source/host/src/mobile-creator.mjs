export function createMobileCreator({ assets, projects, owner }) {
  const request = async (operation, input, requestId) => {
    const project = projects().find((entry) => entry.id === input.projectId);
    if (!project?.path) throw Object.assign(new Error("Choose an available Creator project."), { code: "not_found" });
    const command = { operation };
    const fields = { projectPath: project.path, command };
    if (["brief", "submit", "approve", "handoff"].includes(operation)) command.id = input.id;
    if (["submit", "approve", "handoff"].includes(operation)) command.version = input.version;
    if (operation === "approve") command.sha256 = input.sha256;
    if (operation === "handoff") { command.selected = input.selected; command.copy = input.copy; command.requestId = requestId; }
    if (operation === "import") {
      const upload = assets.get(input.uploadAssetId);
      if (upload.projectId !== project.id) throw Object.assign(new Error("Uploaded media belongs to a different project."), { code: "forbidden_project" });
      command.path = assets.filePath(upload.id);
      if (input.baseAssetId || input.baseSha256 || input.operation) {
        if (!input.baseAssetId || !input.baseSha256 || !input.operation) throw Object.assign(new Error("An edited version requires its original asset and hash."), { code: "invalid_params" });
        command.version = { operationId: requestId, operation: input.operation, baseAssetId: input.baseAssetId, baseSha256: input.baseSha256 };
      }
    }
    const value = await owner("creator", fields);
    if (operation === "assets") return value.map((asset) => ({ ...asset, projectId: project.id }));
    if (operation === "import") return { ...value, asset: { ...value.asset, projectId: project.id } };
    return value;
  };
  return {
    request,
    async available() {
      try { return Boolean((await owner("discovery", {})).creator?.inputSchema); }
      catch { return false; }
    },
  };
}
