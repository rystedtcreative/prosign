'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  startTestServer,
  TEST_API_READ,
  TEST_API_WRITE,
  SAMPLE_MARKUP,
} = require('./helpers');

class StdioMcpClient {
  constructor(env) {
    this.proc = spawn(process.execPath, [path.resolve(__dirname, '../mcp/server.js')], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.stderr = '';
    this.stdoutAll = '';
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';

    this.proc.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });
    this.proc.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      this.stdoutAll += str;
      this.buffer += str;
      let nl;
      while ((nl = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolver = this.pending.get(msg.id);
        if (resolver) {
          this.pending.delete(msg.id);
          resolver(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}`)), 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

test('MCP stdio server: read scope exposes only list/get; write scope drafts & preview-confirms without first-invite or key leaks', async () => {
  const srv = await startTestServer();
  let readMcp;
  let writeMcp;

  try {
    // 1. Read-scoped MCP process
    readMcp = new StdioMcpClient({
      SIGN_API_BASE: srv.baseUrl,
      SIGN_API_KEY: TEST_API_READ,
      SIGN_API_SCOPE: 'read',
    });

    const initRead = await readMcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(initRead.result.serverInfo.name, 'prosign-mcp');

    const readTools = (await readMcp.request('tools/list')).result.tools.map((t) => t.name);
    assert.deepEqual(readTools, ['prosign_list_proposals', 'prosign_get_proposal']);

    // Read MCP refuses write tool
    const blockedCreate = await readMcp.request('tools/call', {
      name: 'prosign_create_draft',
      arguments: { title: 'No', markup: SAMPLE_MARKUP },
    });
    assert.equal(blockedCreate.result.isError, true);

    // 2. Write-scoped MCP process
    writeMcp = new StdioMcpClient({
      SIGN_API_BASE: srv.baseUrl,
      SIGN_API_KEY: TEST_API_WRITE,
      SIGN_API_SCOPE: 'write',
    });

    const writeToolDefs = (await writeMcp.request('tools/list')).result.tools;
    const writeToolNames = writeToolDefs.map((t) => t.name);
    assert.equal(writeToolNames.length, 7);
    // Verify NO tool sends a first invite, deletes, returns signing URLs, or reads audit logs
    for (const name of writeToolNames) {
      assert.ok(!/invite|delete|audit|sign_url|pdf/i.test(name), `Unexpected MCP tool: ${name}`);
    }

    // Create draft via MCP -> stays draft, zero emails sent
    const createRes = await writeMcp.request('tools/call', {
      name: 'prosign_create_draft',
      arguments: { title: 'MCP Draft Proposal', markup: SAMPLE_MARKUP },
    });
    assert.equal(createRes.result.isError, false);
    const createdProposal = JSON.parse(createRes.result.content[0].text).proposal;
    assert.equal(createdProposal.status, 'draft');
    assert.equal(srv.readCapturedMail().length, 0);

    // List and get via read-scoped MCP
    const listRes = await readMcp.request('tools/call', {
      name: 'prosign_list_proposals',
      arguments: { status: 'draft' },
    });
    assert.equal(listRes.result.isError, false);
    const listed = JSON.parse(listRes.result.content[0].text).proposals;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, createdProposal.id);

    const getRes = await readMcp.request('tools/call', {
      name: 'prosign_get_proposal',
      arguments: { proposal_id: createdProposal.id },
    });
    assert.equal(getRes.result.isError, false);
    assert.equal(JSON.parse(getRes.result.content[0].text).proposal.title, 'MCP Draft Proposal');

    // Operator sends first invite in admin
    await srv.ctx.services.inviter.addSignerAndInvite(createdProposal.id, {
      name: 'Ada Example',
      email: 'ada@example.com',
    });

    // Remind confirm WITHOUT prior preview in this session MUST fail
    const unpreviewedConfirm = await writeMcp.request('tools/call', {
      name: 'prosign_remind_confirm',
      arguments: { proposal_id: createdProposal.id, confirm_token: 'fake-token-not-previewed' },
    });
    assert.equal(unpreviewedConfirm.result.isError, true);
    assert.ok(unpreviewedConfirm.result.content[0].text.includes('preview_required'));

    // Remind preview -> returns signer info & confirm_token, sends NO mail
    const previewRes = await writeMcp.request('tools/call', {
      name: 'prosign_remind_preview',
      arguments: { proposal_id: createdProposal.id },
    });
    assert.equal(previewRes.result.isError, false);
    const previewData = JSON.parse(previewRes.result.content[0].text);
    assert.equal(previewData.signer_name, 'Ada Example');
    assert.equal(srv.readCapturedMail().length, 1);

    // Remind confirm WITH preview token succeeds & sends reminder
    const confirmRes = await writeMcp.request('tools/call', {
      name: 'prosign_remind_confirm',
      arguments: { proposal_id: createdProposal.id, confirm_token: previewData.confirm_token },
    });
    assert.equal(confirmRes.result.isError, false);
    assert.equal(srv.readCapturedMail().length, 2);

    // Mark lost & reopen via MCP
    const lostRes = await writeMcp.request('tools/call', {
      name: 'prosign_mark_lost',
      arguments: { proposal_id: createdProposal.id, reason: 'declined' },
    });
    assert.equal(lostRes.result.isError, false);
    assert.equal(JSON.parse(lostRes.result.content[0].text).proposal.status, 'lost');

    const reopenRes = await writeMcp.request('tools/call', {
      name: 'prosign_reopen',
      arguments: { proposal_id: createdProposal.id },
    });
    assert.equal(reopenRes.result.isError, false);
    assert.equal(JSON.parse(reopenRes.result.content[0].text).proposal.status, 'sent');

    // Verify neither stdout nor stderr EVER contains the API keys
    assert.equal(readMcp.stdoutAll.includes(TEST_API_READ), false);
    assert.equal(readMcp.stderr.includes(TEST_API_READ), false);
    assert.equal(writeMcp.stdoutAll.includes(TEST_API_WRITE), false);
    assert.equal(writeMcp.stderr.includes(TEST_API_WRITE), false);
  } finally {
    if (readMcp) readMcp.close();
    if (writeMcp) writeMcp.close();
    await srv.close();
  }
});
