import { defineConfig } from "docusite";

import site from "./docs/docs.json" with { type: "json" };

/** Loaded by the Docusite CLI. @public */
export default defineConfig({
  docsDir: "pages",
  base: "/swagger-typescript-api/",
  title: site.name,
  logos: { main: "/public/logo.png", favicon: "/public/favicon.png" },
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
    { text: "Connect your API", link: "/connect" },
    { text: "Requests and authentication", link: "/requests" },
    { text: "Handle errors", link: "/errors" },
    { text: "Optional validation", link: "/validation" },
    { text: "Generate types only", link: "/types" },
    { text: "Regenerate files", link: "/config" },
    { text: "Troubleshooting", link: "/troubleshooting" },
  ],
});
