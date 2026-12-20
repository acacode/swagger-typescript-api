---
"swagger-typescript-api": major
---

Check `reply.body.kind` even when `reply.ok` is true. If a declared JSON response contains malformed JSON or fails schema validation, the Fetch client resolves with `reply.body.kind === "invalid"`. Inspect `reply.body.cause` for the error. The result retains the HTTP status and headers. A failure to read the response stream can still reject the call.

The client skips parsing for HEAD requests and HTTP 204, 205 and 304 responses. When the response matches a declared JSON media type, an empty or whitespace-only payload is invalid. JSON `null` is valid if the schema allows it.
