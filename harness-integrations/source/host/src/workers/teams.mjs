import { randomUUID } from "node:crypto";
import { invalid, object, text } from "./validation.mjs";
import { TEAM_ACTIONS } from "../../../protocol/src/teams.mjs";

export const teamDiscovery = TEAM_ACTIONS;

function turnState(turn, states) {
  if (turn.cancelled) return "cancelled";
  if (turn.dispatchError) return "blocked";
  if (Object.keys(turn.children).length < turn.memberIds.length) return "pending";
  if (states.length !== turn.memberIds.length) return "blocked";
  if (states.every((value) => value === "succeeded")) return "succeeded";
  if (states.some((value) => value === "running" || value === "queued")) return "running";
  return "failed";
}

export class TeamRuntime {
  constructor({ workers, now = Date.now }) {
    this.workers = workers;
    this.store = workers.store;
    this.now = now;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS teams(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, team_id TEXT NOT NULL REFERENCES teams(id), user_id TEXT NOT NULL, data TEXT NOT NULL);
    `);
  }

  members(userId, memberIds, includeRemoved = false) {
    if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 20 || new Set(memberIds).size !== memberIds.length) {
      throw invalid("Choose between one and twenty distinct agents");
    }
    return memberIds.map((id) => this.store.worker(userId, text(id, "member id"), includeRemoved));
  }

  team(userId, teamId) {
    const row = this.store.db.prepare("SELECT data FROM teams WHERE id=? AND user_id=?").get(teamId, userId);
    if (!row) throw invalid("Team was not found", "not_found");
    return JSON.parse(row.data);
  }

  turns(userId, teamId) {
    this.team(userId, teamId);
    return this.store.db.prepare("SELECT data FROM team_turns WHERE team_id=? AND user_id=? ORDER BY seq").all(teamId, userId).map((row) => JSON.parse(row.data));
  }

  turn(userId, teamId, turnId) {
    this.team(userId, teamId);
    const row = this.store.db.prepare("SELECT data FROM team_turns WHERE id=? AND team_id=? AND user_id=?").get(turnId, teamId, userId);
    if (!row) throw invalid("Team message was not found", "not_found");
    return JSON.parse(row.data);
  }

  saveTurn(turn) {
    this.store.db.prepare("UPDATE team_turns SET data=? WHERE id=? AND user_id=?").run(JSON.stringify(turn), turn.id, turn.userId);
  }

  list(input) {
    object(input, ["userId"]);
    const userId = text(input.userId, "user id");
    return this.store.db.prepare("SELECT data FROM teams WHERE user_id=? ORDER BY rowid").all(userId).map((row) => JSON.parse(row.data)).filter((team) => !team.archivedAt);
  }

  create(input) {
    object(input, ["userId", "requestId", "name", "memberIds"]);
    const userId = text(input.userId, "user id");
    const requestId = text(input.requestId, "request id");
    const name = text(input.name, "team name", 200).trim();
    const memberIds = this.members(userId, input.memberIds).map((member) => member.id);
    return this.store.receipt(userId, requestId, "team.create", { name, memberIds }, () => {
      const team = { id: randomUUID(), name, memberIds, paused: false, createdAt: this.now() };
      this.store.db.prepare("INSERT INTO teams(id,user_id,data) VALUES(?,?,?)").run(team.id, userId, JSON.stringify(team));
      return team;
    });
  }

  configure(input) {
    object(input, ["userId", "requestId", "teamId", "name", "memberIds"]);
    const userId = text(input.userId, "user id");
    const requestId = text(input.requestId, "request id");
    const teamId = text(input.teamId, "team id");
    if (this.team(userId, teamId).archivedAt) throw invalid("Team is archived", "conflict");
    const name = text(input.name, "team name", 200).trim();
    const memberIds = this.members(userId, input.memberIds).map((member) => member.id);
    return this.store.receipt(userId, requestId, "team.configure", { teamId, name, memberIds }, () => {
      const team = { ...this.team(userId, teamId), name, memberIds, updatedAt: this.now() };
      this.store.db.prepare("UPDATE teams SET data=? WHERE id=? AND user_id=?").run(JSON.stringify(team), teamId, userId);
      return team;
    });
  }

  submit(input) {
    object(input, ["userId", "requestId", "teamId", "content"]);
    const userId = text(input.userId, "user id");
    const requestId = text(input.requestId, "request id");
    const teamId = text(input.teamId, "team id");
    const content = text(input.content, "message", 1000000);
    if (this.team(userId, teamId).archivedAt) throw invalid("Team is archived", "conflict");
    const accepted = this.store.receipt(userId, requestId, "team.submit", { teamId, content }, () => {
      const team = this.team(userId, teamId);
      const members = this.members(userId, team.memberIds);
      for (const member of members) this.workers.checkAccount(userId, member);
      const turn = { id: randomUUID(), userId, teamId, content, memberIds: members.map((member) => member.id), children: {}, cancelled: false, createdAt: this.now() };
      this.store.db.prepare("INSERT INTO team_turns(id,team_id,user_id,data) VALUES(?,?,?,?)").run(turn.id, teamId, userId, JSON.stringify(turn));
      return { turnId: turn.id };
    });
    this.dispatch(userId, teamId, accepted.turnId);
    return accepted;
  }

  dispatch(userId, teamId, turnId) {
    const team = this.team(userId, teamId);
    const turn = this.turn(userId, teamId, turnId);
    if (team.paused || turn.cancelled) return;
    for (const memberId of turn.memberIds) {
      if (turn.children[memberId]) continue;
      try {
        const member = this.store.worker(userId, memberId);
        this.workers.checkAccount(userId, member);
        turn.children[memberId] = this.workers.submit({
          userId,
          workerId: memberId,
          requestId: `team:${turn.id}:${memberId}`,
          content: turn.content,
          references: { conversationId: teamId, taskId: turn.id },
        });
        delete turn.dispatchError;
      } catch (error) {
        turn.dispatchError = error.message;
        this.saveTurn(turn);
        return;
      }
      this.saveTurn(turn);
    }
  }

  view(input) {
    object(input, ["userId", "teamId"]);
    const userId = text(input.userId, "user id");
    const teamId = text(input.teamId, "team id");
    const team = this.team(userId, teamId);
    const members = this.members(userId, team.memberIds, true);
    const messages = [];
    const runs = [];
    const turns = this.turns(userId, teamId).map((turn) => {
      messages.push({ id: turn.id, role: "user", content: turn.content, createdAt: turn.createdAt });
      for (const [workerId, child] of Object.entries(turn.children)) {
        const detail = this.workers.view({ userId, workerId });
        const run = detail.runs.find((entry) => entry.id === child.runId);
        if (run) runs.push({ ...run, workerId, turnId: turn.id });
        messages.push(...detail.messages.filter((entry) => entry.role === "assistant" && entry.runId === child.runId));
      }
      const states = runs.filter((run) => run.turnId === turn.id).map((run) => run.state);
      const state = turnState(turn, states);
      return { id: turn.id, createdAt: turn.createdAt, state, ...(turn.dispatchError ? { error: turn.dispatchError } : {}) };
    });
    messages.sort((left, right) => left.createdAt - right.createdAt);
    return { team, members, messages, runs, turns };
  }

  pause(input) {
    object(input, ["userId", "teamId", "paused"]);
    const userId = text(input.userId, "user id");
    const teamId = text(input.teamId, "team id");
    if (typeof input.paused !== "boolean") throw invalid("Invalid pause state");
    const current = this.team(userId, teamId);
    if (current.archivedAt) throw invalid("Team is archived", "conflict");
    const team = { ...current, paused: input.paused };
    this.store.tx(() => this.store.db.prepare("UPDATE teams SET data=? WHERE id=? AND user_id=?").run(JSON.stringify(team), teamId, userId));
    if (!team.paused) {
      for (const turn of this.turns(userId, teamId)) this.dispatch(userId, teamId, turn.id);
    }
    return team;
  }

  archive(input) {
    object(input, ["userId", "teamId"]);
    const userId = text(input.userId, "user id");
    const teamId = text(input.teamId, "team id");
    const current = this.team(userId, teamId);
    const team = { ...current, paused: true, archivedAt: current.archivedAt ?? this.now() };
    this.store.tx(() => this.store.db.prepare("UPDATE teams SET data=? WHERE id=? AND user_id=?").run(JSON.stringify(team), teamId, userId));
    for (const turn of this.view({ userId, teamId }).turns) {
      if (["pending", "running", "blocked"].includes(turn.state)) this.cancel({ userId, teamId, turnId: turn.id });
    }
    return team;
  }

  cancel(input) {
    object(input, ["userId", "teamId", "turnId"]);
    const userId = text(input.userId, "user id");
    const teamId = text(input.teamId, "team id");
    const turn = this.turn(userId, teamId, text(input.turnId, "team message id"));
    turn.cancelled = true;
    this.saveTurn(turn);
    for (const [workerId, child] of Object.entries(turn.children)) {
      this.workers.cancel({ userId, workerId, runId: child.runId });
    }
    return this.view({ userId, teamId });
  }

  retry(input) {
    object(input, ["userId", "requestId", "teamId", "turnId"]);
    const userId = text(input.userId, "user id");
    const requestId = text(input.requestId, "request id");
    const teamId = text(input.teamId, "team id");
    const team = this.team(userId, teamId);
    const turn = this.turn(userId, teamId, text(input.turnId, "team message id"));
    if (team.paused || turn.cancelled) throw invalid("Resume the team or send a new message before retrying", "conflict");
    const retries = [];
    for (const [workerId, child] of Object.entries(turn.children)) {
      const detail = this.workers.view({ userId, workerId });
      const run = detail.runs.find((entry) => entry.id === child.runId);
      if (run && (["failed", "interrupted"].includes(run.state) || (run.state === "blocked" && run.result?.code === "workspace_unavailable"))) {
        if (detail.deliveries.some((delivery) => delivery.runId === run.id && ["pending", "delivered", "ambiguous"].includes(delivery.state))) {
          throw invalid(`Review uncertain delivery for ${detail.worker.name} before retrying`, "conflict");
        }
        this.workers.checkAccount(userId, detail.worker);
        retries.push({ userId, workerId, runId: child.runId, requestId: `team-retry:${requestId}:${workerId}` });
      }
    }
    this.dispatch(userId, teamId, turn.id);
    for (const retry of retries) this.workers.retry(retry);
    return this.view({ userId, teamId });
  }

  recover() {
    const rows = this.store.db.prepare("SELECT user_id,data FROM team_turns ORDER BY seq").all();
    for (const row of rows) {
      const turn = JSON.parse(row.data);
      if (turn.cancelled) this.cancel({ userId: row.user_id, teamId: turn.teamId, turnId: turn.id });
      else if (Object.keys(turn.children).length < turn.memberIds.length) this.dispatch(row.user_id, turn.teamId, turn.id);
    }
  }
}
