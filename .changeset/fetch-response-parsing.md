---
"swagger-typescript-api": major
---

Check `reply.body.kind` even when `reply.ok` is true. When the Fetch client reads a complete JSON response, malformed JSON or a schema mismatch gives you `reply.body.kind === "invalid"`. Inspect `reply.body.cause` for the error. The result retains the HTTP status and headers.

A failure to read a complete response can still reject the call. For streamed sequences with `itemSchema` alone, catch read, parse and validation errors around the `for await` loop.

The client skips parsing for HEAD requests and HTTP 204, 205 and 304 responses. When the response matches a declared JSON media type, an empty or whitespace-only payload is invalid. JSON `null` is valid if the schema allows it.
