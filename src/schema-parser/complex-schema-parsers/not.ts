import { isEqual } from "es-toolkit";
import { MonoSchemaParser } from "../mono-schema-parser.js";
import type { ExclusivePropertyGroup } from "../util/exclusive-properties.js";
import { getExclusivePropertyGroups } from "../util/exclusive-properties.js";

export class NotSchemaParser extends MonoSchemaParser {
  override parse() {
    const exclusivePropertyGroups = this.config.exclusivePropertiesFromNot
      ? getExclusivePropertyGroups(this.schema, (name) =>
          this.schemaUtils.isPropertyRequired(
            name,
            this.schema.properties[name],
            this.schema,
          ),
        )
      : [];
    if (exclusivePropertyGroups.length > 0) {
      return this.config.Ts.IntersectionType(
        exclusivePropertyGroups.map((group) =>
          this.config.Ts.ExpressionGroup(this.parseExclusiveProperties(group)),
        ),
      );
    }

    // `{}` and `true` accept every value, so negating them leaves no valid value.
    const allowsNothing =
      this.config.emptyNotAsNever &&
      (this.schema.not === true || isEqual(this.schema.not, {}));

    return allowsNothing
      ? this.config.Ts.Keyword.Never
      : this.config.Ts.Keyword.Any;
  }

  parseExclusiveProperties = ({
    properties,
    required,
  }: ExclusivePropertyGroup) => {
    const { additionalProperties } = this.schema;
    // A `false` schema accepts no value, so the other members become `?: never`.
    const unset = Object.fromEntries(properties.map((name) => [name, false]));
    const branches: Record<string, unknown>[] = properties.map((name) => ({
      type: "object",
      properties: { ...unset, [name]: this.schema.properties[name] },
      required: [name],
      additionalProperties,
    }));
    if (!required) {
      branches.push({
        type: "object",
        properties: unset,
        additionalProperties,
      });
    }

    return this.config.Ts.UnionType(
      branches.map((branch) =>
        this.schemaParserFabric.getInlineParseContent(
          branch,
          null,
          this.schemaPath,
        ),
      ),
    );
  };
}
