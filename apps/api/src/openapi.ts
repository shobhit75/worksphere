export const openapi = {
  openapi: "3.0.3",
  info: {
    title: "WorkSphere Platform API",
    version: "1.0.0",
    description: "Versioned business APIs for organisations, work, workflow, and audit.",
  },
  servers: [{ url: "/v1" }, { url: "http://localhost/api/v1" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      cookieAuth: { type: "apiKey", in: "cookie", name: "access_token" },
    },
  },
  security: [{ bearerAuth: [] }, { cookieAuth: [] }],
  paths: {
    "/auth/login": {
      post: {
        security: [],
        summary: "Login",
        requestBody: {
          content: {
            "application/json": {
              example: { email: "owner@acme.local", password: "Password123!" },
            },
          },
        },
        responses: { "200": { description: "Tokens and user" } },
      },
    },
    "/auth/refresh": { post: { security: [], summary: "Rotate refresh token", responses: { "200": { description: "New tokens" } } } },
    "/auth/logout": { post: { summary: "Revoke refresh family", responses: { "204": { description: "Logged out" } } } },
    "/me": { get: { summary: "Current user", responses: { "200": { description: "Profile" } } } },
    "/organisations": {
      get: { summary: "List organisations", responses: { "200": { description: "Org list" } } },
      post: { summary: "Create organisation (platform admin)", responses: { "201": { description: "Created" } } },
    },
    "/teams": { get: { summary: "List teams" }, post: { summary: "Create team" } },
    "/invitations": { get: { summary: "List invitations" }, post: { summary: "Invite user" } },
    "/projects": { get: { summary: "List projects" }, post: { summary: "Create project" } },
    "/projects/{id}/milestones": { post: { summary: "Create milestone" } },
    "/tasks": { get: { summary: "List tasks" }, post: { summary: "Create task" } },
    "/tasks/{id}": { patch: { summary: "Update task" } },
    "/tasks/{id}/subtasks": { post: { summary: "Create subtask" } },
    "/tasks/{id}/comments": { get: { summary: "List comments" }, post: { summary: "Add comment" } },
    "/tasks/{id}/attachments": { post: { summary: "Upload attachment" } },
    "/activity": { get: { summary: "Activity timeline" } },
    "/workflow-rules": { get: { summary: "List rules" }, post: { summary: "Create rule" } },
    "/notifications": { get: { summary: "List notifications" } },
    "/audit-logs": { get: { summary: "Search audit logs" } },
    "/webhooks": { get: { summary: "List webhook endpoints" }, post: { summary: "Register webhook" } },
    // ---- AI assistant / agent gateway (docs/ai/api.md). Tenant always comes from the session, never the body. ----
    "/ai/status": { get: { tags: ["ai"], summary: "AI availability and caller capabilities", responses: { "200": { description: "{enabled, assistant, agent, retrieval, canApprove}" } } } },
    "/ai/ask": {
      post: {
        tags: ["ai"], summary: "Ask a question; streams a cited answer (Server-Sent Events)",
        description: "Events: meta, status, token*, final | error. Closing the connection cancels the upstream call. 429 sets Retry-After; 503 carries core:\"available\".",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["question"], properties: { question: { type: "string", minLength: 3, maxLength: 2000 }, conversationId: { type: "string", format: "uuid" }, projectId: { type: "string", format: "uuid" } } } } } },
        responses: { "200": { description: "text/event-stream" }, "400": { description: "Validation" }, "403": { description: "Role not allowed" }, "404": { description: "Project not found in your organisation" }, "429": { description: "Rate limited" }, "502": { description: "ai_unavailable" }, "503": { description: "ai_disabled | ai_unavailable" } },
      },
    },
    "/ai/conversations": { get: { tags: ["ai"], summary: "List my conversations" } },
    "/ai/conversations/{id}": { get: { tags: ["ai"], summary: "Read my conversation (messages, citations, feedback)" }, delete: { tags: ["ai"], summary: "Delete my conversation" } },
    "/ai/messages/{id}/feedback": { post: { tags: ["ai"], summary: "Rate an answer and optionally submit a correction", requestBody: { content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["rating"], properties: { rating: { enum: ["up", "down"] }, correction: { type: "string", maxLength: 2000 } } } } } } } },
    "/ai/agent/runs": { post: { tags: ["ai"], summary: "Run the agent; returns proposals that need approval (never changes data itself)" } },
    "/ai/proposals": { get: { tags: ["ai"], summary: "List my AI proposals" } },
    "/ai/proposals/{id}/approve": { post: { tags: ["ai"], summary: "Approve and execute exactly once", responses: { "200": { description: "Executed (replayed:true if already executed)" }, "403": { description: "Auditors cannot approve" }, "409": { description: "stale_state | expired | not_pending" } } } },
    "/ai/proposals/{id}/reject": { post: { tags: ["ai"], summary: "Reject a proposal" } },
    "/ai/proposals/{id}/compensate": { post: { tags: ["ai"], summary: "Undo an executed proposal when safe", responses: { "409": { description: "task_has_activity | stale_state" } } } },
    "/ai/admin/reindex": { post: { tags: ["ai"], summary: "Re-sync this organisation's search index (manager+)" } },
    "/ai/admin/usage": { get: { tags: ["ai"], summary: "Aggregate AI usage without content" } },
    // ---- Ledger capstone (docs/ledger.md) ----
    "/ledger/accounts": { get: { tags: ["ledger"], summary: "List ledger accounts" }, post: { tags: ["ledger"], summary: "Create an account" } },
    "/ledger/transfers": { post: { tags: ["ledger"], summary: "Transfer between accounts", description: "Requires an Idempotency-Key header (8-200 chars). Replays return 200 with replayed:true; same key with a different body returns 409.", parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 8, maxLength: 200 } }], responses: { "201": { description: "Posted" }, "200": { description: "Replayed" }, "409": { description: "insufficient_funds | idempotency_key_reused_with_different_request" } } } },
    "/ledger/transactions/{id}/reverse": { post: { tags: ["ledger"], summary: "Reverse a transaction (at most once; idempotent)" } },
    "/ledger/audit": { get: { tags: ["ledger"], summary: "Re-derive balances from entries and report violations/overdrafts" } },
    "/ledger/webhooks/payments": { post: { tags: ["ledger"], security: [], summary: "Signed payment provider webhook", description: "Header x-signature: t=<unix>,v1=<hex hmac_sha256(secret, t + '.' + rawBody)>. Duplicates return 200 {duplicate:true}.", responses: { "200": { description: "Applied or duplicate" }, "401": { description: "invalid_signature" }, "409": { description: "event_id_reused_with_different_payload | unknown_payment_retry_later" } } } },
    "/billing/checkout": { post: { summary: "Stripe sandbox checkout stub" } },
  },
};
