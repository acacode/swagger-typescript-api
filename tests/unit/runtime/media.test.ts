import { MIMEType } from "node:util";

import { assert, describe, expect, it } from "vitest";

import {
  headerParameters,
  mediaParameters,
} from "../../../src/runtime/media.ts";

describe("Media parameters", () => {
  it("agrees with the platform when recovering response parameters", () => {
    const fragments = [
      'charset="UTF-8',
      'A="quoted; value"',
      'a="open; charset=late',
      'a="escaped\\"; b=part"',
      'a="backslash\\',
      'a="escaped\\"',
      'a="closed"suffix',
      "a=plain \t",
      "A=ignored",
      'b=""',
      "b=",
      "b= leading",
      "b=\u00A0",
      "b=café",
      "b=空",
      "missing",
      "bad name=x",
      "bad =x",
      "",
    ];

    for (const first of fragments) {
      for (const next of fragments) {
        const header = `text/plain; ${first};\t${next}`;

        // Fetch strips trailing HTTP whitespace before MIME parsing. Node 22
        // otherwise retains it inside an unterminated quoted value.
        const { params } = new MIMEType(
          header.replace(/(?<![ \t])[ \t]+$/u, "")
        );

        const expected = Array.from(params, ([key, value]) => [
          key,
          key === "charset" ? value.toLowerCase() : value,
        ]);

        assert.deepStrictEqual([...mediaParameters(header)], expected, header);
      }
    }
  });

  it.each([
    ['a="open \t', "open"],
    ['a="closed"xcharset=late', "closed"],
    ['a="a\\"; charset=late', 'a"; charset=late'],
    ['a="trailing\\', "trailing\\"],
  ])("follows MIME Sniffing for %s", (input, value) => {
    expect([...mediaParameters(`text/plain; ${input}`)]).toStrictEqual([
      ["a", value],
    ]);
  });

  it("retains strict HTTP request and MIME part handling", () => {
    expect(() =>
      mediaParameters('text/plain; charset="UTF-8', "request")
    ).toThrow("Expected a concrete request content type");
    expect(() => mediaParameters("text/plain; v=a; V=b", "range")).toThrow(
      "Duplicate content type parameter v"
    );
    expect(() =>
      headerParameters('form-data; Name="a"; name=b', "disposition")
    ).toThrow("Duplicate disposition parameter name");

    const part = headerParameters(
      'form-data; name = "名前; x"; filename = "a\\"b"',
      "disposition"
    );

    expect([...part]).toStrictEqual([
      ["name", "名前; x"],
      ["filename", 'a"b'],
    ]);
  });
});
