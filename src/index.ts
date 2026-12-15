#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startHttpServer } from "./http.js";
import { createServer } from "./server.js";

/**
 * 起動方法:
 * - 引数なし: stdio（Claude Code / Claude Desktop のローカル MCP として使う）
 * - `--http <host:port>` または環境変数 MCP_HTTP_ADDR: Streamable HTTP（/mcp）
 *   許可する Host ヘッダーは `--http-allow-host <host>`（複数可）か MCP_ALLOWED_HOSTS（カンマ区切り）
 */
function readFlag(argv: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== name) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) {
      throw new Error(`${name} には値を指定してください`);
    }
    values.push(v);
    i++;
  }
  return values;
}

const argv = process.argv.slice(2);
const httpAddr = readFlag(argv, "--http").at(-1) ?? process.env.MCP_HTTP_ADDR;

if (httpAddr) {
  const allowedHosts = [
    ...readFlag(argv, "--http-allow-host"),
    ...(process.env.MCP_ALLOWED_HOSTS ?? "").split(","),
  ].filter((h) => h.trim() !== "");
  await startHttpServer(httpAddr, { allowedHosts });
} else {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error("transit-yahoo MCP server running (stdio)");
}
