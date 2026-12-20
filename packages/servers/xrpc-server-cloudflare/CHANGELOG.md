# @atcute/xrpc-server-cloudflare

## 3.1.0

### Minor Changes

- bd79280: support echoing negotiated WebSocket subprotocols and sending text frames for
  `xrpc.v1.json` subscriptions

## 3.0.0

### Major Changes

- d78a6a4: bump `@atcute/xrpc-server` peer dependency to v3

### Patch Changes

- Updated dependencies [d78a6a4]
- Updated dependencies [d6bbe36]
- Updated dependencies [e879160]
- Updated dependencies [39543d0]
- Updated dependencies [17cf064]
- Updated dependencies [230f528]
- Updated dependencies [1c8ace1]
- Updated dependencies [b589af6]
- Updated dependencies [31fe214]
  - @atcute/xrpc-server@3.0.0

## 2.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish

## 2.0.0

### Patch Changes

- Updated dependencies [8003cd0]
- Updated dependencies [72fe096]
  - @atcute/xrpc-server@2.0.0

## 1.0.1

### Patch Changes

- 1e8e283: `createCloudflareWebSocket` now observes synchronous throws and unawaited rejections from
  the subscription handler and closes the socket with code `1011` instead of leaking the error as an
  unhandled rejection.

## 1.0.0

### Major Changes

- d9a05fe: `WebSocketConnection` gains a required `drain(): void | Promise<void>` method. the router
  awaits it after every frame it sends so adapters can gate on the outgoing buffer. all four
  adapters now accept `highWaterMark` / `lowWaterMark` options (default 250 KB / 50 KB) on their
  factory functions and poll `bufferedAmount` to throttle the send loop; the Cloudflare Workers
  adapter no-ops because the runtime does not surface the outgoing buffer.

  without backpressure, a slow client on a high-throughput subscription (e.g. firehose) could
  balloon memory in the adapter's send queue.

### Patch Changes

- Updated dependencies [bd82378]
- Updated dependencies [d174298]
- Updated dependencies [d9a05fe]
- Updated dependencies [fa028bf]
- Updated dependencies [282f14f]
- Updated dependencies [14cacc7]
- Updated dependencies [6b62a41]
- Updated dependencies [bdd2ed1]
- Updated dependencies [94d5ce8]
  - @atcute/xrpc-server@1.0.0
