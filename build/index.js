import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "./server";
async function verifyToken(token) {
    const headers = { Authorization: `Bearer ${token}` };
    try {
        // Run user token verification and accounts fetch in parallel
        const [userResponse, accountsResponse] = await Promise.all([
            fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", { headers }),
            fetch("https://api.cloudflare.com/client/v4/accounts", { headers }),
        ]);
        const [userData, accountsData] = await Promise.all([
            userResponse.json(),
            accountsResponse.json(),
        ]);
        // User token is valid
        if (userData.success) {
            return { valid: true };
        }
        // Try account token path
        if (!accountsData.success || !accountsData.result?.length) {
            const errorMsg = userData.errors?.map(e => e.message).join(", ") || "Invalid token";
            return { valid: false, error: errorMsg };
        }
        if (accountsData.result.length > 1) {
            return { valid: false, error: "Token has access to multiple accounts - use a single-account token" };
        }
        // /accounts succeeded, token is valid - use the account ID
        return { valid: true, accountId: accountsData.result[0].id };
    }
    catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return { valid: false, error: `Failed to verify token: ${message}` };
    }
}
function extractToken(authHeader) {
    const match = authHeader.match(/Bearer\s+(\S+)/);
    return match ? match[1] : null;
}
function jsonError(message, status = 401) {
    return new Response(JSON.stringify({ error: message }), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}
export default {
    async fetch(request, env, ctx) {
        const authHeader = request.headers.get("Authorization");
        if (!authHeader) {
            return jsonError("Authorization header required");
        }
        const token = extractToken(authHeader);
        if (!token) {
            return jsonError("Invalid Authorization header format");
        }
        const verification = await verifyToken(token);
        if (!verification.valid) {
            return jsonError(verification.error || "Token verification failed");
        }
        const server = createServer(env, token, verification.accountId);
        const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });
        await server.connect(transport);
        const response = await transport.handleRequest(request);
        ctx.waitUntil(transport.close());
        return response;
    },
};
