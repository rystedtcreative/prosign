#!/usr/bin/env node
'use strict';

/**
 * ProSign Stdio MCP Server
 *
 * Pure HTTP client of the ProSign Bearer API (/api/v1).
 * - Never opens the SQLite database, file store, or admin session.
 * - Never logs or echoes SIGN_API_KEY.
 * - Exposes no tool to send a first invite, return a signing URL, delete proposals, or read audit logs.
 */

const readline = require('node:readline');
const { MARKUP_BLOCKS, MARKUP_GUIDE } = require('../services/markup-guide');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'prosign-mcp', version: '1.0.0' };

const READ_TOOLS = [
  {
    name: 'prosign_list_proposals',
    description:
      'List proposals with optional filters. Note: open, no_reply, unsigned, and status are mutually exclusive. Never returns invite tokens or secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        open: { type: 'boolean', description: 'Filter to sent or viewed proposals.' },
        no_reply: { type: 'boolean', description: 'Filter to sent (unviewed) proposals.' },
        unsigned: { type: 'boolean', description: 'Filter to open proposals whose latest signer has not signed.' },
        status: { type: 'string', enum: ['draft', 'sent', 'viewed', 'signed', 'expired', 'lost'] },
        client: { type: 'string', description: 'Substring match on client name.' },
        title: { type: 'string', description: 'Substring match on proposal title.' },
        signer: { type: 'string', description: 'Substring match on latest signer name or email.' },
        amount_band: { type: 'string', enum: ['under_2500', '2500_5000', '5000_10000', '10000_plus'] },
        amount_min_cents: { type: 'integer', minimum: 0, description: 'Minimum amount in cents (inclusive).' },
        amount_max_cents: { type: 'integer', minimum: 0, description: 'Maximum amount in cents (inclusive).' },
        sent_after: { type: 'string', description: 'YYYY-MM-DD or ISO-8601 lower bound on last invite sent.' },
        sent_before: { type: 'string', description: 'YYYY-MM-DD or ISO-8601 upper bound on last invite sent.' },
        created_after: { type: 'string', description: 'YYYY-MM-DD or ISO-8601 lower bound on proposal creation.' },
        created_before: { type: 'string', description: 'YYYY-MM-DD or ISO-8601 upper bound on proposal creation.' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prosign_get_proposal',
    description:
      'Get a single proposal by ID including its markup and signer statuses. Never returns invite secrets, signing URLs, evidence HMACs, or audit logs.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'integer', minimum: 1 },
      },
      required: ['proposal_id'],
      additionalProperties: false,
    },
  },
];

const WRITE_TOOLS = [
  {
    name: 'prosign_create_draft',
    description:
      `Create a new proposal in draft status using ProSign block markup, not Markdown or HTML. Valid blocks: ${Object.keys(MARKUP_BLOCKS)
        .map((tag) => `[${tag}]`)
        .join(', ')}. Follow the syntax and example in the markup parameter description. The response includes warnings: if any are listed, content was dropped or misread, so tell the human operator. Drafts cannot be edited through this server; a corrected draft is a new one, and the operator deletes the old one in /admin. Cannot send a first invite; a human operator must send the first invite from /admin.`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 255 },
        markup: { type: 'string', minLength: 1, description: MARKUP_GUIDE },
      },
      required: ['title', 'markup'],
      additionalProperties: false,
    },
  },
  {
    name: 'prosign_mark_lost',
    description: 'Mark a sent or viewed proposal as lost with a structured reason and optional note. Does not send email.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'integer', minimum: 1 },
        reason: { type: 'string', enum: ['declined', 'chose_competitor', 'no_response', 'budget', 'other'] },
        note: { type: 'string', maxLength: 2000 },
      },
      required: ['proposal_id', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'prosign_reopen',
    description: 'Reopen a lost proposal back to sent or viewed (depending on prior view history). Does not send email.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'integer', minimum: 1 },
      },
      required: ['proposal_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'prosign_remind_preview',
    description:
      'Preview a reminder email for an already-invited unsigned signer and obtain a one-time 5-minute confirm_token. Does NOT send email. Show the signer name, email, and subject to the human operator and wait for explicit confirmation before calling prosign_remind_confirm.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'integer', minimum: 1 },
        signer_id: { type: 'integer', minimum: 1 },
      },
      required: ['proposal_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'prosign_remind_confirm',
    description:
      'Send a reminder email using a one-time confirm_token returned by prosign_remind_preview in this session. ONLY call this after a human has reviewed the signer name, email, and subject from the preview and explicitly confirmed.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'integer', minimum: 1 },
        confirm_token: { type: 'string', minLength: 1 },
        signer_id: { type: 'integer', minimum: 1 },
      },
      required: ['proposal_id', 'confirm_token'],
      additionalProperties: false,
    },
  },
];

function createMcpHandler({ apiBase, apiKey, scope = 'write', fetchImpl = globalThis.fetch }) {
  const baseUrl = String(apiBase || '').trim().replace(/\/+$/, '');
  const cleanKey = String(apiKey || '').trim();
  const rawScope = String(scope === undefined || scope === null || scope === '' ? 'write' : scope).trim().toLowerCase();
  if (rawScope !== 'read' && rawScope !== 'write') {
    throw new Error(`Invalid SIGN_API_SCOPE "${scope}". Expected "read" or "write".`);
  }
  const effectiveScope = rawScope;
  const sessionConfirmTokens = new Set();

  if (!baseUrl) {
    throw new Error('SIGN_API_BASE is required.');
  }
  if (!cleanKey) {
    throw new Error('SIGN_API_KEY is required.');
  }

  const tools = effectiveScope === 'read' ? READ_TOOLS : [...READ_TOOLS, ...WRITE_TOOLS];
  const toolNames = new Set(tools.map((t) => t.name));

  async function callApi(method, pathAndQuery, body) {
    const url = `${baseUrl}${pathAndQuery}`;
    const opts = {
      method,
      headers: {
        Authorization: `Bearer ${cleanKey}`,
        Accept: 'application/json',
      },
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }

    const resp = await fetchImpl(url, opts);
    const data = await resp.json().catch(() => ({ error: { code: 'invalid_response', message: 'Non-JSON response from API.' } }));
    return { ok: resp.ok, status: resp.status, data };
  }

  async function executeTool(name, args = {}) {
    if (!toolNames.has(name)) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'unknown_tool', message: `Tool "${name}" is not available in scope "${effectiveScope}".` } }) }],
      };
    }

    let apiRes;
    switch (name) {
      case 'prosign_list_proposals': {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(args || {})) {
          if (v !== undefined && v !== null && v !== '') {
            params.set(k, String(v));
          }
        }
        const qs = params.toString();
        apiRes = await callApi('GET', `/api/v1/proposals${qs ? `?${qs}` : ''}`);
        break;
      }

      case 'prosign_get_proposal':
        apiRes = await callApi('GET', `/api/v1/proposals/${encodeURIComponent(args.proposal_id)}`);
        break;

      case 'prosign_create_draft':
        apiRes = await callApi('POST', '/api/v1/proposals', {
          title: args.title,
          markup: args.markup,
        });
        break;

      case 'prosign_mark_lost':
        apiRes = await callApi('POST', `/api/v1/proposals/${encodeURIComponent(args.proposal_id)}/lost`, {
          reason: args.reason,
          note: args.note,
        });
        break;

      case 'prosign_reopen':
        apiRes = await callApi('POST', `/api/v1/proposals/${encodeURIComponent(args.proposal_id)}/reopen`, {});
        break;

      case 'prosign_remind_preview':
        apiRes = await callApi('POST', `/api/v1/proposals/${encodeURIComponent(args.proposal_id)}/remind/preview`, {
          signer_id: args.signer_id,
        });
        if (apiRes.ok && apiRes.data && apiRes.data.confirm_token) {
          sessionConfirmTokens.add(apiRes.data.confirm_token);
        }
        break;

      case 'prosign_remind_confirm': {
        const token = String(args.confirm_token || '').trim();
        if (!token || !sessionConfirmTokens.has(token)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: {
                    code: 'preview_required',
                    message:
                      'confirm_token must come from a prosign_remind_preview call in this session after human confirmation.',
                  },
                }),
              },
            ],
          };
        }
        apiRes = await callApi('POST', `/api/v1/proposals/${encodeURIComponent(args.proposal_id)}/remind/confirm`, {
          confirm_token: token,
          signer_id: args.signer_id,
        });
        sessionConfirmTokens.delete(token);
        break;
      }
    }

    return {
      isError: !apiRes.ok,
      content: [{ type: 'text', text: JSON.stringify(apiRes.data) }],
    };
  }

  async function handleMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC request.' },
      };
    }

    const { id, method, params } = msg;

    // Notifications (no id) require no response
    if (id === undefined) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      try {
        const toolName = params && params.name;
        const toolArgs = (params && params.arguments) || {};
        const result = await executeTool(toolName, toolArgs);
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ error: { code: 'mcp_error', message: err.message } }) }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { handleMessage, tools };
}

function startStdioServer(env = process.env) {
  let handler;
  try {
    handler = createMcpHandler({
      apiBase: env.SIGN_API_BASE,
      apiKey: env.SIGN_API_KEY,
      scope: env.SIGN_API_SCOPE || 'write',
    });
  } catch (err) {
    process.stderr.write(`[prosign-mcp] startup_error: ${err.message}\n`);
    process.exit(1);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const resp = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
      process.stdout.write(JSON.stringify(resp) + '\n');
      return;
    }

    try {
      const response = await handler.handleMessage(parsed);
      if (response) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    } catch {
      const resp = {
        jsonrpc: '2.0',
        id: parsed.id !== undefined ? parsed.id : null,
        error: { code: -32603, message: 'Internal MCP error' },
      };
      process.stdout.write(JSON.stringify(resp) + '\n');
    }
  });
}

if (require.main === module) {
  startStdioServer(process.env);
}

module.exports = {
  createMcpHandler,
  READ_TOOLS,
  WRITE_TOOLS,
};
