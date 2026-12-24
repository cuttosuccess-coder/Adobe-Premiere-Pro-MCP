/* MCP Bridge - WebSocket client that bridges MCP server to ExtendScript */

var cs = new CSInterface();
var ws = null;

var DEFAULT_PORT = 8097;
var RECONNECT_MS = 3000;
var CONNECT_TIMEOUT_MS = 10000;
var STATUS_MS = 5000;
var MAX_LOG_LINES = 200;
var CLOSE_REPLACED = 4001;

/* ---------- Display ---------- */

function byId(id) { return document.getElementById(id); }

function show(id, text, className) {
  var el = byId(id);
  el.textContent = text;
  if (className !== undefined) el.className = className;
}

var logLines = [];

function log(msg, isError) {
  var line = "[" + new Date().toLocaleTimeString() + "] " + msg;
  logLines.push(line);
  if (logLines.length > MAX_LOG_LINES) logLines.shift();
  var el = byId("log");
  el.textContent = logLines.join("\n");
  el.scrollTop = el.scrollHeight;
  if (isError) {
    show("error", line);
    byId("errorBox").hidden = false;
  }
}

function clearError() {
  byId("errorBox").hidden = true;
}

function clearLog() {
  logLines = [];
  show("log", "");
  clearError();
}

/* ---------- Connection ---------- */

function readPort() {
  var saved = null;
  try { saved = Number(localStorage.getItem("cts.port")); } catch (e) {}
  return saved > 0 && saved < 65536 ? saved : DEFAULT_PORT;
}

var port = readPort();
var reconnectTimer = null;
var replaced = false;       // another panel took over; wait for the user
var failureLogged = false;  // the server is often absent, so log that once

function scheduleReconnect() {
  // Only ever one retry pending. Without this guard each close starts its own
  // retry chain, and every chain's connect() tears down the live socket.
  if (reconnectTimer || replaced) return;
  reconnectTimer = setTimeout(function () {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

function disconnected() {
  show("status", "Waiting for Claude", "disconnected");
  show("serverVersion", "-");
  byId("versionBox").hidden = true;
  scheduleReconnect();
}

function connect() {
  if (replaced) return;
  // Already connected or mid-handshake -- leave the socket alone.
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  show("status", "Connecting...", "connecting");
  if (!failureLogged) log("Connecting to MCP server on port " + port + "...");

  var socket = new WebSocket("ws://localhost:" + port);
  var helloTimer = null;
  ws = socket;

  // A handshake that never finishes would otherwise block every later retry.
  var connectTimer = setTimeout(function () {
    if (socket.readyState === WebSocket.CONNECTING) socket.close();
  }, CONNECT_TIMEOUT_MS);

  socket.onopen = function () {
    clearTimeout(connectTimer);
    if (ws !== socket) { socket.close(); return; }
    failureLogged = false;
    show("status", "Connected", "connected");
    log("Connected to MCP server");
    // Servers older than 1.1.0 ignore this message and never answer it.
    socket.send(JSON.stringify({ type: "hello", version: PANEL_VERSION, protocol: PANEL_PROTOCOL }));
    helloTimer = setTimeout(function () {
      if (ws !== socket) return;
      show("serverVersion", "older than 1.1.0");
      showVersionWarning("The MCP server is older than this panel. Update and restart it.");
    }, 3000);
  };

  socket.onclose = function (event) {
    clearTimeout(connectTimer);
    clearTimeout(helloTimer);
    // Ignore a socket that has already been superseded.
    if (ws !== socket) return;
    if (event.code === CLOSE_REPLACED) {
      replaced = true;
      show("status", "Paused", "disconnected");
      log("Another panel took over the connection. Press Reconnect to use this one.", true);
      return;
    }
    if (!failureLogged) log("Not connected to an MCP server. Retrying until one starts.");
    failureLogged = true;
    disconnected();
  };

  socket.onerror = function () {
    if (ws !== socket) return;
    // A refused connection may fire onerror WITHOUT a following onclose, which
    // would otherwise strand the panel with no retry pending. scheduleReconnect
    // is idempotent, so an onclose arriving afterwards costs nothing.
    disconnected();
  };

  socket.onmessage = function (event) {
    var msg;
    try {
      msg = JSON.parse(event.data);
    } catch (e) {
      log("Ignored a message that is not valid JSON: " + e.message, true);
      return;
    }
    if (msg && msg.type === "hello") {
      clearTimeout(helloTimer);
      show("serverVersion", msg.version);
      if (msg.compatibility && msg.compatibility.status !== "match") showVersionWarning(msg.compatibility.message);
      return;
    }
    if (!msg || !msg.functionName) {
      log("Ignored a message with no command", true);
      return;
    }
    handleCommand(msg, socket);
  };
}

function showVersionWarning(message) {
  show("versionWarning", message);
  byId("versionBox").hidden = false;
  log(message);
}

function reconnect() {
  replaced = false;
  failureLogged = false;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  clearError();
  var old = ws;
  ws = null;
  if (old) old.close();
  connect();
}

function changePort() {
  var value = Number(byId("port").value);
  if (!(value > 0 && value < 65536 && Math.floor(value) === value)) {
    byId("port").value = port;
    log("The port must be a whole number from 1 to 65535.", true);
    return;
  }
  if (value === port) return;
  port = value;
  try { localStorage.setItem("cts.port", String(port)); } catch (e) {}
  reconnect();
}

/* ---------- Commands ---------- */

var jsxLoaded = false;
var running = 0;

// ExtendScript misreads raw characters outside ASCII, such as Tamil file names.
function toLiteral(value) {
  if (value === undefined) return "undefined";
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, function (c) {
    return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
  });
}

// Says what went wrong, where a bare call would only give "EvalScript error."
function buildScript(functionName, args) {
  return "(function () {" +
    "if (typeof " + functionName + " !== \"function\") return JSON.stringify({ error: \"" + functionName +
    " is not in this panel. Update the panel, then close and reopen it.\" });" +
    "try { return " + functionName + "(" + args.map(toLiteral).join(", ") + "); }" +
    "catch (e) { return JSON.stringify({ error: \"" + functionName + ": \" + e.toString() }); }" +
    "})()";
}

function handleCommand(msg, socket) {
  var functionName = msg.functionName;
  var args = msg.args || [];
  var started = Date.now();
  var script;

  if (functionName === "executeScript") {
    script = args[0];
  } else if (!/^[A-Za-z_$][\w$]*$/.test(functionName)) {
    respond({ error: "Not a valid function name: " + functionName });
    return;
  } else if (!jsxLoaded) {
    respond({ error: "The panel is still starting. Try again in a few seconds." });
    return;
  } else {
    script = buildScript(functionName, args);
  }

  running++;
  show("command", functionName + " - running", "busy");
  cs.evalScript(script, function (result) {
    running--;
    respond(parseResult(result));
  });

  function respond(result) {
    var seconds = ((Date.now() - started) / 1000).toFixed(1) + " s";
    var response = { id: msg.id };
    if (result && result.error) {
      response.error = result.error;
      show("command", functionName + " - failed (" + seconds + ")", "bad");
      log(functionName + ": " + (typeof result.error === "string" ? result.error : JSON.stringify(result.error)), true);
    } else {
      response.result = result;
      show("command", functionName + " - done (" + seconds + ")", "good");
      log(functionName + " done (" + seconds + ")");
    }
    // Answer on the socket that asked. Every server numbers its requests from
    // 1, so an answer sent to a newer one could be taken for its own.
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(response));
    else log("The server left before " + functionName + " finished. Check the project before retrying.", true);
  }
}

function parseResult(result) {
  if (result === "EvalScript error.") {
    return { error: "EvalScript error. The script failed inside Premiere Pro." };
  }
  if (result === "undefined") {
    return { error: "undefined (the script returned nothing)" };
  }
  try {
    return JSON.parse(result);
  } catch (e) {
    return { value: result };
  }
}

/* ---------- Premiere Pro status ---------- */

var statusPending = false;

function trackSummary(letter, tracks) {
  var used = 0, locked = [];
  tracks.forEach(function (t) {
    if (t.clips) used++;
    if (t.locked) locked.push(letter + (t.index + 1));
  });
  return tracks.length + " tracks, " + used + " in use" + (locked.length ? ", locked: " + locked.join(" ") : "");
}

function showStatus(status) {
  var seq = status.sequence;
  show("project", status.project ? status.project.name : "No project open");
  show("sequence", seq ? seq.name : "No sequence open");
  show("format", seq ? seq.width + " x " + seq.height + ", " + Number(seq.fps.toFixed(3)) + " fps" : "-");
  show("videoTracks", seq ? trackSummary("V", seq.videoTracks) : "-");
  show("audioTracks", seq ? trackSummary("A", seq.audioTracks) : "-");
  show("appVersion", status.appVersion || "-");
}

function refreshStatus() {
  // Stay out of the way while hidden or while a command is running.
  if (!jsxLoaded || statusPending || running || document.hidden) return;
  statusPending = true;
  cs.evalScript("ctsGetStatus()", function (result) {
    statusPending = false;
    var status = parseResult(result);
    if (status && !status.error && !status.value) showStatus(status);
    else show("project", "Could not read the project");
  });
}

/* ---------- Startup ---------- */

function loadJSX() {
  var extPath = cs.getSystemPath(SystemPath.EXTENSION);
  var jsxPath = (extPath + "/jsx").replace(/\\/g, "/");

  // First test if evalScript works at all
  cs.evalScript('"hello"', function (result) {
    if (result === "EvalScript error.") {
      log("ExtendScript engine not ready, retrying in 2s...");
      setTimeout(loadJSX, 2000);
      return;
    }

    var modules = [
      // json2-polyfill first: later modules use JSON. Loaded here rather than
      // from premiere.jsx because $.fileName is empty on Premiere 26.3.2 arm64,
      // so only the panel can supply an absolute path. Harmless when the host
      // already has a native JSON (26.3.2 does) -- json2 defines only what is
      // missing.
      "json2-polyfill",
      "utils", "project", "sequence", "timeline", "effects",
      "markers", "audio", "export", "metadata", "captions",
      "graphics", "playback", "cts"
    ];
    var failed = [];

    // Load modules one at a time sequentially
    var idx = 0;
    function loadNext() {
      if (idx >= modules.length) {
        if (failed.length) log("Failed to load: " + failed.join(", "), true);
        else log("All " + modules.length + " script modules loaded");
        jsxLoaded = true;
        connect();
        refreshStatus();
        return;
      }
      var mod = modules[idx];
      cs.evalScript("$.evalFile(" + toLiteral(jsxPath + "/" + mod + ".jsx") + ")", function (r) {
        if (r === "EvalScript error.") failed.push(mod);
        idx++;
        loadNext();
      });
    }
    loadNext();
  });
}

show("panelVersion", PANEL_VERSION);
byId("port").value = port;
byId("port").onchange = changePort;
byId("reconnect").onclick = reconnect;
byId("clearLog").onclick = clearLog;

// Close cleanly on a panel reload, so the server frees the slot at once.
window.addEventListener("beforeunload", function () {
  var old = ws;
  ws = null;
  if (old) old.close();
});

// Small delay to let ExtendScript engine initialize
log("Panel " + PANEL_VERSION + " starting");
setTimeout(loadJSX, 1000);
setInterval(refreshStatus, STATUS_MS);

// Watchdog: the MCP server only listens while a Claude session owns it, so the
// panel must survive arbitrarily long stretches with nothing on the port.
// connect() returns early when the socket is OPEN or CONNECTING, so polling it
// is cheap and cannot disturb a healthy connection.
// Not gated on jsxLoaded: the socket does not depend on the ExtendScript engine,
// and gating it means a stalled engine leaves the panel dark forever.
setInterval(connect, 5000);
