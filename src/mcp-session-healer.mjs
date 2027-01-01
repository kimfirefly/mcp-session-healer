#!/usr/bin/env node
// mcp-session-healer.mjs —— stdio ↔ streamable-HTTP MCP 代理，带「会话自愈」
//
// 为什么需要它：
//   MCP 的 streamable-HTTP 传输里，mcp-session-id 由服务端在 initialize 时签发，
//   并**绑定在那一刻**。上游一重启，客户端手里那个 id 就会失效——
//   服务端返回 -32001 "Session not found"，而客户端不会自愈：
//   表现为「工具突然全没了 / 调用全部报错」，通常只能重启整个宿主进程。
//
//   这个代理把会话管理接过来：
//     · 客户端侧只看到一条 stdio 连接（连接断了由客户端自己的 supervisor 重连）；
//     · 代理自己维护 mcp-session-id，遇到会话失效就**自动重新 initialize 再重试**；
//     · 上游不可用时，用 tools/list 的本地缓存兜底，让客户端仍能注册出工具。
//
//   两个容易踩的坑（本代理专门处理）：
//     ① 上游常用 -32001 同时表示两种完全不同的情况：
//        「Session not found」（会话没了，该重开）和
//        「Request timed out」（上游调用超时，与会话无关，重开只会白等一轮）。
//        只看错误码就重试，会把一次 60s 超时变成 120s。
//     ② 上游没启动时，若没有 tools/list 缓存，客户端会连一个工具都注册不上，
//        表现为「静默消失」而不是明确报错。
//
// 用法（客户端的 stdio MCP 配置）：
//   command: '<node.exe>'
//   args: ['<path-to>/src/mcp-session-healer.mjs']
//   env:
//     MCP_UPSTREAM_URL: 'http://127.0.0.1:8080/mcp'
//     MCP_API_KEY:      '<可选；不设则读 MCP_KEY_FILE 或 ~/.mcp-session-healer/key.local>'
//
// 环境变量：
//   MCP_UPSTREAM_URL   上游 streamable-HTTP MCP 端点（必填）
//   MCP_API_KEY        上游认证 key（优先）
//   MCP_KEY_FILE       key 文件路径（次选）；默认 ~/.mcp-session-healer/key.local
//   MCP_TOOLS_CACHE    tools/list 缓存路径；默认 ~/.mcp-session-healer/tools-<hash>.json
//   MCP_HEALER_DEBUG    =1 时把诊断日志打到 stderr
//
// 手工自测（NDJSON 走 stdin）：
//   echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' \
//     | node src/mcp-session-healer.mjs

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME_DIR = join(homedir(), ".mcp-session-healer");

const UPSTREAM = (process.env.MCP_UPSTREAM_URL || "").trim();
const PROTOCOL = "2024-11-05";
const DEBUG = process.env.MCP_HEALER_DEBUG === "1";

// key：ENV 优先 → 指定文件 → 默认位置（相对脚本解析，不依赖 cwd）
const KEY_FILE = process.env.MCP_KEY_FILE
  ? join(process.env.MCP_KEY_FILE)
  : join(HOME_DIR, "key.local");

// tools/list 缓存：默认按上游 URL 派生文件名，避免「不同上游共用一份缓存」造成静默错位
const CACHE_FILE = process.env.MCP_TOOLS_CACHE
  ? process.env.MCP_TOOLS_CACHE
  : join(
      HOME_DIR,
      "tools-" + createHash("sha256").update(UPSTREAM).digest("hex").slice(0, 8) + ".json",
    );

let KEY_WARNED = false;
let sessionId = null;
let queue = Promise.resolve();

function log(...a) {
  if (DEBUG) process.stderr.write("[mcp-session-healer] " + a.join(" ") + "\n");
}

function ensureDir(p) {
  try {
    const d = dirname(p);
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
  } catch {}
}

/**
 * 上游的认证凭据：**可选**。
 *
 * 有些上游要求 Bearer token，有些完全不要求——由上游决定，代理不该硬性索要。
 * 所以这里拿不到 key 时返回空串（不发 Authorization 头），而不是抛错：
 * 否则「不需要认证的上游」会直接连不上。
 */
function readKey() {
  const fromEnv = (process.env.MCP_API_KEY || "").trim();
  if (fromEnv) return fromEnv;
  try {
    const t = readFileSync(KEY_FILE, "utf8").trim();
    if (t) return t;
  } catch {}
  return "";
}

let KEY = null;
function key() {
  if (KEY === null) KEY = readKey();
  return KEY;
}

/** 解析上游响应体：既可能是 SSE（data: 行），也可能是纯 JSON */
function parseBody(text) {
  const sse = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const raw = line.slice(5).trim();
      if (!raw) continue;
      try {
        sse.push(JSON.parse(raw));
      } catch {}
    }
  }
  if (sse.length === 1) return sse[0];
  if (sse.length > 1) return sse;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function post(body, { withSession = true } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const k = key();
  if (k) headers.authorization = "Bearer " + k;
  else if (!KEY_WARNED) {
    KEY_WARNED = true;
    log("未找到上游 key，将不发送 Authorization 头（若上游要求认证，需设置 MCP_API_KEY）");
  }
  if (withSession && sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(UPSTREAM, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
  const text = await res.text();
  return { status: res.status, json: parseBody(text), text };
}

/**
 * 发出一个普通请求；**若还没有会话，先 initialize 建立一个**。
 *
 * 这不是可选优化：streamable-HTTP 的 mcp-session-id 由服务端在 initialize 时签发。
 * 没有它就发 tools/list / tools/call，有些上游会返回 200 但忽略请求，
 * 表现为「工具列出来是空的 / 调用静默无响应」——比直接报错更难查。
 */
async function postEnsuringSession(body) {
  if (!sessionId) {
    log("尚无会话，先 initialize 建立会话");
    try {
      await openSession(2);
    } catch (e) {
      log("建立会话失败，继续裸发请求：" + String(e && e.message));
    }
  }
  return post(body);
}

/** 主动建立会话；带指数退避重试，容忍上游正在启动 */
async function openSession(retries = 4) {
  sessionId = null;
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const r = await post(
        {
          jsonrpc: "2.0",
          id: "healer-init",
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL,
            capabilities: {},
            clientInfo: { name: "mcp-session-healer", version: "1.0" },
          },
        },
        { withSession: false },
      );
      if (r.status === 200 && sessionId) {
        log("openSession → 200 sid=" + sessionId.slice(0, 8) + (i ? "（第 " + (i + 1) + " 次尝试）" : ""));
        await post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});
        return r.json;
      }
      lastErr = new Error("status " + r.status + (sessionId ? "" : " 且没有拿到 session id"));
    } catch (e) {
      lastErr = e;
    }
    const wait = 1000 * Math.pow(2, i);
    log("openSession 失败（" + String(lastErr && lastErr.message) + "），" + wait + "ms 后重试");
    await new Promise((r) => setTimeout(r, wait));
  }
  throw lastErr || new Error("openSession 失败");
}

/**
 * 会话是否真的失效。
 *
 * 关键：上游常用 -32001 同时表示两种完全不同的情况——
 *   ①「Session not found」= 会话真的没了（该重开会话重试）
 *   ②「Request timed out」= 上游调用超时（跟会话无关，重开只会白等一轮）
 * 只看错误码就重试，会把一次 60s 超时变成 120s。
 * 所以这里必须看**错误消息文本**，不能只看 code。
 */
function isSessionGone(j) {
  const msg = JSON.stringify(j || "");
  if (/timed?\s*out/i.test(msg)) return false;
  return msg.includes("Session not found") || msg.includes("-32001");
}

function readToolCache() {
  try {
    const j = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    if (!j || !Array.isArray(j.tools) || !j.tools.length) return null;
    // 缓存里记了它来自哪个上游；换了上游就丢弃，避免静默错位
    const cachedUpstream = j.upstream || "";
    const current = UPSTREAM;
    if (cachedUpstream && current && cachedUpstream !== current) {
      log("tools/list 缓存来自另一个上游（" + cachedUpstream + " ≠ " + current + "），忽略");
      return null;
    }
    return j.tools;
  } catch {
    return null;
  }
}

function writeToolCache(tools) {
  try {
    ensureDir(CACHE_FILE);
    writeFileSync(
      CACHE_FILE,
      JSON.stringify(
        { savedAt: new Date().toISOString(), upstream: UPSTREAM, tools },
        null,
        1,
      ),
      "utf8",
    );
  } catch {}
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handle(msg) {
  const isRequest = Object.prototype.hasOwnProperty.call(msg, "id");
  const method = msg.method || "";

  // 客户端 initialize：**本地应答**（不等上游）。
  //   这样即使上游没开，客户端也能把 server 注册上、把工具列出来；
  //   真正连不上的报错留到 tools/list 或 tools/call 时暴露。
  if (method === "initialize") {
    const pv = (msg.params && msg.params.protocolVersion) || PROTOCOL;
    log("本地应答 initialize（未触上游）");
    if (isRequest) {
      out({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: pv,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "mcp-session-healer", version: "1.0" },
        },
      });
    }
    return;
  }

  // tools/list：优先问上游（成功就写缓存）；会话失效要重建重试；仍不可用回退缓存
  if (method === "tools/list") {
    const fallback = (why) => {
      const cached = readToolCache();
      log("tools/list 回退（" + why + "）→ " + (cached ? "缓存 " + cached.length + " 个" : "无缓存，返回空表"));
      if (isRequest) {
        out(
          cached
            ? { jsonrpc: "2.0", id: msg.id, result: { tools: cached } }
            : { jsonrpc: "2.0", id: msg.id, result: { tools: [] } },
        );
      }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try {
        r = await postEnsuringSession(msg);
      } catch (e) {
        fallback("上游不可达 " + String(e && e.message));
        return;
      }
      const gone = isSessionGone(r.json) || ((r.status === 400 || r.status === 404) && !sessionId);
      if (gone && attempt === 0) {
        log("tools/list 会话失效 → 重开会话重试");
        try {
          // 用较短的退避（最多 2 次 ≈ 3s）：拿不到就交给缓存，别拖住客户端注册
          await openSession(2);
        } catch (e) {
          fallback("重开会话失败 " + String(e && e.message));
          return;
        }
        continue;
      }
      if (gone) {
        fallback("会话仍然失效");
        return;
      }
      const tools = r.json && r.json.result && r.json.result.tools;
      if (Array.isArray(tools) && tools.length) {
        writeToolCache(tools);
        log("tools/list → 上游 " + tools.length + " 个工具（已缓存）");
      }
      if (isRequest) out(r.json ?? { jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
      return;
    }
    return;
  }

  // 其余请求：先发一次；会话没了就重建再重试一次
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      r = await postEnsuringSession(msg);
    } catch (e) {
      if (isRequest) {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "healer: HTTP 失败 " + String(e && e.message) },
        });
      }
      return;
    }
    const gone = isSessionGone(r.json) || ((r.status === 400 || r.status === 404) && !sessionId);
    if (gone && attempt === 0) {
      log("会话失效 → 重开会话重试", method);
      try {
        await openSession();
      } catch (e) {
        if (isRequest) {
          out({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: "healer: 重开会话失败 " + String(e && e.message) },
          });
        }
        return;
      }
      continue;
    }
    if (!isRequest) return; // 通知类不需要回包
    if (r.json == null) {
      if (isRequest) {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "healer: 响应无法解析 status=" + r.status },
        });
      }
      return;
    }
    // 把 id 换回客户端给的（上游可能回自己的 id）
    if (Array.isArray(r.json)) {
      for (const one of r.json) if (one && one.id !== undefined) one.id = msg.id;
      out(r.json);
    } else {
      if (r.json.id !== undefined) r.json.id = msg.id;
      out(r.json);
    }
    return;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    return;
  }
  // 串行处理，避免 session id 竞态
  queue = queue
    .then(() => handle(msg))
    .catch((e) => {
      if (Object.prototype.hasOwnProperty.call(msg, "id")) {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "healer: " + String(e && e.message) },
        });
      }
    });
});
rl.on("close", () => {
  queue.finally(() => process.exit(0));
});

if (!UPSTREAM) {
  process.stderr.write("[mcp-session-healer] 缺少 MCP_UPSTREAM_URL 环境变量\n");
} else {
  log("上游:", UPSTREAM);
  log("key 文件:", KEY_FILE, "（存在：" + (existsSync(KEY_FILE) ? "是" : "否") + "）");
  log("缓存文件:", CACHE_FILE);
}
