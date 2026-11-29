// Minimal, stateless MCP JSON-RPC handler shared by the Worker and stdio entry points.
import { RegistryClient } from "./registry.js";
import { TOOLS, callTool } from "./tools.js";
import { SNAPSHOT_TOOL, SnapshotTasks, TASKS_EXTENSION } from "./tasks.js";

export const SERVER_INFO = { name: "smithery-registry-mcp", title: "MCP Registry search", version: "2.0.0" };
export const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "Searches the official MCP Registry (registry.modelcontextprotocol.io). Use registry_search_servers to find servers, registry_get_server for details and registry_install_config for ready-to-paste client config. The smithery_* tools are v1 aliases.";

type Id = string | number | null;
export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: Id;
  method: string;
  params?: Record<string, unknown>;
}
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: Id; result: unknown }
  | { jsonrpc: "2.0"; id: Id; error: { code: number; message: string; data?: unknown } };

const err = (id: Id, code: number, message: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

/** Returns null for notifications (no id), which get no response. */
export async function handleMessage(client: RegistryClient, msg: unknown, tasks?: SnapshotTasks): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== "object" || (msg as JsonRpcRequest).jsonrpc !== "2.0" || typeof (msg as JsonRpcRequest).method !== "string") {
    return err((msg as { id?: Id })?.id ?? null, -32600, "Invalid Request");
  }
  const req = msg as JsonRpcRequest;
  const isNotification = req.id === undefined;
  const id = req.id ?? null;
  const meta = req.params?._meta as Record<string, unknown> | undefined;
  // Legacy clients also send _meta, including progressToken and tracing fields.
  // Either reserved modern field signals intent so incomplete metadata still fails validation.
  const modernMetadata = !!meta && typeof meta === "object" && (
    Object.hasOwn(meta, "io.modelcontextprotocol/protocolVersion")
    || Object.hasOwn(meta, "io.modelcontextprotocol/clientCapabilities")
  );
  const modern = !!tasks && (req.method === "server/discover" || req.method.startsWith("tasks/") || modernMetadata);
  const reply = (result: unknown): JsonRpcResponse | null => (isNotification ? null : {
    jsonrpc: "2.0", id, result: modern ? { ...(result as object), resultType: "complete" } : result,
  });
  if (modern) {
    if (!meta || typeof meta !== "object" || Array.isArray(meta) || typeof meta["io.modelcontextprotocol/protocolVersion"] !== "string"
        || !meta["io.modelcontextprotocol/clientCapabilities"] || typeof meta["io.modelcontextprotocol/clientCapabilities"] !== "object"
        || Array.isArray(meta["io.modelcontextprotocol/clientCapabilities"])) {
      return isNotification ? null : err(id, -32602, "Modern requests require protocolVersion and clientCapabilities in params._meta");
    }
    if (meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") return {
      jsonrpc: "2.0", id, error: { code: -32022, message: "Unsupported modern protocol version",
        data: { supported: ["2026-07-28", ...SUPPORTED_VERSIONS], requested: meta["io.modelcontextprotocol/protocolVersion"] } },
    };
  }
  const capabilities = meta?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Record<string, unknown> } | undefined;
  const settings = capabilities?.extensions?.[TASKS_EXTENSION];
  const optedIn = !!settings && typeof settings === "object" && !Array.isArray(settings);
  if (tasks && (req.method.startsWith("tasks/") || req.method === "tools/call" && req.params?.name === SNAPSHOT_TOOL.name)) {
    if (isNotification) return null;
    if (!modern || !optedIn) return {
      jsonrpc: "2.0", id, error: { code: -32021, message: "Tasks capability required",
        data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } } },
    };
    if (req.method === "tools/call") {
      try {
        const args = req.params?.arguments as Record<string, unknown> | undefined;
        if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((key) => key !== "since")) {
          return err(id, -32602, "Snapshot arguments require only since");
        }
        const task = tasks.create(client, args?.since);
        return { jsonrpc: "2.0", id, result: { ...task, resultType: "task" } };
      } catch (error) {
        return err(id, -32602, error instanceof Error ? error.message : "Invalid snapshot request");
      }
    }
    const task = tasks.get(req.params?.taskId);
    if (!task) return err(id, -32602, "Unknown or expired task");
    switch (req.method) {
      case "tasks/get": return reply({ ...task });
      case "tasks/cancel": tasks.cancel(task); return reply({});
      case "tasks/update": {
        const responses = req.params?.inputResponses;
        if (!responses || typeof responses !== "object" || Array.isArray(responses)) return err(id, -32602, "inputResponses must be an object");
        return reply({});
      }
      default: return err(id, -32601, "Unknown Tasks method");
    }
  }

  switch (req.method) {
    case "server/discover":
      if (!tasks) return isNotification ? null : err(id, -32601, "Modern discovery is available on the stdio pilot");
      return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } }, instructions: INSTRUCTIONS });
    case "initialize": {
      const asked = String(req.params?.protocolVersion ?? "");
      const protocolVersion = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0];
      return reply({ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tasks ? [...TOOLS, SNAPSHOT_TOOL] : TOOLS,
        ...(modern ? { ttlMs: 3_600_000, cacheScope: "public" } : {}),
      });
    case "tools/call": {
      const name = req.params?.name;
      if (typeof name !== "string") return isNotification ? null : err(id, -32602, "params.name is required");
      if (!TOOLS.some((t) => t.name === name)) return isNotification ? null : err(id, -32602, `Unknown tool: ${name}`);
      return reply(await callTool(client, name, req.params?.arguments));
    }
    default:
      return isNotification ? null : err(id, -32601, `Method not found: ${req.method}`);
  }
}

export async function handlePayload(client: RegistryClient, payload: unknown, tasks?: SnapshotTasks): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    const out = (await Promise.all(payload.map((m) => handleMessage(client, m, tasks)))).filter((r): r is JsonRpcResponse => r !== null);
    return out.length ? out : null;
  }
  return handleMessage(client, payload, tasks);
}
