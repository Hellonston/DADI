import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const nodeVersion = "26.7.0";
const archiveName = `node-v${nodeVersion}-darwin-arm64.tar.xz`;
const nodeUrl = `https://nodejs.org/dist/v${nodeVersion}/${archiveName}`;
const nodeSha256 =
  "595d2f934e081b82961d1a5fd41c6dbd0c5a952d9e8be5b4566ab754426968d2";
const browserVersion = "1.63.0";
const browserDirs = ["chromium_headless_shell-1243"];

async function hash(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

async function inventory(base, directory = base) {
  const result = [];
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const info = await lstat(path);
    const key = relative(base, path).split("\\").join("/");
    if (info.isDirectory()) result.push(...(await inventory(base, path)));
    else if (info.isFile())
      result.push({
        path: key,
        sha256: await hash(path),
        mode: info.mode & 0o777,
      });
    else if (info.isSymbolicLink()) {
      const target = await readlink(path);
      const resolved = resolve(dirname(path), target);
      if (resolved !== base && !resolved.startsWith(`${base}/`))
        throw new Error(`External symlink: ${key}`);
      result.push({ path: key, symlink: target });
    } else throw new Error(`Unsupported runtime file: ${key}`);
  }
  return result;
}

async function copyProduction(source, destination) {
  await cp(source, destination, {
    recursive: true,
    filter: (path) =>
      !["test", "tests", "__tests__", "fixtures", "examples", ".bin"].includes(
        basename(path),
      ),
  });
}

async function getNode(stage, archivePath) {
  let archive = archivePath;
  if (!archive) {
    archive = join(stage, archiveName);
    const response = await fetch(nodeUrl);
    if (!response.ok || !response.body)
      throw new Error(`Node download failed: ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
  }
  if ((await hash(archive)) !== nodeSha256)
    throw new Error("Node archive SHA-256 mismatch");
  await run("tar", [
    "-xJf",
    archive,
    "-C",
    stage,
    `node-v${nodeVersion}-darwin-arm64/bin/node`,
    `node-v${nodeVersion}-darwin-arm64/LICENSE`,
  ]);
  const extracted = join(stage, `node-v${nodeVersion}-darwin-arm64`);
  await cp(extracted, join(stage, "runtime/node"), { recursive: true });
  await rm(extracted, { recursive: true, force: true });
  if (!archivePath) await rm(archive);
}

async function populate(
  stage,
  {
    repo = root,
    archivePath = process.env.HARNESS_NODE_ARCHIVE,
    browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ||
      join(homedir(), "Library/Caches/ms-playwright"),
  } = {},
) {
  const runtime = join(stage, "runtime");
  await mkdir(join(runtime, "host"), { recursive: true });
  await getNode(stage, archivePath);
  for (const file of ["package.json", "package-lock.json"])
    await cp(join(repo, "host", file), join(runtime, "host", file));
  const dependencyStage = join(stage, "dependencies");
  await mkdir(dependencyStage);
  for (const file of ["package.json", "package-lock.json"])
    await cp(join(repo, "host", file), join(dependencyStage, file));
  await run(
    "npm",
    ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: dependencyStage, maxBuffer: 10 * 1024 * 1024 },
  );
  await copyProduction(
    join(dependencyStage, "node_modules"),
    join(runtime, "host/node_modules"),
  );
  await cp(
    join(repo, "desktop/scripts/WORKER-RUNTIME-NOTICES.txt"),
    join(runtime, "THIRD-PARTY-NOTICES.txt"),
  );
  for (const dir of ["bin", "src", "skills"])
    await copyProduction(join(repo, "host", dir), join(runtime, "host", dir));
  await copyProduction(
    join(repo, "protocol/src"),
    join(runtime, "protocol/src"),
  );
  await mkdir(join(runtime, "shared"), { recursive: true });
  await cp(
    join(repo, "shared/providerFailurePolicy.mjs"),
    join(runtime, "shared/providerFailurePolicy.mjs"),
  );
  const playwright = join(runtime, "host/node_modules/playwright-core");
  const pkg = JSON.parse(
    await readFile(join(playwright, "package.json"), "utf8"),
  );
  const manifest = JSON.parse(
    await readFile(join(playwright, "browsers.json"), "utf8"),
  );
  const revisions = Object.fromEntries(
    manifest.browsers.map(({ name, revision }) => [name, revision]),
  );
  if (
    pkg.version !== browserVersion ||
    revisions["chromium-headless-shell"] !== "1243"
  )
    throw new Error("Unexpected Playwright browser revisions");
  for (const dir of browserDirs) {
    await access(join(browsers, dir, "INSTALLATION_COMPLETE"));
    await cp(join(browsers, dir), join(runtime, "browsers", dir), {
      recursive: true,
    });
  }
  for (const path of [
    "node/bin/node",
    "node/LICENSE",
    "host/bin/harness-host.mjs",
    "host/node_modules/playwright-core/LICENSE",
    "browsers/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "browsers/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/LICENSE.headless_shell",
  ])
    await access(join(runtime, path));
  return {
    node: { version: nodeVersion, source: nodeUrl, archiveSha256: nodeSha256 },
    playwright: {
      version: pkg.version,
      source: "host/package-lock.json",
      browserSource:
        "Playwright browser cache (installed by playwright-core 1.63.0)",
      revisions,
    },
  };
}

export async function verifyRuntime(runtime) {
  const provenance = JSON.parse(
    await readFile(join(runtime, "PROVENANCE.json"), "utf8"),
  );
  const files = (await inventory(runtime)).filter(
    (item) => item.path !== "PROVENANCE.json",
  );
  if (JSON.stringify(files) !== JSON.stringify(provenance.files))
    throw new Error("Runtime inventory mismatch");
  return provenance;
}

async function exists(path) {
  try { await lstat(path); return true; } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function processIdentity(pid) {
  try {
    const { stdout } = await run("ps", ["-p", String(pid), "-o", "lstart="]);
    return stdout.trim() || null;
  } catch (error) {
    if (error.code === 1) return null;
    throw error;
  }
}

// The kernel releases this advisory lock when its holder loses its parent pipe.
// A persistent lock file avoids deleting another process's active lock.
async function acquireLock(output) {
  const child = spawn("/usr/bin/perl", ["-MFcntl=:flock", "-e", `
    open my $lock, ">>", $ARGV[0] or die $!;
    flock($lock, LOCK_EX | LOCK_NB) or exit 73;
    $| = 1; print "locked\n";
    1 while sysread(STDIN, my $buffer, 4096);
  `, `${output}.lock`], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", data => { stderr += data; });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", resolve);
    child.once("exit", code => {
      const error = new Error(code === 73 ? "Worker runtime preparation is already active" : `Cannot acquire runtime lock: ${stderr}`);
      if (code === 73) error.code = "EEXIST";
      reject(error);
    });
  });
  const release = async () => {
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.stdin.end();
    await exited;
  };
  return release;
}

async function recover(output) {
  const backup = `${output}.previous`;
  const stage = `${output}.stage`;
  const journal = `${output}.journal`;
  const hasJournal = await exists(journal);
  const record = hasJournal ? JSON.parse(await readFile(journal, "utf8")) : null;
  if (await exists(backup) && !record) throw new Error("Runtime backup has no publication journal");
  if (record?.hadPrevious && !(await exists(output)) && !(await exists(backup))) throw new Error("Previous runtime is missing");
  if (await exists(backup)) {
    if (await exists(output)) {
      try { await verifyRuntime(output); }
      catch {
        await rm(output, { recursive: true, force: true });
        await rename(backup, output);
      }
    } else await rename(backup, output);
  }
  await rm(backup, { recursive: true, force: true });
  await rm(stage, { recursive: true, force: true });
  await rm(journal, { force: true });
  await rm(`${journal}.tmp`, { force: true });
}

export async function prepareRuntime({ output, build = populate, onPhase = async () => {} } = {}) {
  output = resolve(output || join(root, "desktop/src-tauri/harness-runtime"));
  await mkdir(dirname(output), { recursive: true });
  const release = await acquireLock(output);
  const owner = `${output}.owner`;
  const stage = `${output}.stage`;
  const backup = `${output}.previous`;
  const journal = `${output}.journal`;
  let ownsRecord = false;
  try {
    if (await exists(owner)) {
      const previous = JSON.parse(await readFile(owner, "utf8"));
      if (await processIdentity(previous.pid) === previous.started) {
        throw new Error(`Previous runtime owner ${previous.pid} is still active`);
      }
    }
    const identity = { pid: process.pid, started: await processIdentity(process.pid) };
    if (!identity.started) throw new Error("Cannot identify runtime lock owner");
    await writeFile(`${owner}.tmp`, JSON.stringify(identity), { flush: true });
    await rename(`${owner}.tmp`, owner);
    ownsRecord = true;
    await recover(output);
    await onPhase("locked");
    await mkdir(stage);
    const provenance = await build(stage);
    const runtime = join(stage, "runtime");
    const files = await inventory(runtime);
    await writeFile(join(runtime, "PROVENANCE.json"), `${JSON.stringify({ format: 1, ...provenance, files }, null, 2)}\n`);
    await verifyRuntime(runtime);
    await writeFile(`${journal}.tmp`, JSON.stringify({ format: 1, hadPrevious: await exists(output) }), { flush: true });
    await rename(`${journal}.tmp`, journal);
    if (await exists(output)) await rename(output, backup);
    await onPhase("backed-up");
    await rename(runtime, output);
    await onPhase("published");
    await recover(output);
  } catch (error) {
    if (ownsRecord) await recover(output);
    throw error;
  } finally {
    try { if (ownsRecord) await rm(owner, { force: true }); }
    finally { await release(); }
  }
  return output;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  prepareRuntime()
    .then((path) => console.log(`Prepared worker runtime: ${path}`))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
