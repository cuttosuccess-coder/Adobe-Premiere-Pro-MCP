// Runs the built server against stand-ins for the panel: a plain WebSocket, and
// the real panel code from cep/js/main.js. None of this needs Premiere Pro.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import vm from "node:vm";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const VERSION = JSON.parse(read("package.json")).version;

function freePort() {
  return new Promise((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function startServer(t, env = {}) {
  const port = await freePort();
  const client = new Client({ name: "bridge-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["dist/server.js"],
    env: { ...process.env, PPRO_MCP_PORT: String(port), ...env },
    stderr: "ignore",
  }));
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    try { return JSON.parse(text); } catch { return { error: text }; }
  };
  return { port, call };
}

// A panel that answers with `reply(functionName, args)`; undefined means silence.
async function fakePanel(t, port, reply, { hello = true, version = VERSION, protocol = 1, headers } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
  const panel = { ws, calls: [], hello: null, closeCode: null };
  ws.on("message", (data) => {
    const msg = JSON.parse(data);
    if (msg.type === "hello") { panel.hello = msg; return; }
    panel.calls.push(msg);
    const result = reply(msg.functionName, msg.args);
    if (result === undefined) return;
    ws.send(JSON.stringify(result?.error ? { id: msg.id, error: result.error } : { id: msg.id, result }));
  });
  ws.on("close", (code) => { panel.closeCode = code; });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  if (hello) {
    ws.send(JSON.stringify({ type: "hello", version, protocol }));
    await until(() => panel.hello, "the server's hello");
  }
  return panel;
}

const project = {
  getProjectInfo: { name: "reel.prproj" },
  getActiveSequence: {
    name: "Reel", id: "seq-1", timebase: "8475667200", frameSizeHorizontal: 1080, frameSizeVertical: 1920,
    videoTracks: [{ locked: false }, { locked: false }], audioTracks: [{ locked: false }, { locked: true }],
  },
  getSequenceSettings: { timebase: "8475667200", frameSizeHorizontal: 1080, frameSizeVertical: 1920 },
  getProjectItems: [{ name: "a.mp4" }],
  executeScript: { loaded: true },
  ctsCheckMedia: { ok: true, missing: [], media: [] },
  ctsCheckPlacements: { ok: true, problems: [] },
  ctsPlaceClip: { success: true, video: {}, audio: null },
};
const blueprint = (clips, fps = 29.97) => JSON.stringify({ name: "Test", sequence: { width: 1080, height: 1920, fps }, clips });
const clip = (extra = {}) => ({ source: "D:\\footage\\a.mp4", timeline_start: 0, source_in: 1, source_out: 2, video_track: 0, ...extra });

test("versions are the same everywhere", () => {
  assert.match(read("cep/js/version.js"), new RegExp(`PANEL_VERSION = "${VERSION}"`));
  assert.match(read("cep/CSXS/manifest.xml"), new RegExp(`ExtensionBundleVersion="${VERSION}"`));
  assert.match(read("cep/CSXS/manifest.xml"), new RegExp(`panel" Version="${VERSION}"`));
  assert.equal(JSON.parse(read("package-lock.json")).version, VERSION);
  assert.equal(read("cep/js/version.js").match(/PANEL_PROTOCOL = (\d+)/)[1], read("src/version.ts").match(/PROTOCOL_VERSION = (\d+)/)[1]);
});

test("panel files parse, and every module and called function exists", () => {
  const scripts = readdirSync(new URL("../cep/jsx", import.meta.url));
  for (const name of scripts) new vm.Script(read(`cep/jsx/${name}`), { filename: name });
  new vm.Script(read("cep/js/main.js"));
  const listed = read("cep/js/main.js").match(/var modules = \[([\s\S]*?)\];/)[1].replace(/\/\/.*/g, "").match(/"([^"]+)"/g);
  for (const name of listed) assert.ok(scripts.includes(`${JSON.parse(name)}.jsx`), `${name} is missing`);

  const defined = scripts.map((name) => read(`cep/jsx/${name}`)).join("\n");
  for (const file of readdirSync(new URL("../src/tools", import.meta.url))) {
    for (const [, name] of read(`src/tools/${file}`).matchAll(/(?:callPremiere|askPremiere)\("(\w+)"/g)) {
      if (name !== "executeScript") assert.match(defined, new RegExp(`function ${name}\\(`), `${name} is not in cep/jsx`);
    }
  }
});

test("diagnostics report a healthy, an older and a missing panel", async (t) => {
  const { port, call } = await startServer(t);
  const missing = await call("cts_bridge_diagnostics");
  assert.equal(missing.healthy, false);
  assert.equal(missing.checks[0].status, "fail");
  assert.ok(missing.checks.slice(1).every((c) => c.status === "skipped"));

  const old = await fakePanel(t, port, (name) => (name === "executeScript" ? { loaded: false } : project[name]), { hello: false });
  const older = await call("cts_bridge_diagnostics");
  assert.equal(older.panel_version, null);
  assert.deepEqual(older.checks.filter((c) => c.status === "warning").map((c) => c.check), ["CEP panel running", "Versions match"]);
  assert.ok(old.calls.every((c) => typeof c.functionName === "string"), "an older panel must only ever get commands");

  await fakePanel(t, port, (name) => project[name]);
  const good = await call("cts_bridge_diagnostics");
  assert.equal(good.healthy, true, JSON.stringify(good));
  assert.match(good.checks.find((c) => c.check === "Sequence settings").detail, /1080x1920, 29.97 fps/);
});

test("version differences are reported to both sides", async (t) => {
  const { port, call } = await startServer(t);
  const status = async () => (await call("get_connection_status")).compatibility.status;
  assert.equal((await fakePanel(t, port, () => null)).hello.compatibility.status, "match");
  assert.equal(await status(), "match");
  assert.equal((await fakePanel(t, port, () => null, { version: "1.99.0" })).hello.compatibility.status, "different");
  assert.equal((await fakePanel(t, port, () => null, { version: "9.0.0" })).hello.compatibility.status, "incompatible");
  assert.equal((await fakePanel(t, port, () => null, { protocol: 2 })).hello.compatibility.status, "incompatible");
  assert.equal(await status(), "incompatible");
});

test("a newer panel takes over cleanly, and a lost one can come back", async (t) => {
  const { port, call } = await startServer(t);
  const first = await fakePanel(t, port, () => undefined);
  const waiting = call("get_project_info");
  await until(() => first.calls.length, "the first request");
  const second = await fakePanel(t, port, (name) => project[name]);
  assert.match((await waiting).error, /reconnected before answering/);
  await until(() => first.closeCode, "the first panel to close");
  assert.equal(first.closeCode, 4001);
  assert.equal((await call("get_project_info")).name, "reel.prproj", "the old socket closing must not drop the new one");

  second.ws.close();
  await until(async () => !(await call("get_connection_status")).connected, "the disconnect");
  assert.match((await call("get_project_info")).error, /not connected/);
  await fakePanel(t, port, (name) => project[name]);
  assert.equal((await call("get_project_info")).name, "reel.prproj");
});

test("bad messages, late answers and errors do not break the bridge", async (t) => {
  const { port, call } = await startServer(t, { PPRO_MCP_TIMEOUT_MS: "300" });
  let answer = () => undefined;
  const panel = await fakePanel(t, port, (name) => answer(name));
  for (const junk of ["not json", "null", "[]", '{"id":"999","result":1}']) panel.ws.send(junk);
  assert.match((await call("get_project_info")).error, /Timeout.*getProjectInfo/);
  panel.ws.send(JSON.stringify({ id: panel.calls[0].id, result: { name: "late" } }));
  answer = () => ({ error: { code: 7 } });
  assert.equal((await call("get_project_info")).code, 7, "an error object must arrive readable");
  answer = (name) => project[name];
  assert.equal((await call("get_project_info")).name, "reel.prproj");
});

test("web pages cannot pose as the panel", async (t) => {
  const { port } = await startServer(t);
  await assert.rejects(fakePanel(t, port, () => null, { hello: false, headers: { Origin: "https://example.com" } }), /401/);
  await fakePanel(t, port, () => null, { headers: { Origin: "file://" } });
});

test("an approved blueprint is checked in full before anything is placed", async (t) => {
  const { port, call } = await startServer(t);
  let answers = { ...project };
  const panel = await fakePanel(t, port, (name) => answers[name]);
  const run = async (args) => {
    panel.calls.length = 0;
    const body = await call("cts_execute_approved_blueprint", { approved: true, ...args });
    return { body, placed: panel.calls.filter((c) => c.functionName === "ctsPlaceClip") };
  };

  let r = await run({ blueprint_json: blueprint([clip()]), approved: false });
  assert.match(r.body.error, /Approval required/);
  assert.equal(panel.calls.length, 0, "an unapproved blueprint must not reach Premiere Pro");

  r = await run({ blueprint_json: blueprint([clip(), clip({ timeline_start: 0.5 })]) });
  assert.match(r.body.problems[0], /overlap/);
  r = await run({ blueprint_json: blueprint([clip()], 25) });
  assert.match(r.body.error, /settings do not match/);
  r = await run({ blueprint_json: blueprint([clip()]), sequence_name: "Other" });
  assert.match(r.body.error, /does not match the approved target/);

  answers = { ...project, ctsCheckMedia: { ok: false, missing: ["D:\\footage\\a.mp4"] } };
  r = await run({ blueprint_json: blueprint([clip()]) });
  assert.equal(r.body.stage, "media");
  assert.equal(r.placed.length, 0);

  answers = { ...project, ctsCheckPlacements: { ok: false, problems: ["Clip 1: A2 is locked"] } };
  r = await run({ blueprint_json: blueprint([clip({ audio_track: 1 })]) });
  assert.match(r.body.problems[0], /locked/);
  assert.equal(r.placed.length, 0);

  // The answer is a JSON string here, which the bridge must read the same way.
  answers = { ...project, ctsPlaceClip: { value: JSON.stringify(project.ctsPlaceClip) } };
  r = await run({ blueprint_json: blueprint([clip({ audio_track: 0 }), clip({ timeline_start: 1 })]) });
  assert.equal(r.body.executed, true, JSON.stringify(r.body));
  assert.equal(r.placed.length, 2);
  assert.equal(JSON.parse(r.placed[0].args[1]).audio_track, 0);
  assert.ok(!panel.calls.some((c) => /save|export/i.test(c.functionName)));

  answers = { ...project, ctsPlaceClip: { error: "V1 is locked" } };
  r = await run({ blueprint_json: blueprint([clip(), clip({ timeline_start: 1 })]) });
  assert.equal(r.body.executed, false);
  assert.equal(r.placed.length, 1, "must stop at the first failure");
});

const noFfprobe = spawnSync("ffprobe", ["-version"]).error ? "FFprobe is not installed" : false;

test("a clip past the end of its file is refused", { skip: noFfprobe }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cts-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // One second of silent 8 kHz, 8-bit mono WAV.
  const wav = Buffer.alloc(44 + 8000, 128);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + 8000, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
  wav.write("data", 36); wav.writeUInt32LE(8000, 40);
  const source = join(dir, "one second.wav");
  writeFileSync(source, wav);

  const { port, call } = await startServer(t);
  await fakePanel(t, port, (name) => project[name]);
  const run = (source_out) => call("cts_execute_approved_blueprint", { approved: true, blueprint_json: blueprint([clip({ source, source_in: 0, source_out })]) });
  assert.match((await run(3)).problems[0], /past the end of the file \(1\.00 s\)/);
  assert.equal((await run(1)).executed, true);
});

// Loads the real panel code into a small stand-in for the panel window.
function loadPanel(t, port, scripts = {}) {
  const elements = {};
  const timers = [];
  const element = () => ({ textContent: "", className: "", hidden: false, value: "" });
  const sandbox = {
    console, WebSocket, Date, JSON, Number, Math,
    SystemPath: { EXTENSION: "extension" },
    CSInterface: class {
      getSystemPath() { return "C:\\panel"; }
      evalScript(script, done) {
        let result;
        try { result = String(vm.runInNewContext(script, { ...scripts, $: { evalFile() {} } })); } catch { result = "EvalScript error."; }
        setTimeout(() => done(result), 5);
      }
    },
    document: { hidden: false, getElementById: (id) => (elements[id] ??= element()) },
    localStorage: { getItem: () => String(port), setItem() {} },
    addEventListener() {},
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, Math.min(ms, 3000) / 10); timers.push(timer); return timer; },
    clearTimeout,
    setInterval: (fn, ms) => { const timer = setInterval(fn, ms / 10); timers.push(timer); return timer; },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("cep/js/version.js") + read("cep/js/main.js"), sandbox);
  t.after(() => { timers.forEach(clearInterval); sandbox.replaced = true; sandbox.ws?.terminate?.(); });
  return { elements, sandbox };
}

test("the real panel connects, runs commands and explains failures", async (t) => {
  const { port, call } = await startServer(t);
  const status = {
    appVersion: "26.5.2", project: { name: "reel.prproj", items: 1 },
    sequence: {
      name: "Reel", width: 1080, height: 1920, fps: 29.97002997,
      videoTracks: [{ index: 0, clips: 2, locked: false }, { index: 1, clips: 0, locked: true }],
      audioTracks: [{ index: 0, clips: 1, locked: false }],
    },
  };
  let searched;
  const { elements } = loadPanel(t, port, {
    getProjectInfo: () => JSON.stringify({ name: "reel.prproj" }),
    findProjectItems: (query) => { searched = query; return "[]"; },
    getSequences: () => { throw new Error("no sequences object"); },
    ctsGetStatus: () => JSON.stringify(status),
  });

  await until(() => elements.serverVersion?.textContent === VERSION, "the version exchange");
  assert.equal(elements.status.textContent, "Connected");
  assert.ok(!elements.versionWarning, "no mismatch warning");
  await until(() => elements.project.textContent === "reel.prproj", "the project status");
  assert.equal(elements.format.textContent, "1080 x 1920, 29.97 fps");
  assert.match(elements.videoTracks.textContent, /2 tracks, 1 in use, locked: V2/);

  assert.equal((await call("get_project_info")).name, "reel.prproj");
  assert.match(elements.command.textContent, /^getProjectInfo - done/);
  await call("find_project_items", { query: "தமிழ் 😭", type: "all" });
  assert.equal(searched, "தமிழ் 😭");
  assert.match((await call("get_sequences")).error, /getSequences: Error: no sequences object/);
  assert.match((await call("get_active_sequence")).error, /not in this panel/);
  assert.equal(elements.errorBox.hidden, false);
});
