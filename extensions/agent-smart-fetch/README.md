# agent-smart-fetch (Local Pi Extension)

Local Pi extension extracted from `nagelanping/agent-smart-fetch` for browser-grade TLS/HTTP fingerprinting (`wreq-js`) and readable content extraction (`defuddle` + `linkedom`).

## Installation

With Pi already installed, run this command in the extension directory after a fresh checkout:

```sh
npm install --legacy-peer-deps
```

This installs the runtime dependencies without installing a second copy of Pi's host packages. Pi supplies the peer dependencies when it loads the extension.

On Windows, the `wreq-js` 2.3.1 package ships a native binding for x64 only. It does not support native Windows ARM64.

## Entry & Layout

- `package.json`: Declares `pi.extensions: ["./src/index.ts"]` and runtime dependencies.
- `src/index.ts`: Pi extension entry registering tools and TUI renderers.
- `src/settings.ts`: Global (`~/.pi/agent/settings.json`) and project (`.pi/settings.json`) settings loader.
- `src/core/`: Fetch, extraction, formatting, DOM helper, and tool execution modules.
- `node_modules/`: Local runtime dependencies installed by npm.

## Registered Tools

- `smart_fetch(url, browser?, os?, headers?, maxChars?, timeoutMs?, format?, removeImages?, includeReplies?, proxy?, verbose?)`
- `smart_batch_fetch(requests, verbose?)`

Supported output formats: `markdown` (default), `html`, `text`, `json`, `raw`. In `raw` mode the tool skips extraction, but the response body is still subject to `maxChars`.

When you supply custom headers, use the final URL: the tool reports HTTP redirects instead of forwarding those headers, even for same-origin redirects. Page refreshes and alternate links keep custom headers only within the original origin (scheme, host and port). Once a link leaves that origin, later requests use default headers even if they return. Without custom headers, HTTP redirects work normally.

Pi cancellation stops active requests and response streams and removes incomplete attachments. A cancelled batch keeps finished results and reports queued requests as cancelled without starting them. Defuddle's extractor requests inherit the signal, but synchronous parsing cannot be interrupted. If a response implementation exposes only a buffered body method, the tool stops waiting for it; the method itself may continue.

## Settings (`~/.pi/agent/settings.json` or `.pi/settings.json`)

Pi loads project overrides only for trusted projects. Relative download directories resolve from the session working directory. Legacy `webFetch*` aliases remain supported.

| Setting                               |                     Default | Description                                                         |
| ------------------------------------- | --------------------------: | ------------------------------------------------------------------- |
| `smartFetchVerboseByDefault`        |                   `false` | Compatibility `verbose` flag default                              |
| `smartFetchDefaultMaxChars`         |                   `50000` | Default `maxChars` limit                                          |
| `smartFetchDefaultTimeoutMs`        |                   `15000` | Default request timeout in milliseconds                             |
| `smartFetchDefaultBrowser`          |              `chrome_145` | Default browser fingerprint profile                                 |
| `smartFetchDefaultOs`               |                 `windows` | Default OS fingerprint profile                                      |
| `smartFetchDefaultRemoveImages`     |                   `false` | Strip image references by default                                   |
| `smartFetchDefaultIncludeReplies`   |              `extractors` | Include replies/comments (`"extractors"`, `true`, or `false`) |
| `smartFetchDefaultBatchConcurrency` |                       `8` | Default bounded concurrency for `smart_batch_fetch`               |
| `smartFetchTempDir`                 | `<tmpdir>/smart-fetch-pi` | Base directory for downloaded attachments/binaries                  |
