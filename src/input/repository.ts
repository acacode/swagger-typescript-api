import { posix } from "node:path";

const rawOrigin = "https://raw.githubusercontent.com";
const github = /^\/(?<repo>[^/]+\/[^/]+)\/(?:blob|raw)\/(?<file>[^/]+\/.+)$/u;
const rawRepository = /^\/[^/]+\/[^/]+\/(?:refs\/(?:heads|tags)\/)?[^/]+\//u;

const gitlab =
  /^(?<prefix>.*\/api\/v\d+\/projects\/[^/]+\/repository\/files\/)(?<path>[^/]+)\/raw$/u;

// Only an explicit entry URL selects the raw host. Never extend the set of
// allowed origins on behalf of a reference or an HTTP redirect.
export function repositoryEntry(url: URL) {
  if (
    url.origin === "https://github.com" ||
    url.origin === "https://www.github.com"
  ) {
    const match = github.exec(url.pathname)?.groups;

    if (match) {
      return new URL(`/${match["repo"]}/${match["file"]}`, rawOrigin);
    }
  }

  return url;
}

function gitlabPath(current: string, relative: string) {
  try {
    const directory = posix.dirname(decodeURIComponent(current));
    const path = posix.join(directory, decodeURIComponent(relative));

    return encodeURIComponent(path);
  } catch {
    return null;
  }
}

export function repositoryReference(address: string, base: string) {
  if (
    !/^https?:/u.test(base) ||
    !address ||
    /^[/?\\]/u.test(address) ||
    URL.canParse(address)
  ) {
    return address;
  }

  const parent = new URL(base);
  const target = URL.parse(address, parent);

  if (!target || target.origin !== parent.origin) {
    return address;
  }

  const match = gitlab.exec(parent.pathname)?.groups;

  if (match?.["path"] === undefined) {
    const prefix = rawRepository.exec(parent.pathname)?.[0];

    if (
      parent.origin !== rawOrigin ||
      prefix === undefined ||
      !target.pathname.startsWith(prefix)
    ) {
      return address;
    }
  } else {
    // In the GitLab files API the entire path is a single escaped segment.
    const [path] = address.split("?", 1);
    const file = gitlabPath(match["path"], path ?? "");

    if (file === null || !file) {
      return address;
    }

    target.pathname = `${match["prefix"]}${file}/raw`;
  }

  if (!address.includes("?")) {
    target.search = parent.search;
  }

  return target.href;
}
