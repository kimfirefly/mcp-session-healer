# mcp-session-healer

> A stdio-to-streamable-HTTP MCP proxy that **heals expired sessions**: when the upstream
> restarts and the session id goes stale, it rebuilds the session and retries automatically.
> When the upstream is down, it falls back to a cached tool list so the client can still
> register the server.

Zero third-party dependencies. Requires Node >= 18.17.

## Why

In the MCP streamable-HTTP transport, `mcp-session-id` is issued by the server during
`initialize` and **is bound to that moment**. When the upstream restarts, the id the client
holds goes stale: the server answers `-32001 Session not found`, and **the client does not
heal it**. The symptom is "all the tools disappeared / every call fails", and the usual fix is
to restart the whole host process.

This proxy takes over session management:

- **The client sees a single stdio connection** (reconnection is the client's supervisor's job)
- **The proxy maintains `mcp-session-id` itself** and re-runs `initialize` + retry when the
  session is gone
- **When the upstream is unavailable, it falls back to a local `tools/list` cache**, so the
  client still registers the server instead of silently losing it

## Two traps this proxy handles

### 1. `-32001` carries two different meanings

Upstreams commonly reuse `-32001` for two **completely different** situations:

| Error message | Meaning | Correct response |
|---|---|---|
| `Session not found` | The session really is gone | Rebuild the session and retry |
| `Request timed out` | The upstream call timed out; unrelated to the session | **Do not** reopen — reopening only wastes another round |

Retrying on the error code alone turns a 60-second timeout into 120 seconds.
So this proxy decides whether the session is gone by inspecting the **error message text**,
not just the `code`.

### 2. Tools vanish silently when the upstream is down

If the upstream is not running and there is no `tools/list` cache, the client registers
**zero** tools — "nothing happened" rather than a clear error. This proxy caches the last
successful `tools/list` locally and falls back to it.

The cache records **which upstream it came from**; a cache from a different upstream is
discarded rather than silently reused (which would quietly give you the wrong tool list).

## How this differs from existing proxies

Several stdio-to-streamable-HTTP proxies already exist (e.g. `mcp-remote`). They solve the
protocol translation itself. What this project **adds** is the two capabilities above:

1. Automatic session rebuild and retry when the session expires
2. Fallback to the cached tool list when the upstream is unavailable

If you only need protocol translation and not session healing, an existing proxy is enough.

## Usage

Add a stdio server to your MCP client configuration:

```json
{
  "mcpServers": {
    "my-upstream": {
      "command": "node",
      "args": ["/path/to/mcp-session-healer/src/mcp-session-healer.mjs"],
      "env": {
        "MCP_UPSTREAM_URL": "http://127.0.0.1:8080/mcp",
        "MCP_API_KEY": "<optional; only if the upstream requires auth>"
      }
    }
  }
}
```

### Environment variables

| Variable | Meaning | Default |
|---|---|---|
| `MCP_UPSTREAM_URL` | Upstream streamable-HTTP MCP endpoint | **required** |
| `MCP_API_KEY` | Upstream auth key | empty (no `Authorization` header sent) |
| `MCP_KEY_FILE` | Path to the key file | `~/.mcp-session-healer/key.local` |
| `MCP_TOOLS_CACHE` | `tools/list` cache path | `~/.mcp-session-healer/tools-<hash>.json` (derived from the upstream URL) |
| `MCP_HEALER_DEBUG` | Set to `1` for diagnostics on stderr | off |

The cache filename is derived from a hash of the upstream URL, so **different upstreams never
share a cache**. The default key and cache locations live under `~/.mcp-session-healer/` and
are therefore **independent of the current working directory** — MCP clients often run with
different cwds, so paths must not be derived from cwd.

**Whether the upstream needs auth is the upstream's decision**: when no key is available the
proxy does not hard-fail, it simply omits the `Authorization` header.

## Tests

```bash
npm test
```

The tests use a real `http.createServer` as a fake upstream and assert **request counts seen
by the upstream**, not the proxy's exit code (an exit code tells you nothing about whether a
retry happened). They cover:

- Session gone -> rebuild the session and retry successfully
- Upstream timeout -> **do not** rebuild the session (the discriminator for the `-32001`
  dual meaning)
- Upstream unreachable -> `tools/list` falls back to the cache
- Cache from another upstream -> discarded instead of silently returning the wrong tools
- `initialize` is answered locally and does not touch the upstream

## Security boundaries

- The proxy holds your upstream key (`MCP_API_KEY` or the key file). **Never commit it.**
- The proxy only forwards the tools the upstream exposes — **whatever capabilities the
  upstream exposes, the client gets**. If the upstream mounts `filesystem` or code-execution
  tools, the client can call them too. Restrict the upstream tool set accordingly.
- The proxy speaks **stdio**, not a network port; the network surface belongs to the upstream.

## Not affiliated with any vendor

This is an independent implementation and is not affiliated with any vendor. The exact
endpoint paths of an upstream are decided by whoever implements it and **may change between
versions**.

## License

MIT — see [LICENSE](LICENSE).
