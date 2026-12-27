import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import type { Socket } from 'node:net';

import { ExternalAgentBridge, isAgentTaskPrompt, detectExplicitAgentMention } from '../packages/runtime/src/external-agent/bridge.js';
import { runAcpTurn } from '../packages/runtime/src/external-agent/acp-stdio.js';
import { decidePetChatRoute } from '../packages/runtime/src/pet-agent-router.js';

await import('../apps/shared/markdown.js');
const md = (globalThis as any).PigMarkdown as { render: (s: string) => string };

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('PigMarkdown safe renderer', () => {
  it('renders headings, bold, inline code, lists, code blocks, quotes and tables', () => {
    const html = md.render('# 标题\n\n这是 **重点** 和 `code`。\n\n- 第一项\n- 第二项\n\n```ts\nconst a = 1 < 2;\n```\n\n> 引用文字');
    expect(html).toContain('<h1 class="md-h">标题</h1>');
    expect(html).toContain('<strong>重点</strong>');
    expect(html).toContain('<code class="md-inline-code">code</code>');
    expect(html).toContain('<ul class="md-list"><li>第一项</li><li>第二项</li></ul>');
    expect(html).toContain('const a = 1 &lt; 2;');
    expect(html).toContain('<blockquote class="md-quote">引用文字</blockquote>');
  });

  it('neutralizes script tags, event handlers and javascript:/data: links', () => {
    const html = md.render('<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>\n\n[x](javascript:alert(3)) [y](data:text/html;base64,PHNjcmlwdD5hbGVydCg0KTwvc2NyaXB0Pg==) [ok](https://example.com/a?b=1)');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="data:');
    expect(html).toContain('href="https://example.com/a?b=1"');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('Pet external agent routing decisions', () => {
  it('detects explicit mentions and task intent, keeps chitchat on chat', () => {
    expect(isAgentTaskPrompt('早安，陪我聊两句')).toBe(false);
    expect(isAgentTaskPrompt('帮我写一首诗关于秋天')).toBe(false);
    expect(isAgentTaskPrompt('帮我写一个 Python 脚本统计目录下的代码行数')).toBe(true);
    expect(isAgentTaskPrompt('帮我修一下 packages/runtime 里的类型报错')).toBe(true);
    expect(detectExplicitAgentMention('用 codex 帮我看下这个仓库结构')).toEqual({ agentId: 'codex', cleanedPrompt: '帮我看下这个仓库结构' });
    expect(detectExplicitAgentMention('@kimi 总结一下这段话')).toEqual({ agentId: 'kimi', cleanedPrompt: '总结一下这段话' });

    expect(decidePetChatRoute({}, '今天心情不错，陪我聊聊').route).toBe('chat');
    expect(decidePetChatRoute({}, '帮我写一个计算斐波那契的脚本').route).toBe('external');
    expect(decidePetChatRoute({ mode: 'external_agent', agentId: 'codex' }, '分析这段代码').route).toBe('external');
    expect(decidePetChatRoute({ mode: 'chat' }, '帮我写一个脚本').route).toBe('chat');
  });
});

describe('ACP stdio JSON-RPC client', () => {
  it('performs initialize/session/prompt, collects stream chunks and rejects write permissions by default', async () => {
    const dir = makeTempDir('pig-fake-acp-');
    const script = path.join(dir, 'fake-acp.mjs');
    fs.writeFileSync(script, [
      "let buf='';",
      "process.stdin.on('data', c => { buf += c.toString('utf8'); for(;;){ const i=buf.indexOf('\\n'); if(i<0)break; const line=buf.slice(0,i).trim(); buf=buf.slice(i+1); if(!line)continue; handle(JSON.parse(line)); } });",
      "function send(o){ process.stdout.write(JSON.stringify(o)+'\\n'); }",
      "function handle(m){",
      "  if(m.method==='initialize') send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});",
      "  else if(m.method==='session/new') send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-fake-1'}});",
      "  else if(m.method==='session/prompt'){",
      "    send({jsonrpc:'2.0',method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'你好，'}}}});",
      "    send({jsonrpc:'2.0',id:999,method:'session/request_permission',params:{sessionId:m.params.sessionId,toolCall:{title:'write file'},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}});",
      "    setTimeout(()=>{",
      "      send({jsonrpc:'2.0',method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'已完成只读分析'}}}});",
      "      send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}});",
      "    },80);",
      "  }",
      "  else if(m.id===999 && m.result){ process.stderr.write('PERM:'+JSON.stringify(m.result)+'\\n'); }",
      "}",
    ].join('\n'), 'utf8');

    const r = await runAcpTurn({
      file: process.execPath,
      args: [script],
      cwd: dir,
      prompt: '做个只读测试',
      allowWrite: false,
      timeoutMs: 10_000,
    });
    expect(r.sessionId).toBe('sess-fake-1');
    expect(r.text).toBe('你好，已完成只读分析');
    expect(r.stopReason).toBe('end_turn');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('times out hung ACP child processes cleanly', async () => {
    const dir = makeTempDir('pig-fake-acp-hang-');
    const script = path.join(dir, 'hang.mjs');
    fs.writeFileSync(script, "process.stdin.resume();", 'utf8');
    await expect(runAcpTurn({ file: process.execPath, args: [script], cwd: dir, prompt: 'hang', timeoutMs: 1500 }))
      .rejects.toMatchObject({ code: 'PIG_TIMEOUT' });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

function encodeServerWsFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachServerWsParser(socket: Socket, onText: (s: string) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  socket.on('data', (c: Buffer) => {
    buf = Buffer.concat([buf, c]);
    for (;;) {
      if (buf.length < 2) break;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + 4 + len) break;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i % 4];
      buf = buf.subarray(off + 4 + len);
      if (opcode === 0x1) onText(payload.toString('utf8'));
      if (opcode === 0x8) { socket.end(); return; }
    }
  });
}

describe('DSH Go Host WebSocket bridge protocol', () => {
  it('opens backend session, submits prompt, aggregates agent events and finishes on idle activeTurn', async () => {
    let lastOpenBackend = '';
    const server = http.createServer((req, res) => {
      if (req.url === '/dsh-go/v1/agent-backends' && req.headers.authorization === 'Bearer test-token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ v: 1, backends: [{ id: 'codex', label: 'Codex', kind: 'native', installed: true, status: 'ready' }] }));
        return;
      }
      res.writeHead(401); res.end();
    });
    server.on('upgrade', (req, socket: Socket, head: Buffer) => {
      if (req.headers.authorization !== 'Bearer test-token') { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
      const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.write(encodeServerWsFrame(JSON.stringify({ op: 'ready', v: 1 })));
      attachServerWsParser(socket, text => {
        const m = JSON.parse(text);
        const sendObj = (o: any) => socket.write(encodeServerWsFrame(JSON.stringify(o)));
        if (m.op === 'open') {
          lastOpenBackend = m.backend;
          sendObj({ id: m.id, ok: true, result: { key: 'sess-key-1' } });
        } else if (m.op === 'submit') {
          sendObj({ id: m.id, ok: true, result: { submissionId: 'sub1' } });
          // Real DSH Go Host event shapes: turn.start -> reasoning deltas (must not leak) -> text deltas -> canonical assistant.message -> turn.end
          setTimeout(() => sendObj({ op: 'events', key: 'sess-key-1', activeTurn: { turn: 1, turnToken: 1 }, events: [{ type: 'turn.start', turn: 1 }, { type: 'user.message', text: '不该混入的用户消息' }] }), 20);
          setTimeout(() => sendObj({ op: 'events', key: 'sess-key-1', activeTurn: { turn: 1, turnToken: 1 }, events: [{ type: 'assistant.delta', delta: { kind: 'reasoning', text: '思考过程不该泄露' } }, { type: 'assistant.delta', delta: { kind: 'text', text: '已完成 ' } }] }), 60);
          setTimeout(() => sendObj({ op: 'events', key: 'sess-key-1', activeTurn: { turn: 1, turnToken: 1 }, events: [{ type: 'assistant.delta', delta: { kind: 'text', text: '代码分析' } }] }), 110);
          setTimeout(() => sendObj({ op: 'events', key: 'sess-key-1', activeTurn: null, events: [{ type: 'assistant.message', blocks: [{ type: 'reasoning', text: '推理块' }, { type: 'text', text: '已完成 代码分析' }] }, { type: 'turn.end', reason: { kind: 'completed' } }] }), 160);
        } else if (m.op === 'close') {
          sendObj({ id: m.id, ok: true, result: {} });
        }
      });
      if (head?.length) socket.unshift(head);
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    const dir = makeTempDir('pig-dshgo-host-json-');
    const hostJson = path.join(dir, 'host.json');
    fs.writeFileSync(hostJson, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'test-token' }), 'utf8');

    try {
      const bridge = new ExternalAgentBridge({ workspaceDir: dir, config: { dshGoHostJsonPath: hostJson, preferDshGoHost: true } });
      const list = await bridge.listAgents();
      expect(list.host.available).toBe(true);
      expect(list.agents.some(a => a.id === 'dshgo:codex' && a.status === 'ready')).toBe(true);

      const r = await bridge.invoke({ agentId: 'codex', prompt: '分析一下这个目录', timeoutMs: 20_000 });
      expect(lastOpenBackend).toBe('codex');
      expect(r.channel).toBe('dsh-go-host');
      expect(r.answer).toBe('已完成 代码分析');
      expect(r.answer).not.toContain('不该混入');
      expect(r.answer).not.toContain('思考过程');
      expect(r.answer).not.toContain('推理块');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);
});

describe('CLI direct bridge parsing and sandbox flags', () => {
  it('runs fake codex CLI via node script and parses thread_id + agent_message text', async () => {
    const dir = makeTempDir('pig-fake-codex-');
    const script = path.join(dir, 'fake-codex.mjs');
    const dumpFile = path.join(dir, 'args.json');
    fs.writeFileSync(script, [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.argv.slice(2)));`,
      "let s=''; process.stdin.on('data', c=>s+=c); process.stdin.on('end', ()=>{",
      "  console.log(JSON.stringify({type:'thread.started', thread_id:'th-123'}));",
      "  console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'Codex 回复：' + s.trim()}}));",
      "});",
    ].join('\n'), 'utf8');

    const bridge = new ExternalAgentBridge({ workspaceDir: dir, config: { preferDshGoHost: false } });
    (bridge as any).resolveBinary = () => ({ file: process.execPath, argsPrefix: [script], viaShell: false });
    const r = await bridge.invoke({ agentId: 'cli:codex', prompt: '只读检查', allowWrite: false, timeoutMs: 10_000 });
    expect(r.answer).toBe('Codex 回复：只读检查');
    expect(r.sessionId).toBe('th-123');
    const argv = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));
    expect(argv).toContain('--json');
    expect(argv).toContain('read-only');
    fs.rmSync(dir, { recursive: true, force: true });
  }, 15_000);
});

describe('External agent auto failover and mobile execution honesty', () => {
  it('falls back to next available agent in read-only mode and records attempts', async () => {
    const dir = makeTempDir('pig-auto-fb-');
    const bridge = new ExternalAgentBridge({ workspaceDir: dir, config: { defaultAgents: ['codex', 'dsh'] } });
    (bridge as any).invokeOne = async (input: any) => {
      if (input.agentId === 'codex') throw Object.assign(new Error('quota exceeded'), { code: 'PIG_UPSTREAM_ERROR' });
      return { ok: true, agentId: 'dsh', label: 'DSH', channel: 'acp', answer: 'DSH fallback ok', allowWrite: false, durationMs: 10 };
    };
    const r = await bridge.invoke({ prompt: '写测试脚本', allowWrite: false });
    expect(r.agentId).toBe('dsh');
    expect(r.attempts?.map(a => [a.agent, a.ok])).toEqual([['codex', false], ['dsh', true]]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does NOT fall back across agents after mid-flight write failure (anti-duplicate side effects)', async () => {
    const dir = makeTempDir('pig-write-nofb-');
    const bridge = new ExternalAgentBridge({ workspaceDir: dir, config: { defaultAgents: ['codex', 'dsh'] } });
    let calls = 0;
    (bridge as any).invokeOne = async () => { calls++; throw Object.assign(new Error('agent failed mid-write'), { code: 'PIG_UPSTREAM_ERROR' }); };
    await expect(bridge.invoke({ prompt: '修改文件', allowWrite: true })).rejects.toMatchObject({ message: 'agent failed mid-write' });
    expect(calls).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to run on PC when user asked for phone-local agent and no phone node is online', async () => {
    const { runExternalPetTurn } = await import('../packages/runtime/src/pet-agent-router.js');
    let gatewayCalled = false;
    const fakeRt = {
      nodeId: 'node_pc',
      chat: { createThread: () => 'th-1', appendMessage: () => {} },
      gateway: { invoke: async () => { gatewayCalled = true; return { answer: 'SHOULD NOT RUN' }; } },
    };
    const r = await runExternalPetTurn(fakeRt, { message: '在手机上用 Termux 查一下系统信息' }, { route: 'external', prompt: '查一下系统信息', targetMobile: true }, { type: 'user', id: 'local-user' });
    expect(gatewayCalled).toBe(false);
    expect(r.executed).toBe(false);
    expect(r.status).toBe('mobile_unavailable');
  });
});
