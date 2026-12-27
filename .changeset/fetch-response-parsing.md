---
"swagger-typescript-api": major
---

Check `reply.body.kind` even when `reply.ok` is true. If the status and media type match a declared complete JSON response, malformed JSON gives you `reply.body.kind === "invalid"` in both Fetch modes. By default, the client decodes valid JSON without checking the schema. Enable `--validation zod` to receive `"invalid"` for schema mismatches too. Inspect `reply.body.cause` for the error. The result retains the HTTP status and headers.

The Fetch client returns `"untyped"` for a body with an unmatched status or a media type that matches none of the declared content types. If the matching response declares no content, the client discards the payload and returns `"empty"`.

A failure to read a complete response can still reject the call. For streamed sequences with `itemSchema` alone, catch read, parse and validation errors around the `for await` loop.

The client skips parsing for HEAD requests and HTTP 204, 205 and 304 responses. When the response matches a declared JSON media type, an empty or whitespace-only payload is invalid. JSON `null` parses successfully. With Zod enabled, the schema must also allow it.
