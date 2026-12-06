import { chromium } from "playwright-core";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const snapshot = (value) => structuredClone(value);
const key = (...parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const required = (value, name) => {
  if (typeof value !== "string" || !value.trim() || value.length > 1024)
    throw new Error(`Invalid ${name}`);
  return value;
};

async function captureFrame(page, options = { type: "png" }) {
  await page.bringToFront();
  try {
    return await page.screenshot({ ...options, timeout: 5000 });
  } catch (error) {
    if (
      !String(error?.message).includes(
        "Page.captureScreenshot): Unable to capture screenshot",
      )
    )
      throw error;
    await page.waitForLoadState("domcontentloaded", { timeout: 5000 });
    await page.bringToFront();
    return page.screenshot({ ...options, timeout: 5000 });
  }
}

/**
 * Managed headless browser. authorize receives {userId, workerId, runId, action}
 * on every call and must return true. A lease binds one run to one worker profile.
 * Artifact identifiers are opaque. Callers cannot supply filesystem paths.
 */
export class BrowserEngine {
  constructor({ root, authorize }) {
    required(root, "root");
    if (typeof authorize !== "function")
      throw new Error("Browser authorization adapter is required");
    this.root = root;
    this.authorize = authorize;
    this.profiles = new Map();
    this.sessions = new Map();
    this.opening = new Set();
    this.owners = new Set();
    this.lastFrames = new Map();
    this.closed = false;
  }

  async permit(identity, action) {
    for (const field of ["userId", "workerId", "runId"])
      required(identity[field], field);
    if (this.closed) throw new Error("Browser closed");
    const allowed = await this.authorize({ ...identity, action });
    if (this.closed) throw new Error("Browser closed");
    if (allowed !== true) throw new Error("Browser access denied");
  }

  async open(input) {
    const identity = snapshot(input);
    await this.permit(identity, "open");
    const profileKey = key(identity.userId, identity.workerId);
    if (this.owners.has(profileKey))
      throw new Error("Browser profile already owned");
    this.owners.add(profileKey);
    const opening = this.createSession(identity, profileKey);
    this.opening.add(opening);
    try {
      return await opening;
    } catch (error) {
      this.owners.delete(profileKey);
      throw error;
    } finally {
      this.opening.delete(opening);
    }
  }

  async createSession(identity, profileKey) {
    let pending = this.profiles.get(profileKey);
    if (!pending) {
      pending = (async () => {
        const directory = join(this.root, "profiles", profileKey);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (this.closed) throw new Error("Browser closed");
        return chromium.launchPersistentContext(directory, {
          headless: true,
          chromiumSandbox: true,
          acceptDownloads: true,
          viewport: { width: 1280, height: 800 },
        });
      })();
      this.profiles.set(profileKey, pending);
      pending.catch(() => {
        if (this.profiles.get(profileKey) === pending)
          this.profiles.delete(profileKey);
      });
    }
    const context = await pending;
    if (this.closed) throw new Error("Browser closed");
    const page = await context.newPage();
    if (this.closed) {
      await page.close();
      throw new Error("Browser closed");
    }
    const sessionId = randomUUID();
    const session = {
      identity,
      profileKey,
      context,
      page,
      generation: 1,
      owner: null,
      tail: Promise.resolve(),
      artifacts: new Map(),
      closed: false,
      activity: null,
      observation: null,
    };
    this.sessions.set(sessionId, session);
    return { sessionId, generation: session.generation };
  }

  async get(identity, sessionId, action) {
    await this.permit(identity, action);
    const session = this.sessions.get(required(sessionId, "session id"));
    if (
      !session ||
      session.closed ||
      ["userId", "workerId", "runId"].some(
        (k) => session.identity[k] !== identity[k],
      )
    )
      throw new Error("Browser session denied");
    return session;
  }

  enqueue(session, task) {
    const result = session.tail.then(task);
    session.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async execute(identityInput, leaseInput, commandInput) {
    const identity = snapshot(identityInput);
    const lease = snapshot(leaseInput);
    const command = snapshot(commandInput);
    const session = await this.get(
      identity,
      lease.sessionId,
      command?.type ?? "command",
    );
    if (!command || typeof command.type !== "string")
      throw new Error("Invalid browser command");
    const generation = lease.generation;
    const actor = lease.viewerId ?? null;
    if (generation !== session.generation || actor !== session.owner)
      throw new Error("Stale or denied browser lease");
    return this.enqueue(session, async () => {
      await this.permit(identity, command.type);
      if (
        session.closed ||
        generation !== session.generation ||
        actor !== session.owner
      )
        throw new Error("Stale or denied browser lease");
      const page = session.page;
      const activity = !["inspect", "frame", "screenshot"].includes(command.type)
        ? { type: command.type, actor: actor ? "human" : "agent", status: "running", startedAt: Date.now() }
        : null;
      if (activity) session.activity = activity;
      try {
        switch (command.type) {
        case "navigate": {
          const url = new URL(required(command.url, "url"));
          if (!["http:", "https:"].includes(url.protocol))
            throw new Error("Unsupported browser URL");
          await page.goto(url.href, { waitUntil: "domcontentloaded" });
          return { url: page.url(), title: await page.title() };
        }
        case "inspect":
          return {
            url: page.url(),
            title: await page.title(),
            text: (await page.locator("body").innerText()).slice(0, 100000),
          };
        case "frame":
          return {
            data: (await captureFrame(page)).toString("base64"),
            mediaType: "image/png",
            ...page.viewportSize(),
            url: page.url(),
            title: await page.title(),
          };
        case "pointer": {
          const { width, height } = page.viewportSize();
          if (
            !Number.isFinite(command.x) ||
            !Number.isFinite(command.y) ||
            command.x < 0 ||
            command.y < 0 ||
            command.x >= width ||
            command.y >= height
          )
            throw new Error("Invalid pointer position");
          await page.mouse.click(command.x, command.y);
          return {};
        }
        case "text":
          if (typeof command.text !== "string" || command.text.length > 100000)
            throw new Error("Invalid text");
          else {
            await page.keyboard.insertText(command.text);
            return {};
          }
        case "click":
          await page.locator(required(command.selector, "selector")).click();
          return {};
        case "type":
          await page
            .locator(required(command.selector, "selector"))
            .fill(String(command.text ?? ""));
          return {};
        case "key":
          await page.keyboard.press(required(command.key, "key"));
          return {};
        case "scroll":
          await page.mouse.wheel(
            Number(command.x) || 0,
            Number(command.y) || 0,
          );
          return {};
        case "screenshot":
          return this.save(
            session,
            await page.screenshot({ type: "png" }),
            "image/png",
          );
        case "download": {
          const [download] = await Promise.all([
            page.waitForEvent("download"),
            page.locator(required(command.selector, "selector")).click(),
          ]);
          const path = await download.path();
          if (!path) throw new Error("Download failed");
          return this.save(
            session,
            await readFile(path),
            "application/octet-stream",
            download.suggestedFilename(),
          );
        }
        default:
          throw new Error("Unknown browser command");
        }
        if (activity) activity.status = "completed";
      } catch (error) {
        if (activity) activity.status = "failed";
        throw error;
      } finally {
        if (activity) {
          if (activity.status === "running") activity.status = "completed";
          activity.finishedAt = Date.now();
        }
      }
    });
  }

  async save(session, bytes, mediaType, name) {
    const artifactId = randomUUID();
    const directory = join(
      this.root,
      "artifacts",
      key(session.identity.userId, session.identity.workerId),
    );
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const { writeFile } = await import("node:fs/promises");
    const path = join(directory, artifactId);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    session.artifacts.set(artifactId, { path, mediaType, name });
    return { artifactId, mediaType, name, size: bytes.length };
  }

  async resume(input, sessionId) {
    const identity = snapshot(input);
    const session = await this.get(identity, sessionId, "resume");
    if (session.owner !== null || session.runEnded)
      throw new Error("Browser control denied");
    return { sessionId, generation: session.generation };
  }

  async artifact(input, sessionId, artifactId) {
    const identity = snapshot(input);
    const session = await this.get(identity, sessionId, "artifact");
    const artifact = session.artifacts.get(required(artifactId, "artifact id"));
    if (!artifact) throw new Error("Browser artifact denied");
    return {
      bytes: await readFile(artifact.path),
      mediaType: artifact.mediaType,
      name: artifact.name,
    };
  }

  async take(input, sessionId, viewerId) {
    const identity = snapshot(input);
    const session = await this.get(identity, sessionId, "take");
    required(viewerId, "viewer id");
    if (session.owner && session.owner !== viewerId)
      throw new Error("Browser controlled by another viewer");
    if (session.owner !== viewerId) {
      session.owner = viewerId;
      session.generation++;
    }
    const generation = session.generation;
    await this.enqueue(session, async () => {});
    if (
      session.closed ||
      session.owner !== viewerId ||
      session.generation !== generation
    )
      throw new Error("Stale browser lease");
    return { sessionId, viewerId, generation };
  }

  async release(input, sessionId, viewerId) {
    const identity = snapshot(input);
    const session = await this.get(identity, sessionId, "release");
    if (session.owner !== required(viewerId, "viewer id"))
      throw new Error("Browser control denied");
    session.owner = null;
    session.generation++;
    const generation = session.generation;
    await this.enqueue(session, async () => {});
    if (
      session.closed ||
      session.owner !== null ||
      session.generation !== generation
    )
      throw new Error("Stale browser lease");
    return { sessionId, generation };
  }

  async closeSession(input, sessionId) {
    const identity = snapshot(input);
    const session = await this.get(identity, sessionId, "close");
    if (session.owner !== null)
      throw new Error("Browser is controlled by its owner");
    session.closed = true;
    session.generation++;
    await session.page.close();
    await session.tail;
    this.sessions.delete(sessionId);
    this.owners.delete(session.profileKey);
    this.profiles.delete(session.profileKey);
    await session.context.close();
  }

  // Trusted host discovery. Caller must verify worker ownership first.
  activeSession(userId, workerId) {
    const entry = [...this.sessions.entries()].find(
      ([, session]) =>
        !session.closed &&
        session.identity.userId === userId &&
        session.identity.workerId === workerId,
    );
    return entry
      ? { sessionId: entry[0], identity: { ...entry[1].identity } }
      : null;
  }

  // The owner verifies worker ownership before reading this trusted observation.
  async observe(userId, workerId) {
    const profileKey = key(userId, workerId);
    const active = this.activeSession(userId, workerId);
    const session = active && this.sessions.get(active.sessionId);
    if (!session) {
      return {
        ...(this.lastFrames.get(profileKey) ?? { data: null, mediaType: "image/jpeg", width: 1280, height: 800, url: "", title: "", activity: null }),
        state: "idle", owner: null, sessionId: null, runId: null,
      };
    }
    session.observation ??= (async () => {
      const bytes = await captureFrame(session.page, { type: "jpeg", quality: 65 });
      const frame = {
        data: bytes.toString("base64"), mediaType: "image/jpeg",
        ...session.page.viewportSize(), url: session.page.url(), title: await session.page.title(),
        activity: snapshot(session.activity),
      };
      this.lastFrames.set(profileKey, frame);
      return frame;
    })().finally(() => { session.observation = null; });
    let frame;
    try { frame = await session.observation; }
    catch (error) {
      if (session.closed || this.sessions.get(active.sessionId) !== session)
        return this.observe(userId, workerId);
      throw error;
    }
    return {
      ...frame, state: session.owner ? "controlling" : "watching",
      owner: session.owner ? "human" : "agent", sessionId: active.sessionId,
      runId: session.identity.runId,
    };
  }

  // The owner may release an active run or close a run that ended during takeover.
  async finishOwner(identity, lease, borrowed) {
    const session = this.sessions.get(lease.sessionId);
    if (!session || session.closed) return;
    if (borrowed && !session.runEnded)
      return this.release(identity, lease.sessionId, lease.viewerId);
    await this.closeRun(identity, { force: true });
  }

  // Host lifecycle cleanup. This method does not authorize a run operation.
  async closeRun(identity, { force = false } = {}) {
    await Promise.allSettled([...this.opening]);
    const matches = [...this.sessions.entries()].filter(([, session]) =>
      ["userId", "workerId", "runId"].every(
        (key) => session.identity[key] === identity[key],
      ),
    );
    for (const [id, session] of matches) {
      if (session.owner !== null && !force) {
        session.runEnded = true;
        const previous = session.tail;
        const interrupted = (async () => {
          await session.page.close();
          await previous;
          if (!session.closed && !this.closed)
            session.page = await session.context.newPage();
        })();
        session.tail = interrupted.then(
          () => {},
          () => {},
        );
        await interrupted;
        continue;
      }
      session.closed = true;
      session.generation++;
      await session.page.close();
      await session.tail;
      const lastFrame = this.lastFrames.get(session.profileKey);
      if (lastFrame) lastFrame.activity = snapshot(session.activity);
      this.sessions.delete(id);
      this.owners.delete(session.profileKey);
      const profile = this.profiles.get(session.profileKey);
      this.profiles.delete(session.profileKey);
      if (profile) await (await profile).close();
    }
  }

  async close() {
    this.closed = true;
    for (const session of this.sessions.values()) {
      session.closed = true;
      session.generation++;
    }
    await Promise.allSettled(
      [...this.sessions.values()].map((s) => s.page.close()),
    );
    await Promise.allSettled([...this.opening]);
    await Promise.allSettled(
      [...this.profiles.values()].map(async (p) => (await p).close()),
    );
    await Promise.allSettled([...this.sessions.values()].map((s) => s.tail));
    this.sessions.clear();
    this.profiles.clear();
    this.owners.clear();
    this.lastFrames.clear();
  }
}
