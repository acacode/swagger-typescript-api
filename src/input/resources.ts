import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isScalar, parseDocument, visit, YAMLParseError } from "yaml";
import * as z from "zod";

import type { Source, SourceAccess, SourceLocation } from "../api/contracts.ts";
import { GenerationError } from "../ir.ts";
import type { JsonValue, NodeRef, Options } from "../ir.ts";
import {
  documentAt,
  isNumber,
  jsonDocument,
  reviveInteger,
  sourceInteger,
} from "./values.ts";

const maxResources = 128;
const maxRedirects = 5;
const maxBytes = 32 * 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);

const remote = (url: URL) =>
  url.protocol === "http:" || url.protocol === "https:";

const locationOf = (url: URL): SourceLocation => {
  const safe = new URL(url);
  safe.search = "";
  safe.hash = "";
  safe.username = "";
  safe.password = "";

  return { uri: safe.href, pointer: "" };
};

const addressOf = (input: string, base?: URL): URL => {
  const url = URL.parse(input, base);

  const permitted = url !== null && (remote(url) || url.protocol === "file:");

  if (!permitted || url.username || url.password) {
    throw new GenerationError(
      "INPUT_URI",
      "Expected a file or HTTP(S) URI without credentials."
    );
  }

  url.hash = "";

  return url;
};

async function entryResource(source: Source) {
  if (source.kind === "document") {
    const url =
      source.baseUri === undefined
        ? new URL("memory:/openapi")
        : addressOf(source.baseUri);

    const location = locationOf(url);

    const schema =
      source.baseUri === undefined
        ? jsonDocument
        : documentAt(location, "snapshot");

    const parsed = schema.safeParse(source.value);

    if (!parsed.success) {
      throw new GenerationError(
        "INPUT_SHAPE",
        "Expected a JSON-compatible document.",
        location
      );
    }

    return { url, value: parsed.data };
  }

  if (source.kind === "url") {
    const url = addressOf(source.url);

    if (!remote(url)) {
      throw new GenerationError(
        "INPUT_URI",
        "A URL source must use HTTP or HTTPS."
      );
    }

    return { url };
  }

  try {
    return { url: pathToFileURL(await realpath(source.path)) };
  } catch {
    throw new GenerationError(
      "INPUT_READ",
      "Cannot resolve the input file.",
      locationOf(pathToFileURL(source.path))
    );
  }
}

function yamlValue(
  text: string,
  location: SourceLocation,
  exact: boolean
): JsonValue {
  const document = parseDocument(text, {
    logLevel: "error",
    intAsBigInt: exact,
  });

  if (document.errors[0]) {
    throw document.errors[0];
  }

  if (exact) {
    // intAsBigInt handles plain integers. Float scalars still carry their source here.
    visit(document, (_, node) => {
      if (isScalar(node) && isNumber(node.value)) {
        node.value = sourceInteger(node.value, node.source) ?? node.value;
      }
    });
  }

  return documentAt(location).parse(
    document.toJS({
      maxAliasCount: 100,
      ...(exact && { reviver: reviveInteger }),
    })
  );
}

const parseYaml = (
  text: string,
  location: SourceLocation,
  exact: boolean
): JsonValue => {
  try {
    return yamlValue(text, location, exact);
  } catch (error) {
    if (error instanceof YAMLParseError && error.code === "MISSING_CHAR") {
      const [offset] = error.pos;

      // Some producers align a quoted continuation with its key. Only join an
      // explicitly escaped newline at the parser's reported offset.
      if (text[offset - 1] === "\\" && text[offset] === "\n") {
        const joined =
          text.slice(0, offset - 1) + text.slice(offset + 1).trimStart();

        return yamlValue(joined, location, exact);
      }
    }

    throw error;
  }
};

function parseResource(text: string, location: SourceLocation): JsonValue {
  const exact = /\d{16}|\d\.?[Ee]\+?\d/u.test(text);

  try {
    try {
      return documentAt(location).parse(
        JSON.parse(text, exact ? reviveInteger : undefined)
      );
    } catch (error) {
      if (error instanceof SyntaxError) {
        return parseYaml(text, location, exact);
      }

      throw error;
    }
  } catch (error) {
    if (error instanceof GenerationError) {
      throw error;
    }

    throw new GenerationError(
      "INPUT_PARSE",
      "Expected a JSON or YAML document.",
      location
    );
  }
}

const isInside = (directory: string, file: string) => {
  const local = path.relative(directory, file);

  return !(
    path.isAbsolute(local) ||
    local === ".." ||
    local.startsWith(`..${path.sep}`)
  );
};

const missing = z.object({ code: z.enum(["ENOENT", "ENOTDIR"]) });

async function existingParent(file: string) {
  let current = path.resolve(file);

  for (;;) {
    try {
      await lstat(current);
      break;
    } catch (error) {
      const parent = path.dirname(current);

      if (parent === current || !missing.safeParse(error).success) {
        return null;
      }

      current = parent;
    }
  }

  return await realpath(current).catch(() => null);
}

const checkSignal = (signal?: AbortSignal) => {
  if (signal?.aborted === true) {
    throw new DOMException("Source loading was cancelled.", "AbortError");
  }
};

export const resourceUri = (node: NodeRef) =>
  node.id.slice(0, node.id.indexOf("#"));

export const openResources = async (
  source: Source,
  access: SourceAccess,
  policy: Options["references"]
) => {
  const { signal } = access;
  checkSignal(signal);

  const { url: entry, value: input } = await entryResource(source);

  const documents = new Map<string, NodeRef>();
  const origins = new Set<string>([entry.origin]);
  const directories: string[] = [];

  if (policy === "allow-list") {
    for (const origin of access.origins ?? []) {
      const url = addressOf(origin);

      if (!remote(url) || url.pathname !== "/" || url.search) {
        throw new GenerationError(
          "INPUT_ORIGIN",
          "Expected an HTTP(S) origin without a path or query."
        );
      }

      origins.add(url.origin);
    }

    directories.push(...(access.roots ?? []));
  }

  if (entry.protocol === "file:") {
    directories.push(fileURLToPath(new URL(".", entry)));
  }

  const roots = await Promise.allSettled(
    directories.map(async (directory) => await realpath(directory))
  );

  const remember = (url: URL, value: JsonValue) => {
    const location = locationOf(url);
    const node = { id: `${url.href}#`, location, value };
    documents.set(url.href, node);

    return node;
  };

  let remaining = maxBytes;

  const checkSize = (bytes: number, url: URL) => {
    if (bytes > remaining) {
      throw new GenerationError(
        "INPUT_SIZE",
        "Source documents exceed the combined 32 MiB limit.",
        locationOf(url)
      );
    }
  };

  const readBody = async (stream: AsyncIterable<Uint8Array>, url: URL) => {
    const chunks: Uint8Array[] = [];

    for await (const chunk of stream) {
      checkSignal(signal);
      checkSize(chunk.byteLength, url);
      remaining -= chunk.byteLength;
      chunks.push(chunk);
    }

    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks)
    );

    return remember(url, parseResource(text, locationOf(url)));
  };

  const checkFile = (file: string | null, from: SourceLocation) => {
    if (
      file === null ||
      !roots.some(
        (root) => root.status === "fulfilled" && isInside(root.value, file)
      )
    ) {
      throw new GenerationError(
        "REF_DENIED",
        "Referenced file is outside the permitted directories.",
        from
      );
    }
  };

  const readFile = async (url: URL, from: SourceLocation) => {
    // Linux realpath treats a trailing slash in file.yaml/#/... as a directory.
    const requested = path.resolve(fileURLToPath(url));
    let file;

    try {
      file = await realpath(requested);
    } catch (error) {
      checkFile(await existingParent(requested), from);
      throw error;
    }

    checkFile(file, from);
    const canonical = pathToFileURL(file);
    const cached = documents.get(canonical.href);

    if (cached) {
      return cached;
    }

    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );

    try {
      const stat = await handle.stat();

      if (!stat.isFile()) {
        throw new GenerationError(
          "INPUT_READ",
          "Expected a regular file.",
          from
        );
      }

      checkSize(stat.size, canonical);

      return await readBody(
        handle.createReadStream({ autoClose: false }),
        canonical
      );
    } finally {
      await handle.close();
    }
  };

  const readUrl = async (initial: URL, from: SourceLocation) => {
    let url = initial;
    const visited = new Set<string>();

    function rememberRedirects(document: NodeRef) {
      for (const alias of visited) {
        documents.set(alias, document);
      }

      return document;
    }

    for (;;) {
      if (
        !remote(url) ||
        !origins.has(url.origin) ||
        (policy === "document" && url.origin !== entry.origin)
      ) {
        throw new GenerationError(
          "REF_DENIED",
          "HTTP origin is outside the source policy.",
          from
        );
      }

      if (visited.has(url.href) || visited.size > maxRedirects) {
        throw new GenerationError(
          "INPUT_REDIRECT",
          "Redirect loop or too many redirects.",
          from
        );
      }

      const cached = documents.get(url.href);

      if (cached) {
        return rememberRedirects(cached);
      }

      visited.add(url.href);

      const response = await fetch(url, {
        redirect: "manual",
        ...(signal && { signal }),
        ...(url.origin === entry.origin &&
          access.headers && { headers: access.headers }),
      });

      if (response.ok && response.body) {
        return rememberRedirects(await readBody(response.body, url));
      }

      await response.body?.cancel();
      const location = response.headers.get("location");

      if (!redirects.has(response.status) || location === null || !location) {
        throw new GenerationError(
          "INPUT_HTTP",
          `Source request failed with status ${response.status}.`,
          locationOf(url)
        );
      }

      url = addressOf(location, url);
    }
  };

  let count = 0;

  const read = async (url: URL, from: SourceLocation) => {
    checkSignal(signal);
    const cached = documents.get(url.href);

    if (cached) {
      return cached;
    }

    count += 1;

    if (count > maxResources) {
      throw new GenerationError(
        "INPUT_LIMIT",
        "Source graph exceeds 128 resources.",
        from
      );
    }

    try {
      const document = await (remote(url)
        ? readUrl(url, from)
        : readFile(url, from));

      checkSignal(signal);
      documents.set(url.href, document);

      return document;
    } catch (error) {
      checkSignal(signal);

      if (error instanceof GenerationError) {
        throw error;
      }

      throw new GenerationError(
        "INPUT_READ",
        "Cannot read the source document.",
        from
      );
    }
  };

  const root =
    input === undefined
      ? await read(entry, locationOf(entry))
      : remember(entry, input);

  const lookup = async (node: NodeRef, address: string) => {
    checkSignal(signal);
    const parent = new URL(resourceUri(node));

    if (!address) {
      return await read(parent, node.location);
    }

    if (parent.protocol === "memory:") {
      throw new GenerationError(
        "REF_BASE",
        "An in-memory document needs a baseUri to access external resources.",
        node.location
      );
    }

    const target = addressOf(address, parent);

    if (remote(parent) && !remote(target)) {
      throw new GenerationError(
        "REF_DENIED",
        "A remote resource cannot read local files.",
        node.location
      );
    }

    if (policy === "document" && documents.get(target.href) !== root) {
      throw new GenerationError(
        "REF_DENIED",
        "External references are disabled.",
        node.location
      );
    }

    return await read(target, node.location);
  };

  return { root, lookup, retrieved: (uri: string) => documents.get(uri) };
};
