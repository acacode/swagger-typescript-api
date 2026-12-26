import {
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { defineConfig } from "docusite";
import { parse } from "yaml";

import site from "./docs/docs.json" with { type: "json" };

// Docusite reads Markdown and expects the page heading in the body.
const docsDir = "dist/pages";

mkdirSync(docsDir, { recursive: true });

// Drop obsolete guides without deleting the built site during preview.
for (const file of readdirSync(docsDir)) {
  if (file.endsWith(".md")) {
    unlinkSync(join(docsDir, file));
  }
}

function preparePage(name) {
  const source = readFileSync(join("docs", `${name}.mdx`), "utf-8");
  const [header, ...body] = source.split(/\r?\n---\r?\n/u);
  const { title, sidebarTitle } = parse(header);
  writeFileSync(
    join(docsDir, `${name}.md`),
    `${header}\n---\n\n# ${title}\n${body.join("\n---\n")}`
  );

  return {
    text: sidebarTitle ?? title,
    link: name === "index" ? "/" : `/${name}`,
  };
}

/** Loaded by the Docusite CLI. @public */
export default defineConfig({
  docsDir,
  base: "/swagger-typescript-api/",
  title: site.name,
  description: site.description,
  search: "local",
  changelog:
    "https://github.com/acacode/swagger-typescript-api/blob/main/CHANGELOG.md",
  llms: false,
  nav: site.navbar.links.map(({ label, href }) => ({
    text: label,
    link: href,
  })),
  sidebar: site.navigation.groups.map(({ group, pages }) => ({
    text: group,
    items: pages.map(preparePage),
  })),
});
