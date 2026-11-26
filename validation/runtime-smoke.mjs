import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginPath = resolve(process.env.SESSION_COMMS_PLUGIN_PATH ?? project);
const opencodeBin = process.env.OPENCODE_BIN ?? "opencode";
const runtime = join(project, "validation", "runtime");
const home = join(runtime, "home");
const work = join(home, "work");
const logs = join(runtime, "logs");
const reportPath = join(project, "validation", "runtime-smoke-report.json");
const password = randomBytes(24).toString("base64url");
const baseEnv = {
  HOME: home,
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  XDG_CONFIG_HOME: join(runtime, "config"),
  XDG_DATA_HOME: join(runtime, "data"),
  XDG_CACHE_HOME: join(runtime, "cache"),
  XDG_STATE_HOME: join(runtime, "state"),
  XDG_RUNTIME_DIR: join(runtime, "state"),
  TMPDIR: join(runtime, "tmp"),
  OPENCODE_DB: ":memory:",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
};
const childEnv = { ...baseEnv, OPENCODE_PASSWORD: password };
const reportEnv = { ...baseEnv, PATH: "<PATH>" };
const checks = [];
const record = (name, ok, detail) => checks.push({ name, ok, detail });

function sanitize(text) {
  return String(text).split(password).join("<redacted>").slice(0, 65536);
}

function authCandidates() {
  return [
    `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    `Basic ${Buffer.from(`:${password}`).toString("base64")}`,
    `Basic ${Buffer.from(password).toString("base64")}`,
  ];
}

let authHeader = null;

async function request(url, init = {}, expected = 200) {
  const response = await fetch(url, {
    ...init,
    headers: { authorization: authHeader ?? "", "content-type": "application/json", ...init.headers },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (response.status !== expected) {
    throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname} -> ${response.status}: ${text.slice(0, 400)}`);
  }
  return body;
}

function startServer() {
  const child = spawn(opencodeBin, ["serve", "--stdio", "--port", "0"], {
    cwd: work,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  let url;
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`server URL timeout; stderr=${sanitize(err).slice(0, 800)}`)), 30_000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.length > 65536) out = out.slice(-65536);
      for (const line of out.split("\n")) {
        if (url || !line.trim().startsWith("{")) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          // A split chunk can end mid-line; the next chunk completes it.
          continue;
        }
        if (typeof parsed.url !== "string") continue;
        url = parsed.url;
        clearTimeout(timer);
        resolveReady(parsed.url);
      }
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
      if (err.length > 65536) err = err.slice(-65536);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error(`server exited code=${code} signal=${signal}; stderr=${sanitize(err).slice(0, 800)}`));
    });
  });
  return { child, ready, logs: () => ({ stdout: sanitize(out), stderr: sanitize(err) }) };
}

async function stopServer(server) {
  if (!server) return;
  server.child.stdin.destroy();
  server.child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((resolveExit) => server.child.once("exit", () => resolveExit(true))),
    new Promise((resolveTimer) => setTimeout(() => resolveTimer(false), 5_000)),
  ]);
  if (!exited) server.child.kill("SIGKILL");
}

function prepareEnvironment() {
  for (const directory of [work, logs, join(runtime, "tmp"), join(runtime, "config", "opencode"), join(runtime, "data"), join(runtime, "cache"), join(runtime, "state")]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(
    join(runtime, "config", "opencode", "opencode.json"),
    `${JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      plugins: [pluginPath],
      update: "disable",
      warming: false,
      policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
    }, null, 2)}\n`,
  );
}

async function probeOpenCodeVersion() {
  const versionProbe = spawn(opencodeBin, ["--version"], {
    cwd: work,
    env: baseEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let versionOut = "";
  versionProbe.stdout.on("data", (chunk) => (versionOut += chunk));
  const versionCode = await new Promise((resolveExit) => versionProbe.on("exit", resolveExit));
  return versionCode === 0 ? versionOut.trim().replace(/^opencode\s+v?/i, "") : null;
}

async function proveIsolation() {
  const proof = spawn(opencodeBin, ["debug", "paths"], {
    cwd: work,
    env: baseEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let pathOut = "";
  let pathErr = "";
  proof.stdout.on("data", (chunk) => (pathOut += chunk));
  proof.stderr.on("data", (chunk) => (pathErr += chunk));
  const pathCode = await new Promise((resolveExit) => proof.on("exit", resolveExit));
  const paths = Object.fromEntries(
    pathOut.trim().split("\n").map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length >= 2).map(([key, ...rest]) => [key, rest.join(" ")]),
  );
  const redirected =
    paths.home === home &&
    paths.data === join(runtime, "data", "opencode") &&
    paths.cache === join(runtime, "cache", "opencode") &&
    paths.config === join(runtime, "config", "opencode") &&
    paths.state === join(runtime, "state", "opencode") &&
    paths.db === ":memory:";
  record("debug paths redirect all user paths", pathCode === 0 && redirected, paths);
  if (pathErr.trim()) record("debug paths stderr", false, sanitize(pathErr));
  if (!redirected) throw new Error("Isolation is not proven: debug paths did not redirect HOME/XDG/DB");
}

async function authenticate(url) {
  let health;
  for (const candidate of authCandidates()) {
    authHeader = candidate;
    try {
      health = await request(`${url}/api/location?location[directory]=${encodeURIComponent(work)}`);
      break;
    } catch (error) {
      if (!String(error.message).includes("-> 401")) throw error;
    }
  }
  if (!health) throw new Error("Cannot authenticate to isolated server");
  return health;
}

async function checkServerConfig(url, locationQuery) {
  const health = await authenticate(url);
  record("server location ready", health?.directory === work, health);

  const configResponse = await request(`${url}/api/config?${locationQuery}`);
  const documents = (Array.isArray(configResponse) ? configResponse : [configResponse]).filter(Boolean);
  const infos = documents.map((document) => document.info ?? document).filter(Boolean);
  const config = Object.assign({}, ...infos);
  const policy = infos.flatMap((info) => info.policies ?? info.experimental?.policies ?? []);
  const deniesAllProviders = policy.some(
    (entry) => entry?.action === "provider.use" && entry?.resource === "*" && entry?.effect === "deny",
  );
  record("provider policy denies wildcard", deniesAllProviders, {
    policy,
    documentPaths: documents.map((document) => document.path).filter(Boolean),
    infoKeys: infos.map((info) => Object.keys(info)),
  });
  record("cache warming disabled", infos.some((info) => info.warming === false || info.cache?.warming === false), {
    warming: infos.map((info) => info.warming),
    cacheWarming: infos.map((info) => info.cache?.warming),
  });
  const configuredPlugins = infos.flatMap((info) => info.plugins ?? info.plugin ?? []);
  record("only this plugin configured", configuredPlugins.length === 1 && configuredPlugins[0] === pluginPath, {
    plugins: configuredPlugins,
    pluginPath,
  });

  const providers = await request(`${url}/api/provider?${locationQuery}`);
  const models = await request(`${url}/api/model?${locationQuery}`);
  record("no usable providers", Array.isArray(providers?.data) && providers.data.length === 0, { count: providers?.data?.length });
  record("no usable models", Array.isArray(models?.data) && models.data.length === 0, { count: models?.data?.length });

  const plugins = await request(`${url}/api/plugin?${locationQuery}`).catch((error) => ({ error: error.message }));
  const pluginData = Array.isArray(plugins?.data) ? plugins.data : Array.isArray(plugins) ? plugins : null;
  record("plugin loaded", pluginData ? pluginData.some((entry) => String(entry?.id ?? entry?.name ?? "").includes("session-comms")) : false, {
    endpoint: pluginData ? "listed" : plugins,
  });

  const commands = await request(`${url}/api/command?${locationQuery}`);
  const names = (commands?.data ?? []).map((entry) => entry.name);
  const found = names.filter((name) => name.startsWith("session-comms-"));
  record("no session-comms commands registered", found.length === 0, { found });

  return { providers, models, config, policy };
}

async function checkRpc(url, locationQuery) {
  const created = await request(`${url}/api/session`, {
    method: "POST",
    body: JSON.stringify({ location: { directory: work } }),
  });
  const sessionID = created?.data?.id;
  record("temporary session created", typeof sessionID === "string" && sessionID.startsWith("ses_"), {
    id: sessionID,
    location: created?.data?.location,
  });
  if (!sessionID) throw new Error("Temporary session creation failed");

  const rpcBase = `${url}/api/rpc/opencode.session-comms`;
  const rpcQuery = `?${locationQuery}`;
  const list = await request(`${rpcBase}/list${rpcQuery}`, {
    method: "POST",
    body: JSON.stringify({ input: { directory: work } }),
  });
  const listed = (list?.output?.sessions ?? list?.sessions ?? []).map((entry) => entry.id);
  record("RPC list", listed.includes(sessionID), { count: listed.length, ids: listed });

  const status = await request(`${rpcBase}/status${rpcQuery}`, {
    method: "POST",
    body: JSON.stringify({ input: { sessionID } }),
  });
  const statusOutput = status?.output ?? status;
  record("RPC status", statusOutput?.session?.id === sessionID && Array.isArray(statusOutput?.receipts), {
    session: statusOutput?.session?.id,
    receipts: statusOutput?.receipts?.length,
  });

  const pending = await request(`${rpcBase}/pending${rpcQuery}`, {
    method: "POST",
    body: JSON.stringify({ input: { sessionID } }),
  });
  const pendingOutput = pending?.output ?? pending;
  record("RPC pending", Array.isArray(pendingOutput?.outgoing) && Array.isArray(pendingOutput?.incoming), {
    outgoing: pendingOutput?.outgoing?.length,
    incoming: pendingOutput?.incoming?.length,
  });

  record("no synthetic session message sent", true, "validation did not invoke a command or prompt");
}

function reportHead(openCodeVersion) {
  return {
    command: `${Object.entries(reportEnv).map(([k, v]) => `${k}=${v}`).join(" ")} node validation/runtime-smoke.mjs`,
    project,
    pluginPath,
    openCodeVersion,
    cwd: work,
  };
}

function passReport(openCodeVersion, { url, providers, models, config, policy }) {
  return {
    status: checks.every((check) => check.ok) ? "pass" : "fail",
    ...reportHead(openCodeVersion),
    server: { url, dynamicPort: true, managedServicePortTouched: false },
    noModelInvariant: {
      enabledProviderCount: providers?.data?.length,
      modelCount: models?.data?.length,
      warming: config?.warming ?? config?.cache?.warming,
      policy: policy,
      modelCatalogFetch: "disabled by OPENCODE_DISABLE_MODELS_FETCH=1",
      promptsSent: 0,
      sessionsCreated: 1,
      sessionsDeleted: 0,
      database: ":memory:",
    },
    checks,
    limitations: [
      "Command bodies were not executed; synthetic resume:false behavior remains covered by mocked tests only.",
      "The temporary server used a per-run random loopback password; no existing service credential was read or used.",
      "Shared service at the managed service port was not contacted by this validation run.",
      "An early preparatory `opencode debug config` attempt failed on a managed service port collision before isolation was established. It read no credentials and made no successful shared-service request.",
      "TUI rendering and visual behavior were not tested.",
    ],
  };
}

function failReport(openCodeVersion, error) {
  return {
    status: "fail",
    ...reportHead(openCodeVersion),
    error: sanitize(error?.stack ?? error),
    checks,
    limitations: ["Validation stopped at the first failed prerequisite."],
  };
}

async function main() {
  prepareEnvironment();
  const openCodeVersion = await probeOpenCodeVersion();
  await proveIsolation();

  const server = startServer();
  let report;
  try {
    const url = await server.ready;
    if (!url.startsWith("http://127.0.0.1:")) throw new Error(`Unexpected server URL: ${url}`);
    const port = Number(new URL(url).port);
    record("server is loopback child with dynamic port", port > 0 && port !== 49374, { url });

    const locationQuery = `location[directory]=${encodeURIComponent(work)}`;
    const serverConfig = await checkServerConfig(url, locationQuery);
    await checkRpc(url, locationQuery);
    report = passReport(openCodeVersion, { url, ...serverConfig });
  } catch (error) {
    report = failReport(openCodeVersion, error);
  } finally {
    await stopServer(server);
    const serverLogs = server.logs();
    writeFileSync(join(logs, "server.log"), `STDOUT\n${serverLogs.stdout}\nSTDERR\n${serverLogs.stderr}\n`);
    report.serverLog = join(logs, "server.log");
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ status: report.status, report: reportPath, checks: checks.map(({ name, ok }) => ({ name, ok })) }, null, 2));
  }
  if (report.status !== "pass") process.exitCode = 1;
}

main().catch((error) => {
  console.error(sanitize(error?.stack ?? error));
  process.exitCode = 1;
});
