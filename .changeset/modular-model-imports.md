---
"swagger-typescript-api": patch
---

Avoid import conflicts when a modular client class shares a name with a data contract or HTTP client import. Use a distinct local class name while preserving the exported class and model names. For affected classes, the runtime `constructor.name` includes one or more `Api` suffixes to avoid the conflicting names.
