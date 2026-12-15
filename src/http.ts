/**
 * Streamable HTTP トランスポート（ステートレス）。
 *
 * - POST /mcp だけを受け付ける。リクエストごとに McpServer とトランスポートを作り、
 *   レスポンスを返したら捨てる（セッションを持たないので、再起動してもクライアントは困らない）。
 * - GET /health はコンテナのヘルスチェック用。
 * - 認証は持たない。リモートに出すときは、前段（Cloudflare Access など）で認証し、
 *   このサーバー自体はループバックだけで待ち受ける前提。
 * - Host ヘッダーは許可リスト（ループバック + allowedHosts）で検査する（DNS リバインディング対策）。
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

export interface HttpOptions {
  /** Host ヘッダーとして受け付けるホスト名（ポートなし）。ループバックは常に許可する */
  allowedHosts: string[];
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const MAX_BODY_BYTES = 1024 * 1024;
const SHUTDOWN_GRACE_MS = 5_000;

class BodyTooLargeError extends Error {}

/** "127.0.0.1:8770" / "[::1]:8770" / "0.0.0.0:8770" を分解する */
export function parseListenAddr(addr: string): { host: string; port: number } {
  const m = addr.match(/^(\[[0-9a-fA-F:.]+\]|[^:[\]]+):(\d{1,5})$/);
  const port = m ? Number(m[2]) : NaN;
  if (!m || port < 1 || port > 65535) {
    throw new Error(`待ち受けアドレスは host:port の形で指定してください（例: 127.0.0.1:8770）: ${addr}`);
  }
  return { host: m[1].replace(/^\[|\]$/g, ""), port };
}

/** Host ヘッダーからポートを除いたホスト名（小文字）を取り出す */
function hostnameOf(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const h = header.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end === -1 ? undefined : h.slice(0, end + 1);
  }
  return h.split(":")[0] || undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    // ステートレスなので、サーバー起点の SSE（GET）とセッション終了（DELETE）は提供しない
    sendJsonRpcError(res, 405, -32000, "Method not allowed.", { Allow: "POST" });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    if (e instanceof BodyTooLargeError) {
      sendJsonRpcError(res, 413, -32600, "Request body too large.");
    } else {
      sendJsonRpcError(res, 400, -32700, "Parse error.");
    }
    return;
  }

  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // 進捗通知などのストリーミングは使わないので、1回の JSON で返す
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("MCP request failed:", e);
    if (!res.headersSent) sendJsonRpcError(res, 500, -32603, "Internal server error.");
  }
}

export async function startHttpServer(addr: string, options: HttpOptions): Promise<void> {
  const { host, port } = parseListenAddr(addr);
  const allowedHosts = new Set(
    [...LOOPBACK_HOSTS, ...options.allowedHosts].map((h) => h.trim().toLowerCase()).filter(Boolean),
  );

  const httpServer = createHttpServer((req, res) => {
    const started = Date.now();
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    // 経路の検索内容は利用者の行動そのものなので、ログにはメソッド・パス・結果だけを残す
    res.on("finish", () => {
      if (path !== "/health") {
        console.error(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`);
      }
    });

    const hostname = hostnameOf(req.headers.host);
    if (!hostname || !allowedHosts.has(hostname)) {
      sendJson(res, 403, { error: "forbidden host" });
      return;
    }

    if (path === "/health") {
      if (req.method === "GET" || req.method === "HEAD") {
        sendJson(res, 200, { status: "ok", name: SERVER_NAME, version: SERVER_VERSION });
      } else {
        sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET, HEAD" });
      }
      return;
    }

    if (path === "/mcp") {
      void handleMcp(req, res);
      return;
    }

    sendJson(res, 404, { error: "not found" });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const extra = [...allowedHosts].filter((h) => !LOOPBACK_HOSTS.includes(h));
  console.error(
    `${SERVER_NAME} MCP server running (Streamable HTTP, stateless) on http://${addr}/mcp` +
      (extra.length > 0 ? ` — allowed hosts: ${extra.join(", ")}` : " — loopback hosts only"),
  );

  const shutdown = (signal: string) => {
    console.error(`${signal} received, shutting down`);
    httpServer.close(() => process.exit(0));
    httpServer.closeIdleConnections();
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
