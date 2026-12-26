import { defineConfig } from "docusite";

import site from "./docs/docs.json" with { type: "json" };

/** Loaded by the Docusite CLI. @public */
export default defineConfig({
  docsDir: "pages",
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
  sidebar: [
    { text: "Quickstart", link: "/" },
    { text: "Generate types only", link: "/types" },
    { text: "Regenerate files", link: "/config" },
  ],
});
