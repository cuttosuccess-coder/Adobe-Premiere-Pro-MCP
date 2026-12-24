import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { loadConfig } from "./config.js";
import { SERVER_VERSION, PROTOCOL_VERSION, compareVersions } from "./version.js";

const WS_PORT = loadConfig().port;
const TIMEOUT_MS = Number(process.env.PPRO_MCP_TIMEOUT_MS) || 30000;
const REBIND_MS = 3000;
const HEARTBEAT_MS = 10000;

// Sent when a newer panel takes over, so the older one stops reconnecting
// instead of the two endlessly replacing each other.
const CLOSE_REPLACED = 4001;

interface PanelInfo {
  version: string;
  protocol: number;
}

interface Pending {
  socket: WebSocket;
  functionName: string;
  timer: NodeJS.Timeout;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
}

let cepSocket: WebSocket | null = null;
let panel: PanelInfo | null = null;
let connectedAt: number | null = null;
let portState: "starting" | "listening" | "in_use" | "error" = "starting";
let requestId = 0;
const pendingRequests = new Map<string, Pending>();

function settle(id: string): Pending | undefined {
  const pending = pendingRequests.get(id);
  if (pending) {
    clearTimeout(pending.timer);
    pendingRequests.delete(id);
  }
  return pending;
}

function rejectAll(socket: WebSocket, reason: string) {
  for (const [id, pending] of pendingRequests) {
    if (pending.socket === socket) settle(id)?.reject(new Error(`${reason} (${pending.functionName})`));
  }
}

function errorText(error: unknown): string {
  return typeof error === "string" ? error : JSON.stringify(error);
}

function handleMessage(ws: WebSocket, raw: string) {
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch (e) {
    console.error("[Bridge] Ignored a message that is not valid JSON:", e);
    return;
  }
  if (!msg || typeof msg !== "object") return;

  // Panels from 1.1.0 introduce themselves. Older ones never do, and are left
  // alone: they would treat any message from here as a command.
  if (msg.type === "hello") {
    if (ws !== cepSocket) return;
    panel = { version: String(msg.version), protocol: Number(msg.protocol) };
    const compatibility = compareVersions(panel);
    if (compatibility.status !== "match") console.error(`[Bridge] ${compatibility.message}`);
    ws.send(JSON.stringify({ type: "hello", version: SERVER_VERSION, protocol: PROTOCOL_VERSION, compatibility }));
    return;
  }

  // Only the panel that was asked may answer.
  if (pendingRequests.get(msg.id)?.socket !== ws) return;
  const pending = settle(msg.id)!;
  if (msg.error) pending.reject(new Error(errorText(msg.error)));
  else pending.resolve(msg.result);
}

function attachHandlers(server: WebSocketServer) {
  server.on("connection", (ws) => {
    console.error("[Bridge] CEP panel connected");
    const previous = cepSocket;
    const previousSaidHello = panel !== null;
    cepSocket = ws;
    panel = null;
    connectedAt = Date.now();
    if (previous) {
      rejectAll(previous, "The panel reconnected before answering. Check the timeline before retrying");
      if (previousSaidHello) previous.close(CLOSE_REPLACED, "replaced by a newer panel");
    }

    // Browsers answer pings by themselves, so this works with older panels too.
    let missed = 0;
    ws.on("pong", () => { missed = 0; });
    const heartbeat = setInterval(() => {
      if (missed >= 2) {
        console.error("[Bridge] CEP panel stopped responding");
        ws.terminate();
        return;
      }
      missed++;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, HEARTBEAT_MS);

    ws.on("message", (data) => handleMessage(ws, data.toString()));
    ws.on("error", (err) => console.error("[Bridge] CEP panel socket error:", err.message));
    ws.on("close", () => {
      clearInterval(heartbeat);
      rejectAll(ws, "CEP panel disconnected");
      // A replaced socket closing late must not take the live one down with it.
      if (cepSocket !== ws) return;
      console.error("[Bridge] CEP panel disconnected");
      cepSocket = null;
      panel = null;
      connectedAt = null;
    });
  });
}

// The panel is a local file on this computer. Refuse other computers and web
// pages, which could otherwise pose as Premiere Pro.
function isLocalPanel({ req, origin }: { req: IncomingMessage; origin: string }): boolean {
  const address = req.socket.remoteAddress ?? "";
  const loopback = address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
  return loopback && !/^https?:/i.test(origin ?? "");
}

// Every Claude window spawns its own `node server.js`, but only one can bind
// WS_PORT for the Premiere CEP bridge. A loser must NOT give up permanently:
// whichever instance holds the port may exit at any time (window closed, session
// restarted), and without a retry every surviving instance stays useless for the
// rest of its life, reporting "Premiere Pro is not connected" forever.
function bind() {
  const server = new WebSocketServer({ port: WS_PORT, verifyClient: isLocalPanel });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      // Another instance owns the bridge. Retry until it releases the port.
      portState = "in_use";
      try {
        server.close();
      } catch {}
      setTimeout(bind, REBIND_MS);
    } else {
      portState = "error";
      console.error("[Bridge] WebSocket server error:", err);
    }
  });

  server.on("listening", () => {
    portState = "listening";
    console.error(`[Bridge] WebSocket server listening on port ${WS_PORT}`);
  });

  attachHandlers(server);
}

bind();

export function isConnected(): boolean {
  return cepSocket !== null && cepSocket.readyState === WebSocket.OPEN;
}

export function getPort(): number {
  return WS_PORT;
}

export function bridgeStatus() {
  const connected = isConnected();
  return {
    connected,
    port: WS_PORT,
    port_state: portState,
    connected_seconds: connected && connectedAt ? Math.round((Date.now() - connectedAt) / 1000) : null,
    pending_requests: pendingRequests.size,
    server_version: SERVER_VERSION,
    panel_version: panel?.version ?? null,
    compatibility: connected ? compareVersions(panel) : null,
  };
}

function notConnectedMessage(): string {
  return portState === "in_use"
    ? `Premiere Pro is not connected here: another Claude window is using port ${WS_PORT}. Close that window, and this one takes over by itself.`
    : "Premiere Pro is not connected. Make sure the MCP Bridge panel is open in Premiere Pro.";
}

export function callPremiere(functionName: string, args: any[] = [], timeoutMs = TIMEOUT_MS): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = cepSocket;
    if (!socket || !isConnected()) {
      reject(new Error(notConnectedMessage()));
      return;
    }

    const id = String(++requestId);
    const timer = setTimeout(() => {
      settle(id)?.reject(new Error(
        `Timeout waiting for Premiere Pro response (${functionName}). It may still finish, so check the project before retrying. An open dialog in Premiere Pro also causes this.`,
      ));
    }, timeoutMs);
    pendingRequests.set(id, { socket, functionName, timer, resolve, reject });

    socket.send(JSON.stringify({ id, functionName, args }), (err) => {
      if (err) settle(id)?.reject(new Error(`Could not send ${functionName} to Premiere Pro: ${err.message}`));
    });
  });
}

// ExtendScript answers can arrive as an object, a JSON string, or a string the
// panel wrapped as { value }. Give callers the data either way.
export function unwrapResult(result: any): any {
  const text = result && typeof result === "object" && Object.keys(result).length === 1 && typeof result.value === "string"
    ? result.value
    : result;
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function toolResult(result: any) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
  };
}
