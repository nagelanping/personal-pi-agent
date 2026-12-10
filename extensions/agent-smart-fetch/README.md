# agent-smart-fetch (Local Pi Extension)

Local Pi extension extracted from `nagelanping/agent-smart-fetch` for browser-grade TLS/HTTP fingerprinting (`wreq-js`) and readable content extraction (`defuddle` + `linkedom`).

## Entry & Layout

- `package.json`: Declares `pi.extensions: ["./src/index.ts"]` and runtime dependencies.
- `src/index.ts`: Pi extension entry registering tools and TUI renderers.
- `src/settings.ts`: Global (`~/.pi/agent/settings.json`) and project (`.pi/settings.json`) settings loader.
- `src/core/`: Fetch, extraction, formatting, DOM helper, and tool execution modules.
- `node_modules/`: Bundled runtime dependencies only (host packages such as `@earendil-works/*` and `@sinclair/typebox` remain peer dependencies).

## Registered Tools

- `smart_fetch(url, browser?, os?, headers?, maxChars?, timeoutMs?, format?, removeImages?, includeReplies?, proxy?, verbose?)`
- `smart_batch_fetch(requests, verbose?)`

Supported output formats: `markdown` (default), `html`, `text`, `json`, `raw`. In `raw` mode the tool skips extraction, but the response body is still subject to `maxChars`.

Pi cancellation stops active requests and response streams and removes incomplete attachments. A cancelled batch keeps finished results and reports queued requests as cancelled without starting them. Defuddle's extractor requests inherit the signal, but synchronous parsing cannot be interrupted. If a response implementation exposes only a buffered body method, the tool stops waiting for it; the method itself may continue.

## Settings (`~/.pi/agent/settings.json` or `.pi/settings.json`)

Project settings override global settings. Legacy `webFetch*` aliases remain supported.

| Setting | Default | Description |
|---|---:|---|
| `smartFetchVerboseByDefault` | `false` | Compatibility `verbose` flag default |
| `smartFetchDefaultMaxChars` | `50000` | Default `maxChars` limit |
| `smartFetchDefaultTimeoutMs` | `15000` | Default request timeout in milliseconds |
| `smartFetchDefaultBrowser` | `chrome_145` | Default browser fingerprint profile |
| `smartFetchDefaultOs` | `windows` | Default OS fingerprint profile |
| `smartFetchDefaultRemoveImages` | `false` | Strip image references by default |
| `smartFetchDefaultIncludeReplies` | `extractors` | Include replies/comments (`"extractors"`, `true`, or `false`) |
| `smartFetchDefaultBatchConcurrency` | `8` | Default bounded concurrency for `smart_batch_fetch` |
| `smartFetchTempDir` | `<tmpdir>/smart-fetch-pi` | Base directory for downloaded attachments/binaries |
