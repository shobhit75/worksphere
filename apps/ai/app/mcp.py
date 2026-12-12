"""Minimal MCP-compatible adapter (JSON-RPC 2.0 over HTTP) exposing the SAME governed tool registry.

It adds no capabilities: the allow-list, per-role scopes, argument/output validation and the
propose-only rule for writes all apply exactly as they do for the agent. Write tools return an
"approval_required" draft; they never execute. Tools that take URLs, SQL or shell commands do not exist.
"""
from __future__ import annotations

import json
from typing import Any

from .security import Principal
from .tools.registry import ToolContext

PROTOCOL_VERSION = "2025-03-26"


def _err(id_: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": id_, "error": {"code": code, "message": message}}


def _ok(id_: Any, result: Any) -> dict:
    return {"jsonrpc": "2.0", "id": id_, "result": result}


async def handle(c, p: Principal, body: Any) -> dict | None:
    if not isinstance(body, dict) or body.get("jsonrpc") != "2.0" or not isinstance(body.get("method"), str):
        return _err(None, -32600, "Invalid Request")
    id_, method, params = body.get("id"), body["method"], body.get("params") or {}
    if method == "initialize":
        return _ok(id_, {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {"listChanged": False}},
                         "serverInfo": {"name": "worksphere-tools", "version": "1.0.0"}})
    if method.startswith("notifications/"):
        return None
    if method == "ping":
        return _ok(id_, {})
    if method == "tools/list":
        tools = [{
            "name": t.name, "description": t.description, "inputSchema": t.args_model.model_json_schema(),
            "annotations": {"readOnlyHint": t.read_only, "destructiveHint": False, "idempotentHint": t.read_only,
                            "openWorldHint": False, "x-required-scope": t.scope},
        } for t in c.tools.allowed_for(p)]
        return _ok(id_, {"tools": tools})
    if method == "tools/call":
        if not isinstance(params, dict) or not isinstance(params.get("name"), str):
            return _err(id_, -32602, "Invalid params")
        ctx = ToolContext(principal=p, store=c.tasks, vectors=c.store, embedder=c.embedder, settings=c.settings)
        out = await c.tools.call(ctx, params["name"], params.get("arguments") or {}, max_chars=c.settings.tool_max_result_chars)
        if not out.ok:
            return _ok(id_, {"isError": True, "content": [{"type": "text", "text": f"tool_error:{out.error}"}]})
        if out.draft is not None:
            structured = {"status": "approval_required", "summary": out.draft.summary, "args": out.draft.args}
            text = "Proposal drafted. It has NOT been applied; a person must approve it in WorkSphere."
        else:
            structured, text = {"result": out.data}, json.dumps(out.data)
        return _ok(id_, {"isError": False, "content": [{"type": "text", "text": text}], "structuredContent": structured})
    return _err(id_, -32601, "Method not found")
