---
"swagger-typescript-api": major
---

Reject Fetch requests when a successful HTTP response cannot be decoded or its body stream fails. The rejection preserves the existing `HttpResponse` shape, with the parsing failure in `error`, without consuming the original response body. This also applies when `unwrapResponseData` is enabled. Generate with `disableThrowOnError` to retain the previous behaviour of resolving these responses.

Skip response parsing for HTTP 204, HTTP 205 and HEAD requests. For other responses that declare a JSON body, an empty or whitespace-only body is a decoding failure. A valid JSON `null` still resolves successfully.
