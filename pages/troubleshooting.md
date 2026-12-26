# Troubleshooting

## The generator cannot read my API

Open the URL passed to `-p`. If you see a sign-in page or Swagger UI, download the raw JSON or YAML and [generate from the local file](./connect.md). For `REF_NOT_FOUND`, check the spelling and case of the referenced schema. Keep any referenced files in the same relative locations.

## The deployed app cannot find Zod

If the error mentions `zod/mini`, check `npm ls zod` in the app that imports the generated client. Install `npm install zod@^4.6.7` there. A production install can omit development dependencies. If you only need interfaces, [generate standalone types](./types.md).

## My method is missing

Check the operation's first tag and `operationId`. Search the generated files for the route, such as `GET:/pets/{id}`. If you only see a standalone `index.ts`, remove `--no-client` or `client: false` and regenerate.

## Every request returns the same pet

Remove the custom `fetch` from the Quickstart. It answers every request locally. Set `baseUrl` to your API server and check the outgoing URL in the browser's Network tab.

## A protected request fails

If no request leaves the app, compare the keys returned by [authorize](./requests.md) with the operation's security requirements. If you receive HTTP 401, check that the token is current and the header uses the expected scheme. For 403, check the account's permissions.

## Regeneration reports a file conflict

Save your edits outside the generated folder. Generate into a new directory and compare the results before replacing any files. Keep the [manifest and generated files](./config.md) together so future runs can identify obsolete output.

Still stuck? [Ask a question](https://github.com/acacode/swagger-typescript-api/discussions) with the command, error message and a small specification that reproduces it. Remove credentials and private data first.
