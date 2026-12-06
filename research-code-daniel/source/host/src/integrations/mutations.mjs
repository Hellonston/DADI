import { createHash } from "node:crypto";
import { invalid, text } from "../workers/validation.mjs";

// Persist only an input digest and public outcomes. Credentials stay in the owner vault.
export class IntegrationMutations {
  constructor(db) {
    this.db = db;
    this.pending = new Set();
    db.exec("CREATE TABLE IF NOT EXISTS integration_mutations(request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, phase TEXT NOT NULL, result TEXT)");
  }
  async run(requestId, action, input, execute) {
    text(requestId, "request id", 500);
    const digest = createHash("sha256").update(JSON.stringify([action, input.connectionId, input.secret ?? null])).digest("hex");
    const previous = this.db.prepare("SELECT * FROM integration_mutations WHERE request_id=?").get(requestId);
    if (previous && previous.digest !== digest) throw invalid("Integration request id collision", "conflict");
    if (this.pending.has(requestId)) throw invalid("Integration request is already running", "conflict");
    if (previous?.phase === "complete") return JSON.parse(previous.result);
    if (previous && previous.phase !== "probed") throw invalid("Connection outcome is uncertain. Check its status before a new connection check.", "conflict");
    if (!previous) this.db.prepare("INSERT INTO integration_mutations VALUES(?,?,?,NULL)").run(requestId, digest, "started");
    this.pending.add(requestId);
    try {
      const checkpoint = (credentialVersion) => this.db.prepare("UPDATE integration_mutations SET phase='probed',result=? WHERE request_id=?").run(JSON.stringify({ credentialVersion }), requestId);
      const result = await execute({ recovered: previous?.phase === "probed", credentialVersion: previous?.result ? JSON.parse(previous.result).credentialVersion : undefined, checkpoint });
      this.db.prepare("UPDATE integration_mutations SET phase='complete',result=? WHERE request_id=?").run(JSON.stringify(result), requestId);
      return result;
    } finally { this.pending.delete(requestId); }
  }
}
