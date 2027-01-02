import { httpToken } from "./media.ts";
import { parameterEncoding, styleEncoding } from "./representations.ts";
import type {
  ClientOptions,
  Credentials,
  OAuthFlow,
  OperationDescriptor,
  ParameterDescriptor,
  ParameterStyle,
  Part,
  RequestInput,
  SecurityContext,
  SecurityScheme,
  WireField,
  RuntimeValidator,
} from "./types.ts";
import {
  isBigInt,
  isContainer,
  isRecord,
  isString,
  isTextScalar,
  jsonErrors,
  ownValue,
  parseRequestJson,
  scalarText,
  stringifyJson,
} from "./validation.ts";

export const encodeValue = (text: string) =>
  encodeURIComponent(text).replaceAll(
    /[!'()*]/gu,
    (char) => `%${char.codePointAt(0)?.toString(16).toUpperCase()}`
  );

// Form decoders treat &, = and + as syntax even with allowReserved.
const encodeParameter = (item: string, allowReserved = false) =>
  allowReserved
    ? item.replaceAll(/[^!$'()*,/:;?@%]+|%(?![\da-f]{2})/giu, encodeValue)
    : encodeValue(item);

const delimiter = (style = "simple", raw = false) => {
  switch (style) {
    case "pipeDelimited": {
      return raw ? "|" : "%7C";
    }

    case "spaceDelimited": {
      return raw ? " " : "%20";
    }

    case "tabDelimited": {
      return raw ? "\t" : "%09";
    }

    default: {
      return ",";
    }
  }
};

export function arrayItem(
  value: readonly unknown[],
  index: number,
  name: string
) {
  const item = ownValue(value, String(index));

  if (item === undefined) {
    throw new TypeError(`Missing array item for ${name}`);
  }

  return item;
}

export const expandField = (field: WireField): WireField[] => {
  const [name, value] = field;

  if (!Array.isArray(value)) {
    return [field];
  }

  // Ignore overridden iterators.
  return Array.from({ length: value.length }, (_, index): WireField => [
    name,
    arrayItem(value, index, name),
  ]);
};

interface CollectionItem {
  text: string;
  value: unknown;
}

// Escape URI leaves before joining them. Keep the same values for form validation.
export function collectionItem(
  [name, value]: WireField,
  styles: readonly string[],
  raw: boolean,
  depth = 0
): CollectionItem {
  const style = styles[depth];

  if (style === undefined) {
    if (!isString(value) && !isTextScalar(value)) {
      throw new TypeError(`Expected a scalar item for ${name}`);
    }

    const text = scalarText(value);

    return { text: raw ? text : encodeValue(text), value };
  }

  if (!Array.isArray(value)) {
    throw new TypeError(`Expected an array item for ${name}`);
  }

  const members = expandField([name, value]).map((entry) =>
    collectionItem(entry, styles, raw, depth + 1)
  );

  return {
    text: members.map((member) => member.text).join(delimiter(style, raw)),
    value: members.map((member) => member.value),
  };
}

function jsonText(value: WireField[1], label: string) {
  const text = stringifyJson(value);

  if (text === undefined) {
    throw new TypeError(`Invalid ${label}`);
  }

  return text;
}

export const requestBodyLabel = "request body";

export function jsonField(value: WireField[1], label = requestBodyLabel) {
  const text = jsonText(value, label);

  return { text, value: parseRequestJson(text) };
}

function textField(
  [name, value]: WireField,
  textOnly: boolean
): CollectionItem {
  if (value === null) {
    throw new TypeError(`Cannot encode null in ${name} without JSON`);
  }

  if (isContainer(value)) {
    if (textOnly) {
      throw new TypeError(`Expected text for form field ${name}`);
    }

    return jsonField(value, `field ${name}`);
  }

  return {
    text:
      isString(value) || isBigInt(value)
        ? String(value)
        : (stringifyJson(value) ?? "undefined"),
    value,
  };
}

function checkStyleValues(
  [name, value]: WireField,
  style: string | undefined,
  entries: WireField[]
) {
  const encoding = styleEncoding(style);

  if (encoding === "style") {
    return;
  }

  if (
    !(isRecord(value) || (encoding !== "deepObject" && Array.isArray(value))) ||
    entries.some(
      ([, item]) => item !== undefined && !isString(item) && !isTextScalar(item)
    )
  ) {
    throw new TypeError(`Expected flat ${style} values for ${name}`);
  }
}

export function parameterFields(
  field: WireField & { members?: WireField[] },
  encoding: ParameterStyle | Part | "text" | undefined,
  location: ParameterDescriptor["in"] | "formData",
  flat = false
) {
  const [name, value] = field;
  const styled = isRecord(encoding);
  const isObject = styled && isRecord(value);

  const entries: WireField[] =
    field.members ?? (isObject ? Object.entries(value) : expandField(field));

  const itemStyles = styled ? encoding.itemStyles : undefined;
  const raw = location !== "query" && location !== "path";
  const omit = isObject || (location !== "path" && location !== "header");

  const textOnly =
    flat || encoding === "text" || (styled && "kind" in encoding);

  if (styled && !itemStyles) {
    checkStyleValues(field, encoding.style, entries);
  }

  // Read each member once for both the wire and the second validation.
  const members = entries.map((entry) => {
    const item =
      itemStyles?.[0] === undefined
        ? textField(entry, textOnly)
        : collectionItem(entry, itemStyles, raw);

    return { key: entry[0], ...item };
  });

  const present = omit
    ? members.filter((item) => item.value !== undefined)
    : members;

  const projected = Array.isArray(value)
    ? members.map((item) => item.value)
    : members[0]?.value;

  return {
    name,
    isObject,
    escaped: !raw && itemStyles?.[0] !== undefined,
    fields: present.map(({ key, text }): [string, string] => [key, text]),
    projected: isObject
      ? Object.fromEntries(present.map((item) => [item.key, item.value]))
      : projected,
  };
}

// RFC 6570 §3.2.1 omits the equals sign for empty pairs outside form expansion.
const nonFormPair = (name: string, text: string) =>
  text === "" ? name : `${name}=${text}`;

const simpleParameter = (
  { in: location, style, explode = false, allowReserved }: ParameterDescriptor,
  { name, isObject, fields, escaped }: ReturnType<typeof parameterFields>
) => {
  const encode = (text: string) => {
    if (location !== "path" || escaped) {
      return text;
    }

    return allowReserved === true
      ? text.replaceAll(/[^!$&'()*+,;=:@%]+|%(?![\da-f]{2})/giu, encodeValue)
      : encodeValue(text);
  };

  const matrix = style === "matrix";
  const label = style === "label";

  if (matrix && explode) {
    return fields
      .map(([key, item]) => `;${nonFormPair(encode(key), encode(item))}`)
      .join("");
  }

  const parts = isObject
    ? fields.flatMap(([key, item]) =>
        explode
          ? [nonFormPair(encode(key), encode(item))]
          : [encode(key), encode(item)]
      )
    : fields.map(([, item]) => encode(item));

  const text = parts.join(
    label && explode ? "." : delimiter(style, location === "header")
  );

  if (matrix) {
    return `;${nonFormPair(encode(name), text)}`;
  }

  return label ? `.${text}` : text;
};

export const namedParameters = (
  {
    in: location,
    style = "form",
    explode = style === "form" || style === "cookie",
    allowReserved = false,
  }: ParameterStyle & {
    in: ParameterDescriptor["in"] | "formData";
  },
  { name, isObject, fields, escaped }: ReturnType<typeof parameterFields>
): [string, string][] => {
  const raw = location === "cookie" || location === "formData";

  const encode = (item: string) =>
    raw || escaped ? item : encodeParameter(item, allowReserved);

  // Reserved expansion applies to object members, never to the declared name.
  if (isObject && explode && style !== "deepObject") {
    return fields.map(([key, item]) => [encode(key), encode(item)]);
  }

  const fieldName = raw ? name : encodeValue(name);

  if (isObject) {
    if (style === "deepObject") {
      return fields.map(([key, item]) => [
        raw ? `${name}[${key}]` : `${fieldName}%5B${encode(key)}%5D`,
        encode(item),
      ]);
    }

    return [
      [
        fieldName,
        fields
          .flatMap(([key, item]) => [encode(key), encode(item)])
          .join(delimiter(style, raw)),
      ],
    ];
  }

  const items = fields.map(([, item]) => encode(item));

  if (explode) {
    return items.map((item) => [fieldName, item]);
  }

  return [[fieldName, items.join(delimiter(style, raw))]];
};

const appendPath = (url: URL, path: string) => {
  const suffix = path.replace(/^\//u, "").replaceAll("\\", "%5C");

  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/iu.test(suffix)) {
    throw new TypeError("A dot segment would change the request path");
  }

  url.pathname = `${url.pathname.replace(/\/$/u, "")}/${suffix}`;
};

const appendQuery = (url: URL, pairs: string[]) => {
  if (pairs.length) {
    url.search += (url.search ? "&" : "?") + pairs.join("&");
  }
};

export const validateInput = (
  result: ReturnType<RuntimeValidator["safeParse"]> | undefined,
  label: string
) => {
  if (result && !result.success) {
    throw new TypeError(`Invalid ${label}`, { cause: result.error });
  }
};

export function requestJson(
  value: RequestInput["body"],
  validator: RuntimeValidator | undefined,
  label: string
) {
  const text = jsonText(value, label);

  // Getters and toJSON can change a value after input validation.
  validateInput(validator?.safeParse(parseRequestJson(text)), label);

  return text;
}

function requestParameter(
  parameter: OperationDescriptor["parameters"][number],
  value: WireField[1]
): ReturnType<typeof parameterFields> | undefined {
  const { name, in: location, required, validator } = parameter;
  const encoding = parameterEncoding(parameter);

  if (value !== undefined) {
    const label = `${location} parameter ${name}`;
    validateInput(validator?.safeParse(value, jsonErrors), label);

    const item =
      encoding === "json" ? requestJson(value, validator, label) : value;

    if (item !== null) {
      if (encoding === "text" && !isString(item) && !isTextScalar(item)) {
        throw new TypeError(`Expected text for ${label}`);
      }

      const expanded = parameterFields([name, item], parameter, location);

      if (isContainer(item)) {
        validateInput(
          validator?.safeParse(expanded.projected, jsonErrors),
          label
        );
      }

      if (expanded.fields.length) {
        return expanded;
      }
    }
  }

  if (required) {
    throw new TypeError(`Missing ${location} parameter ${name}`);
  }

  return undefined;
}

type CookiePair = [string, string];

function cookiePair(key: string, value: string): CookiePair {
  // RFC 6265 §4.1.1 permits one pair of quotes around the same cookie-octets.
  const inner =
    value.length >= 2 && value.startsWith('"') && value.endsWith('"')
      ? value.slice(1, -1)
      : value;

  if (
    !httpToken.test(key) ||
    /[^\u0021\u0023-\u002B\u002D-\u003A\u003C-\u005B\u005D-\u007E]/u.test(inner)
  ) {
    throw new TypeError(`Cannot encode cookie parameter ${key}`);
  }

  return [key, value];
}

function encodeCookie(
  parameter: Extract<ParameterDescriptor, { in: "cookie" }>,
  [key, text]: CookiePair,
  isObject: boolean
): CookiePair {
  if (parameter.cookieStyle === "form") {
    // Expanded cookie names must still be HTTP tokens.
    const name =
      parameter.allowReserved === true && isObject
        ? key.replaceAll(/[^!#$&'*+%]+|%(?![\da-f]{2})/giu, encodeValue)
        : encodeValue(key);

    const value =
      parameter.allowReserved === true
        ? text.replaceAll(
            /[^!#$&'()*+/=?:@[\]%]+|%(?![\da-f]{2})/giu,
            encodeValue
          )
        : encodeValue(text);

    return cookiePair(name, value);
  }

  return parameter.cookieStyle === "cookie"
    ? cookiePair(key, text)
    : [key, text];
}

// RFC 9110 §5.5 permits space and tab only inside an HTTP field value.
const invalidHeaderValue = /^[ \t]|[ \t]$|[^\t\u0020-\u007E\u0080-\u00FF]/u;

function headerParameter(
  parameter: ParameterDescriptor,
  field: ReturnType<typeof parameterFields>
) {
  const text = simpleParameter(parameter, field);

  if (parameter.encoding === "json") {
    // Fetch writes header strings as bytes. Keep JSON in ASCII.
    return text.replaceAll(/[^\u0020-\u007E]+/gu, (characters) =>
      characters
        .split("")
        .map(
          (unit) => `\\u${unit.codePointAt(0)?.toString(16).padStart(4, "0")}`
        )
        .join("")
    );
  }

  if (invalidHeaderValue.test(text)) {
    throw new TypeError(`Cannot encode header parameter ${parameter.name}`);
  }

  return text;
}

// URL.search returns "" for both an omitted query and a trailing question mark.
export const wholeSearch = (url: URL) =>
  url.search || (url.href.split("#", 1)[0]?.endsWith("?") === true ? "?" : "");

function requestUrl(base: string, whole: boolean) {
  if (!/^https?:\/\//iu.test(base)) {
    throw new TypeError(
      "Provide an absolute HTTP(S) baseUrl for this operation"
    );
  }

  const url = new URL(base);

  if (whole && wholeSearch(url)) {
    throw new TypeError(
      "Cannot combine a querystring parameter with a base URL query"
    );
  }

  return url;
}

export const buildRequest = (
  base: string,
  operation: OperationDescriptor,
  input: RequestInput
) => {
  const querystring = operation.parameters.find((p) => p.in === "querystring");
  const url = requestUrl(base, querystring !== undefined);
  const headers = new Headers();
  const cookies: CookiePair[] = [];

  const orderedCookies = operation.parameters.some(
    (p) => p.in === "cookie" && p.cookieStyle !== undefined
  );

  const query: string[] = [];
  const queryValue = querystring ? undefined : input.query;

  const fields = {
    path: input.path,
    header: input.headers,
    query: isContainer(queryValue) ? queryValue : undefined,
    cookie: input.cookies,
  };

  let { path } = operation;

  for (const parameter of operation.parameters.filter(
    (p) => p.in !== "querystring"
  )) {
    const { in: location, name } = parameter;
    const field = requestParameter(parameter, ownValue(fields[location], name));

    if (!field) {
      continue;
    }

    if (location === "path") {
      path = path.replaceAll(`{${name}}`, () =>
        simpleParameter(parameter, field)
      );
    } else if (location === "header") {
      headers.set(name, headerParameter(parameter, field));
    } else if (location === "cookie") {
      for (const pair of namedParameters(parameter, field)) {
        cookies.push(encodeCookie(parameter, pair, field.isObject));
      }
    } else {
      for (const [key, text] of namedParameters(parameter, field)) {
        query.push(`${key}=${text}`);
      }
    }
  }

  appendPath(url, path);
  appendQuery(url, query);

  return { url, cookies, headers, orderedCookies, querystring };
};

export async function awaitHook<T>(
  pending: T | Promise<T>,
  signal?: AbortSignal
) {
  if (!signal) {
    return await pending;
  }

  let abort: (() => void) | undefined;

  try {
    // oxlint-disable-next-line promise/avoid-new -- AbortSignal only exposes cancellation as an event.
    const result = await new Promise<T>((resolve, reject) => {
      abort = () => {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- AbortSignal preserves any caller-supplied reason.
        reject(signal.reason);
      };

      if (signal.aborted) {
        abort();
      } else {
        signal.addEventListener("abort", abort, { once: true });
      }

      Promise.resolve(pending).then(resolve).catch(reject);
    });

    signal.throwIfAborted();

    return result;
  } finally {
    if (abort) {
      signal.removeEventListener("abort", abort);
    }
  }
}

const endpointError =
  "Authentication endpoints require HTTPS without credentials";

function resolvedSchemes(
  base: string,
  schemes: Readonly<Record<string, SecurityScheme>>
) {
  const unavailable = new Set<string>();

  function resolve(schemeName: string, scheme: SecurityScheme): SecurityScheme {
    const endpoint = (value: string) => {
      const url = new URL(value, base);

      if (url.protocol !== "https:" || url.username || url.password) {
        unavailable.add(schemeName);
      }

      return url.href;
    };

    if (scheme.type === "openIdConnect") {
      return { ...scheme, openIdConnectUrl: endpoint(scheme.openIdConnectUrl) };
    }

    if (scheme.type !== "oauth2") {
      return scheme;
    }

    const flows = Object.fromEntries(
      Object.entries<OAuthFlow>(scheme.flows).map(([name, flow]) => {
        const urls: Record<string, string> = {};

        for (const [key, value] of Object.entries(flow)) {
          if (isString(value)) {
            urls[key] = endpoint(value);
          }
        }

        return [name, { ...flow, ...urls }];
      })
    );

    return {
      ...scheme,
      flows,
      ...(scheme.oauth2MetadataUrl !== undefined && {
        oauth2MetadataUrl: endpoint(scheme.oauth2MetadataUrl),
      }),
    };
  }

  const entries = Object.entries(schemes).map(
    ([name, scheme]): [string, SecurityScheme] => [name, resolve(name, scheme)]
  );

  return { entries, unavailable };
}

export function securityContext(
  base: string,
  url: URL,
  { method, operationId, security, securitySchemes }: OperationDescriptor
) {
  const context: SecurityContext = { method, url, operationId, security };

  if (!securitySchemes) {
    return { context, unavailable: [] };
  }

  const { entries, unavailable } = resolvedSchemes(base, securitySchemes);

  if (!unavailable.size) {
    context.securitySchemes = Object.fromEntries(entries);

    return { context, unavailable: [] };
  }

  context.security = security.filter((group) =>
    Object.keys(group).every((name) => !unavailable.has(name))
  );

  if (!context.security.length) {
    throw new TypeError(endpointError);
  }

  const names = new Set(
    context.security.flatMap((group) => Object.keys(group))
  );

  context.securitySchemes = Object.fromEntries(
    entries.filter(([name]) => names.has(name))
  );

  return { context, unavailable: [...unavailable] };
}

function applyCredentials(
  { headers, querystring, url }: ReturnType<typeof buildRequest>,
  schemes: (Credentials[string] | undefined)[]
) {
  const authCookies = new Map<string, string>();
  const queryCredentials: string[] = [];

  for (const scheme of schemes) {
    for (const [name, value] of Object.entries(scheme?.headers ?? {})) {
      headers.set(name, value);
    }

    for (const [name, value] of Object.entries(scheme?.query ?? {})) {
      queryCredentials.push(`${encodeValue(name)}=${encodeValue(value)}`);
    }

    for (const [name, value] of Object.entries(scheme?.cookies ?? {})) {
      authCookies.set(name, value);
    }
  }

  if (querystring && queryCredentials.length) {
    throw new TypeError(
      "Cannot combine a querystring parameter with query credentials"
    );
  }

  appendQuery(url, queryCredentials);

  return authCookies;
}

const hasCredentials = (scheme: Credentials[string] | undefined) =>
  isRecord(scheme) &&
  [scheme.headers, scheme.query, scheme.cookies].some((values) =>
    Object.values(values ?? {}).some(Boolean)
  );

export const authorizeRequest = async (
  config: ClientOptions,
  { context, unavailable }: ReturnType<typeof securityContext>,
  target: ReturnType<typeof buildRequest>,
  signal?: AbortSignal
) => {
  const alternatives = context.security.map((requirement) =>
    Object.keys(requirement).map((name) => ({
      name,
      mutualTLS: ownValue(context.securitySchemes, name)?.type === "mutualTLS",
    }))
  );

  if (!unavailable.length && !alternatives.some((group) => group.length)) {
    return null;
  }

  const credentials =
    (await awaitHook(config.authorize?.(context) ?? {}, signal)) ?? {};

  for (const group of alternatives.filter((entry) => entry.length)) {
    const schemes = group.map(({ name }) => ownValue(credentials, name));

    const complete = group.every(({ mutualTLS }, index) => {
      const scheme = schemes[index];

      // An explicit entry acknowledges the certificate configured on the
      // transport. Mutual TLS itself adds no HTTP fields.
      if (mutualTLS) {
        return isRecord(scheme) && context.url.protocol === "https:";
      }

      return hasCredentials(scheme);
    });

    if (complete) {
      return applyCredentials(target, schemes);
    }
  }

  if (unavailable.some((name) => hasCredentials(ownValue(credentials, name)))) {
    throw new TypeError(endpointError);
  }

  if (alternatives.every((group) => group.length)) {
    throw new TypeError(`Missing credentials for ${context.operationId}`);
  }

  return null;
};

export function applyCookies(
  config: ClientOptions,
  { cookies, orderedCookies, url, headers }: ReturnType<typeof buildRequest>,
  credentials: Map<string, string>
): void | Promise<void> {
  if (!cookies.length && !credentials.size) {
    return undefined;
  }

  if (!config.applyCookies) {
    throw new TypeError("Provide applyCookies to send cookie parameters");
  }

  const values = new Map<string, string | string[]>();
  const pairs: CookiePair[] = [];

  for (const [name, value] of cookies) {
    const previous = values.get(name);

    if (previous === undefined) {
      values.set(name, value);
    } else if (isString(previous)) {
      values.set(name, [previous, value]);
    } else {
      previous.push(value);
    }

    if (orderedCookies && !credentials.has(name)) {
      pairs.push([name, value]);
    }
  }

  for (const [name, value] of credentials) {
    values.set(name, value);

    if (orderedCookies) {
      pairs.push(cookiePair(name, value));
    }
  }

  const grouped = Object.fromEntries(values);

  if (orderedCookies) {
    const header = pairs.map(([key, value]) => `${key}=${value}`).join("; ");

    return config.applyCookies(url, grouped, headers, header);
  }

  return config.applyCookies(url, grouped, headers);
}
