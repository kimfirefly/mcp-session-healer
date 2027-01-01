// 用真实 http.createServer 冒充上游 MCP，断言**上游收到的请求计数**，
// 而不是只看代理的退出码——退出码对「有没有重试」毫无鉴别力。
//
// 覆盖四个能力：
//   ① 会话失效（Session not found）→ 代理应重建会话并重试成功
//   ② 上游超时（Request timed out）→ 代理**不应**重建会话（这是关键鉴别点）
//   ③ 上游不可用 → tools/list 回退到本地缓存
//   ④ 缓存来源不匹配 → 丢弃缓存而不是静默返回错位的工具

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, "..", "src", "mcp-session-healer.mjs");

/** 起一个可控的假上游：记录收到的 initialize / tools/list / tools/call 次数 */
async function startUpstream(handler) {
  const counts = { initialize: 0, toolsList: 0, toolsCall: 0, initialized: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {}

    const method = body.method || "";
    if (method === "initialize") counts.initialize++;
    else if (method === "notifications/initialized") counts.initialized++;
    else if (method === "tools/list") counts.toolsList++;
    else if (method === "tools/call") counts.toolsCall++;

    const out = handler ? handler(body, counts, req) : null;
    if (out === null) {
      res.writeHead(404).end();
      return;
    }
    const payload = JSON.stringify(out.body);
    if (out.sessionId) res.setHeader("mcp-session-id", out.sessionId);
    res.writeHead(out.status || 200, { "content-type": "application/json" });
    res.end(payload);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1/mcps/test/mcp`,
    counts,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** 起代理子进程，收集它的 stdout NDJSON */
function startBridge(env) {
  const child = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });
  return { child, lines, get stderr() { return stderr; } };
}

/** 往代理发一条 JSON-RPC，等它的回包 */
function send(bridge, msg) {
  bridge.child.stdin.write(JSON.stringify(msg) + "\n");
  return waitFor(bridge, (m) => m.id === msg.id);
}

function waitFor(bridge, pred, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const hit = bridge.lines.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - started > timeoutMs) {
        return reject(new Error("等待回包超时；已收到：" + JSON.stringify(bridge.lines)));
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function tmpDir() {
  return mkdtempSync(join(tmpdir(), "mcp-healer-test-"));
}

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
};

test("① 会话失效：代理重建会话并重试，客户端拿到真实结果", async (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 上游：第一次 tools/call 返回 Session not found，之后正常
  const up = await startUpstream((body, counts) => {
    if (body.method === "initialize") {
      return { body: { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }, sessionId: "sess-" + counts.initialize };
    }
    if (body.method === "tools/call" && counts.toolsCall === 1) {
      // HTTP 200 + JSON-RPC 错误（这是真实上游的行为，不是 HTTP 错误）
      return { body: { jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "Session not found" } } };
    }
    if (body.method === "tools/call") {
      return { body: { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } } };
    }
    return { body: { jsonrpc: "2.0", id: body.id, result: {} } };
  });
  t.after(() => up.close());

  const bridge = startBridge({
    MCP_UPSTREAM_URL: up.url,
    MCP_TOOLS_CACHE: join(dir, "cache.json"),
    MCP_HEALER_DEBUG: "1",
  });
  t.after(() => bridge.child.kill());

  await send(bridge, INIT);
  // 先建会话
  await send(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const initBefore = up.counts.initialize;

  const res = await send(bridge, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "probe", arguments: {} },
  });

  // 客户端拿到的是重试后的成功结果，而不是 -32001
  assert.equal(res.error, undefined, "不该把会话错误透传给客户端");
  assert.equal(res.result.content[0].text, "ok");

  // 关键断言：上游**确实**被重新 initialize 过，并重发了一次调用
  assert.equal(up.counts.initialize, initBefore + 1, "应当重建会话（initialize 增加一次）");
  assert.equal(up.counts.toolsCall, 2, "应当重试调用（tools/call 两次）");
});

test("② 上游超时：代理**不**重建会话（-32001 双重语义的鉴别点）", async (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const up = await startUpstream((body, counts) => {
    if (body.method === "initialize") {
      return { body: { jsonrpc: "2.0", id: body.id, result: {} }, sessionId: "sess-" + counts.initialize };
    }
    if (body.method === "tools/call") {
      // 同样是 -32001，但消息是超时 → 与会话无关，重开只会白等
      return { body: { jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "Request timed out" } } };
    }
    return { body: { jsonrpc: "2.0", id: body.id, result: {} } };
  });
  t.after(() => up.close());

  const bridge = startBridge({
    MCP_UPSTREAM_URL: up.url,
    MCP_TOOLS_CACHE: join(dir, "cache.json"),
    MCP_HEALER_DEBUG: "1",
  });
  t.after(() => bridge.child.kill());

  await send(bridge, INIT);
  // 先建会话：代理在发普通请求前需要 mcp-session-id
  await send(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const initAfterList = up.counts.initialize;
  assert.equal(initAfterList, 1, "tools/list 前应建立一次会话");
  await send(bridge, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "probe" } });

  // 关键断言：
  //   initialize 是**本地应答**（代理不触上游），所以只有「重建会话」才会向上游发 initialize。
  //   因此超时场景下上游收到的 initialize 次数必须是 **0**，tools/call 必须是 **1**。
  //   如果 isSessionGone 退化成「只看错误码」，这里会变成 initialize=1 / tools/call=2 而失败。
  assert.equal(up.counts.initialize, initAfterList, "超时不重建会话（initialize 次数不应增加）");
  assert.equal(up.counts.toolsCall, 1, "超时不重试（tools/call 应为 1 次）");
});

test("③ 上游不可用：tools/list 回退到本地缓存", async (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 先用真上游拿一份缓存
  const up = await startUpstream((body) => {
    if (body.method === "initialize") {
      return { body: { jsonrpc: "2.0", id: body.id, result: {} }, sessionId: "s1" };
    }
    if (body.method === "tools/list") {
      return {
        body: {
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "cached_tool", description: "from cache" }] },
        },
      };
    }
    return { body: { jsonrpc: "2.0", id: body.id, result: {} } };
  });
  t.after(() => up.close());

  const cache = join(dir, "cache.json");
  const b1 = startBridge({ MCP_UPSTREAM_URL: up.url, MCP_TOOLS_CACHE: cache });
  t.after(() => b1.child.kill());
  await send(b1, INIT);
  const listRes = await send(b1, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(listRes.result.tools.length, 1, "上游在线时应拿到 1 个工具");
  b1.child.kill();
  await once(b1.child, "exit");

  const cached = JSON.parse(readFileSync(cache, "utf8"));
  assert.equal(cached.tools.length, 1);
  assert.ok(cached.upstream, "缓存里应记下它来自哪个上游");

  // 关掉上游，再起一个代理连同一个（已死的）地址
  await up.close();
  const b2 = startBridge({
    MCP_UPSTREAM_URL: up.url,
    MCP_TOOLS_CACHE: cache,
    MCP_HEALER_DEBUG: "1",
  });
  t.after(() => b2.child.kill());
  await send(b2, INIT);
  const res = await send(b2, { jsonrpc: "2.0", id: 3, method: "tools/list" });

  assert.equal(res.result.tools.length, 1, "应回退到缓存的 1 个工具");
  assert.equal(res.result.tools[0].name, "cached_tool");
});

test("④ 缓存来自另一个上游：丢弃而不是静默返回错位的工具", async (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 手写一份「来自别的上游」的缓存
  const cache = join(dir, "cache.json");
  writeFileSync(
    cache,
    JSON.stringify(
      {
        savedAt: new Date().toISOString(),
        upstream: "http://127.0.0.1:9999/v1/mcps/other/mcp",
        tools: [{ name: "wrong_tool" }],
      },
      null,
      1,
    ),
    "utf8",
  );

  // 指向一个不存在的上游 → 走回退路径
  const bridge = startBridge({
    MCP_UPSTREAM_URL: "http://127.0.0.1:9/v1/mcps/none/mcp",
    MCP_TOOLS_CACHE: cache,
    MCP_HEALER_DEBUG: "1",
  });
  t.after(() => bridge.child.kill());

  await send(bridge, INIT);
  const res = await send(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list" });

  assert.equal(res.result.tools.length, 0, "上游不匹配的缓存应被丢弃，返回空表");
});

test("⑤ initialize 本地应答：不触上游", async (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const up = await startUpstream(() => null);
  t.after(() => up.close());

  const bridge = startBridge({
    MCP_UPSTREAM_URL: up.url,
    MCP_TOOLS_CACHE: join(dir, "cache.json"),
    MCP_HEALER_DEBUG: "1",
  });
  t.after(() => bridge.child.kill());

  const res = await send(bridge, INIT);
  assert.equal(res.result.serverInfo.name, "mcp-session-healer");
  assert.equal(up.counts.initialize, 0, "initialize 不该触上游");
});
