import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { generateApi } from "../../../src/index.js";
import { MonoSchemaParser } from "../../../src/schema-parser/mono-schema-parser.js";
import { typecheckGeneratedOutput } from "../../typecheck-generated-output.js";

const usage = `
const compliance: ComplianceRequest[] = [{}, { reference: "r", kyc: "k" }, { kyb: "b" }];
// @ts-expect-error kyc and kyb are mutually exclusive
const bothCompliance: ComplianceRequest = { kyc: "k", kyb: "b" };
const readKyc = (request: ComplianceRequest): string | undefined => request.kyc;

const requiredCompliance: RequiredComplianceRequest = { kyb: "b" };
// @ts-expect-error a required group needs one of its members
const noCompliance: RequiredComplianceRequest = { reference: "r" };

const screening: ScreeningRequest = { kyc: "k", region: "eu" };
// @ts-expect-error each group is exclusive on its own
const bothRegions: ScreeningRequest = { kyc: "k", region: "eu", global: true };

const contact: ContactRequest = { phone: "p" };
// @ts-expect-error every pair of a group is exclusive
const twoContacts: ContactRequest = { email: "e", post: "p" };

const delivery: DeliveryRequest = { locker: "l" };
// @ts-expect-error large groups are exclusive too
const twoDeliveries: DeliveryRequest = { courier: "c", drone: "d" };
// @ts-expect-error a required large group needs one of its members
const noDelivery: RequiredDeliveryRequest = { note: "n" };

// @ts-expect-error a required group of one is a required property
const noToken: TokenRequest = { reference: "r" };

const overlapping: OverlappingPairs = { a: "a", b: "b", c: "c" };
const omitEmpty: OmitEmptyMember = { a: "a", b: "b" };
const notAllThree: NotAllThree = { a: "a", b: "b", c: "c" };
`;

describe("not-exclusive-properties", async () => {
  let tmpdir = "";

  beforeAll(async () => {
    tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), "swagger-typescript-api"));
  });

  afterAll(async () => {
    await fs.rm(tmpdir, { recursive: true });
  });

  const generate = async (
    exclusivePropertiesFromNot?: boolean,
    schemaParsers?: Parameters<typeof generateApi>[0]["schemaParsers"],
  ) => {
    await generateApi({
      fileName: "schema",
      input: path.resolve(import.meta.dirname, "schema.json"),
      output: tmpdir,
      silent: true,
      generateClient: false,
      exclusivePropertiesFromNot,
      ...(schemaParsers && { schemaParsers }),
    });

    return fs.readFile(path.join(tmpdir, "schema.ts"), { encoding: "utf8" });
  };

  test("generates a union when exclusivePropertiesFromNot is on", async () => {
    const content = await generate(true);

    expect(content).toMatchSnapshot();
    await expect(
      typecheckGeneratedOutput(content + usage, { tmpRoot: tmpdir }),
    ).resolves.toBeUndefined();
  });

  test("keeps the properties for a custom not parser", async () => {
    class AnyNotSchemaParser extends MonoSchemaParser {
      override parse() {
        return this.config.Ts.Keyword.Any;
      }
    }
    // `schemaParsers` is typed with instances, but generateApi constructs the classes it gets.
    const content = await generate(true, {
      complexNot: AnyNotSchemaParser as unknown as MonoSchemaParser,
    });

    expect(content).not.toContain("never");
    expect(content).toContain("kyb?: string;");
  });

  test("keeps generating optional properties by default", async () => {
    const content = await generate();

    expect(content).not.toContain("never");
    expect(content).toContain("kyb?: string;");
  });
});
