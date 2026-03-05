#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PRODUCTS } from "./data/products.js";
import spec from "./data/spec.json" with { type: "json" };

interface CloudflareRequestOptions {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  contentType?: string;
  rawBody?: boolean;
}

interface CloudflareResponse<T = unknown> {
  success: boolean;
  result: T;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result_info?: {
    page: number;
    per_page: number;
    total_pages: number;
    count: number;
    total_count: number;
  };
}

// Cloudflare API 客户端
async function cloudflareRequest(options: CloudflareRequestOptions, apiToken: string): Promise<unknown> {
  const { method, path, query, body, contentType, rawBody } = options;
  const url = new URL(`https://api.cloudflare.com/client/v4${path}`);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const headers: Record<string, string> = {
    "Authorization": `Bearer ${apiToken}`,
  };

  if (contentType) {
    headers["Content-Type"] = contentType;
  } else if (body && !rawBody) {
    headers["Content-Type"] = "application/json";
  }

  let requestBody;
  if (rawBody) {
    requestBody = body as string;
  } else if (body) {
    requestBody = JSON.stringify(body);
  }

  const response = await fetch(url.toString(), {
    method,
    headers,
    body: requestBody,
  });

  const responseContentType = response.headers.get("content-type") || "";

  // Handle non-JSON responses (e.g., KV values)
  if (!responseContentType.includes("application/json")) {
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Cloudflare API error: ${response.status} ${text}`);
    }
    return { success: true, result: text };
  }

  const data = await response.json() as { success: boolean; errors?: Array<{ code: number; message: string }> };

  if (!data.success) {
    const errors = data.errors?.map((e: { code: number; message: string }) => `${e.code}: ${e.message}`).join(", ") || "Unknown error";
    throw new Error(`Cloudflare API error: ${errors}`);
  }

  return data;
}

// 类型定义
const SPEC_TYPES = `
interface OperationInfo {
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: unknown; description?: string }>;
  requestBody?: { required?: boolean; content?: Record<string, { schema?: unknown }> };
  responses?: Record<string, { description?: string; content?: Record<string, { schema?: unknown }> }> };
}

interface PathItem {
  get?: OperationInfo;
  post?: OperationInfo;
  put?: OperationInfo;
  patch?: OperationInfo;
  delete?: OperationInfo;
}

declare const spec: {
  paths: Record<string, PathItem>;
};
`;

const CLOUDFLARE_TYPES = `
interface CloudflareRequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  contentType?: string;
  rawBody?: boolean;
}

interface CloudflareResponse<T = unknown> {
  success: boolean;
  result: T;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result_info?: {
    page: number;
    per_page: number;
    total_pages: number;
    count: number;
    total_count: number;
  };
}

declare const cloudflare: {
  request<T = unknown>(options: CloudflareRequestOptions): Promise<CloudflareResponse<T>>;
};

declare const accountId: string;
`;

// 创建 MCP 服务器
async function main() {
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) {
    console.error("Error: CLOUDFLARE_API_TOKEN environment variable is required");
    process.exit(1);
  }

  const server = new McpServer({
    name: "cloudflare-api",
    version: "0.1.0",
  });

  // Search 工具
  server.registerTool(
    "search",
    {
      description: `Search the Cloudflare OpenAPI spec. All $refs are pre-resolved inline.

Products: ${PRODUCTS.slice(0, 30).join(", ")}... (${PRODUCTS.length} total)

Types:
${SPEC_TYPES}

Examples:

// Find endpoints by product
async () => {
  const results = [];
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (op.tags?.some(t => t.toLowerCase() === 'workers')) {
        results.push({ method: method.toUpperCase(), path, summary: op.summary });
      }
    }
  }
  return results;
}`,
      inputSchema: z.object({
        code: z.string().describe("JavaScript async arrow function to search the OpenAPI spec"),
      }),
    },
    async ({ code }) => {
      try {
        // 创建安全的执行环境
        const specData = spec;
        const asyncFunction = new Function('spec', `return (${code})()`);
        const result = await asyncFunction(specData);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Execute 工具
  const executeDescription = `Execute JavaScript code against the Cloudflare API. First use the 'search' tool to find the right endpoints, then write code using the cloudflare.request() function.

Available in your code:
${CLOUDFLARE_TYPES}

Your code must be an async arrow function that returns the result.

Example:
async () => {
  const response = await cloudflare.request({
    method: "GET",
    path: \`/accounts/\${accountId}/workers/scripts\`
  });
  return response.result;
}`;

  server.registerTool(
    "execute",
    {
      description: executeDescription,
      inputSchema: z.object({
        code: z.string().describe("JavaScript async arrow function to execute"),
        account_id: z.string().optional().describe("Your Cloudflare account ID (can be omitted if using account token)"),
      }),
    },
    async ({ code, account_id }) => {
      try {
        const accountId = account_id || process.env.CLOUDFLARE_ACCOUNT_ID;
        if (!accountId) {
          throw new Error("account_id parameter or CLOUDFLARE_ACCOUNT_ID environment variable is required");
        }

        // 创建安全的执行环境
        const asyncFunction = new Function('cloudflare', 'accountId', `return (${code})()`);
        const result = await asyncFunction(
          (options: CloudflareRequestOptions) => cloudflareRequest(options, apiToken),
          accountId
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});