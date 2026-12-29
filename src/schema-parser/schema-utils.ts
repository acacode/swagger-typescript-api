import { compact, uniq } from "es-toolkit";
import { camelCase, get } from "es-toolkit/compat";
import type { CodeGenConfig } from "../configuration.js";
import { SCHEMA_TYPES } from "../constants.js";
import type { SchemaComponentsMap } from "../schema-components-map.js";
import type { TypeNameFormatter } from "../type-name-formatter.js";
import { pascalCase } from "../util/pascal-case.js";

export class SchemaUtils {
  constructor(
    public config: CodeGenConfig,
    public schemaComponentsMap: SchemaComponentsMap,
    public typeNameFormatter: TypeNameFormatter,
  ) {}

  isBinaryLikeMimeType = (contentMediaType: unknown) => {
    if (typeof contentMediaType !== "string" || !contentMediaType) return false;

    const mediaType = contentMediaType.split(";")[0]?.trim().toLowerCase();

    if (!mediaType) return false;

    /**
     * `contentMediaType` comes from JSON Schema. In practice it is often used to
     * signal "this string is a file/blob", but it may also be used for textual
     * payloads (json/xml/etc). We treat only binary-ish media types as `File`.
     */
    if (mediaType.startsWith("text/")) return false;
    if (mediaType.includes("json") || mediaType.includes("+json")) return false;

    /** application/vnd.* binary types first: names like "openxmlformats" / "spreadsheetml" contain "xml" but are binary. */
    if (mediaType.startsWith("application/vnd.")) {
      return (
        mediaType.endsWith(".blob") ||
        mediaType.includes("spreadsheetml.sheet") ||
        mediaType.startsWith("application/vnd.ms-excel") ||
        mediaType.startsWith(
          "application/vnd.openxmlformats-officedocument.",
        ) ||
        mediaType === "application/vnd.rar" ||
        mediaType.startsWith("application/vnd.oasis.opendocument.") ||
        mediaType.startsWith("application/vnd.ms-powerpoint") ||
        mediaType.startsWith("application/vnd.ms-fontobject") ||
        mediaType === "application/vnd.visio" ||
        mediaType === "application/vnd.amazon.ebook"
      );
    }

    if (mediaType.includes("xml") || mediaType.includes("+xml")) return false;
    if (mediaType === "application/x-www-form-urlencoded") return false;
    if (
      mediaType === "application/javascript" ||
      mediaType === "application/ecmascript" ||
      mediaType === "application/graphql" ||
      mediaType === "application/yaml" ||
      mediaType === "application/x-yaml" ||
      mediaType === "application/jwt"
    ) {
      return false;
    }

    if (mediaType.startsWith("application/")) {
      return (
        mediaType === "application/octet-stream" ||
        mediaType.startsWith("application/pdf") ||
        mediaType === "application/zip" ||
        mediaType.startsWith("application/x-zip") ||
        mediaType === "application/gzip" ||
        mediaType.startsWith("application/x-gzip") ||
        mediaType.startsWith("application/x-bzip") ||
        mediaType === "application/x-bzip2" ||
        mediaType.startsWith("application/x-tar") ||
        mediaType.startsWith("application/x-rar") ||
        mediaType.startsWith("application/x-7z") ||
        mediaType === "application/x-binary" ||
        mediaType === "application/java-archive" ||
        mediaType === "application/epub+zip" ||
        mediaType === "application/msword" ||
        mediaType === "application/rtf" ||
        mediaType === "application/x-abiword" ||
        mediaType === "application/x-freearc"
      );
    }

    return (
      mediaType.startsWith("image/") ||
      mediaType.startsWith("audio/") ||
      mediaType.startsWith("video/") ||
      mediaType.startsWith("font/") ||
      mediaType.startsWith("model/")
    );
  };

  getRequiredProperties = (schema) => {
    return uniq(
      (schema && Array.isArray(schema.required) && schema.required) || [],
    );
  };

  isRefSchema = (schema) => {
    return !!schema?.$ref;
  };

  getEnumNames = (schema) => {
    return (
      schema["x-enumNames"] ||
      schema.xEnumNames ||
      schema["x-enumnames"] ||
      schema["x-enum-varnames"]
    );
  };

  getEnumDescriptions = (schema) => {
    return (
      schema["x-enumDescriptions"] ||
      schema.xEnumDescriptions ||
      schema["x-enumdescriptions"] ||
      schema["x-enum-descriptions"]
    );
  };

  getSchemaPropertyNamesSchema = (schema) => {
    if (!schema) return null;
    return schema.propertyNames || schema["x-propertyNames"] || null;
  };

  getSchemaRefType = (schema) => {
    if (!this.isRefSchema(schema)) return null;
    return this.schemaComponentsMap.get(schema.$ref);
  };

  isPropertyRequired = (name, propertySchema, rootSchema) => {
    if (propertySchema["x-omitempty"] === false) {
      return true;
    }

    const isRequired =
      typeof propertySchema.required === "boolean"
        ? !!propertySchema.required
        : Array.isArray(rootSchema.required)
          ? rootSchema.required.includes(name)
          : !!rootSchema.required;

    if (this.config.convertedFromSwagger2) {
      return typeof propertySchema.nullable === this.config.Ts.Keyword.Undefined
        ? isRequired
        : !propertySchema.nullable;
    }
    return isRequired;
  };

  isNullable = (schema: Record<string, unknown> | null | undefined) => {
    const { nullable, type, enum: enumValues } = schema || {};
    const nullKeyword = this.config.Ts.Keyword.Null;

    if (Array.isArray(enumValues) && !schema?.$parsedSchema) {
      const document = this.config.resolvedSwaggerSchema?.usageSchema;
      if (
        document &&
        "openapi" in document &&
        !document.openapi.startsWith("3.0.")
      ) {
        return (
          enumValues.includes(null) &&
          (!type ||
            type === nullKeyword ||
            (Array.isArray(type) && type.includes(nullKeyword)))
        );
      }
    }

    return !!(nullable || get(schema, "x-nullable") || type === nullKeyword);
  };

  isNullMissingInType = (schema, type) => {
    if (!this.isNullable(schema) || typeof type !== "string") {
      return false;
    }

    const nullKeyword = this.config.Ts.Keyword.Null;
    const lastLine = type.trimEnd().split("\n").pop() ?? type;

    return (
      !lastLine.includes(` ${nullKeyword}`) &&
      !lastLine.includes(`${nullKeyword} `)
    );
  };

  safeAddNullToType = (schema, type) => {
    if (this.isNullMissingInType(schema, type)) {
      return this.config.Ts.UnionType([type, this.config.Ts.Keyword.Null]);
    }
    return type;
  };

  getSchemaPrimitiveType = (rawSchema) => {
    const schema = rawSchema || {};

    if (schema.type) {
      return camelCase(schema.type);
    }
    if (schema.enum) {
      const enumFieldType = typeof schema.enum[0];
      if (enumFieldType === this.config.Ts.Keyword.Undefined) return;

      return camelCase(enumFieldType);
    }
    if (Object.keys(schema.properties || {}).length) {
      return SCHEMA_TYPES.OBJECT;
    }
    if (schema.items) {
      return SCHEMA_TYPES.ARRAY;
    }

    return null;
  };

  checkAndAddRequiredKeys = (schema, resultType) => {
    if ("$$requiredKeys" in schema && schema.$$requiredKeys.length) {
      this.config.update({
        internalTemplateOptions: {
          addUtilRequiredKeysType: true,
        },
      });
      return this.config.Ts.TypeWithGeneric(
        this.config.Ts.CodeGenKeyword.UtilRequiredKeys,
        [
          schema.$$requiredKeysNonNullable
            ? this.config.Ts.TypeWithGeneric("NonNullable", [resultType])
            : resultType,
          this.config.Ts.UnionType(
            schema.$$requiredKeys.map(this.config.Ts.StringValue),
          ),
        ],
      );
    }

    return resultType;
  };

  makeAddRequiredToChildSchema = (parentSchema, childSchema) => {
    if (!childSchema) return childSchema;

    const required = uniq([
      ...this.getRequiredProperties(parentSchema),
      ...this.getRequiredProperties(childSchema),
    ]);

    const refData = this.getSchemaRefType(childSchema);

    if (refData) {
      const refObjectProperties = Object.keys(
        refData.rawTypeData?.properties || {},
      );
      const existedRequiredKeys = refObjectProperties.filter((key) =>
        required.includes(key),
      );

      if (!existedRequiredKeys.length) return childSchema;

      const parentTypes = Array.isArray(parentSchema.type)
        ? parentSchema.type
        : [parentSchema.type];
      return {
        ...childSchema,
        $$requiredKeys: existedRequiredKeys,
        $$requiredKeysNonNullable:
          parentTypes.includes(this.config.Ts.Keyword.Object) &&
          !parentTypes.includes(this.config.Ts.Keyword.Null) &&
          !this.isNullable(parentSchema),
      };
    }

    if (childSchema.properties) {
      const childSchemaProperties = Object.keys(childSchema.properties);
      const existedRequiredKeys = childSchemaProperties.filter((key) =>
        required.includes(key),
      );

      if (!existedRequiredKeys.length) return childSchema;

      return {
        required: uniq([
          ...this.getRequiredProperties(childSchema),
          ...existedRequiredKeys,
        ]),
        ...childSchema,
      };
    }

    return childSchema;
  };

  filterSchemaContents = (contents, filterFn) => {
    return uniq(contents.filter((type) => filterFn(type)));
  };

  resolveTypeName = (
    typeName,
    { suffixes, resolver, prefixes, shouldReserve = true },
  ) => {
    if (resolver) {
      return this.config.componentTypeNameResolver.resolve([], (reserved) => {
        return resolver(pascalCase(typeName), reserved);
      });
    }

    return this.config.componentTypeNameResolver.resolve(
      [
        ...(prefixes || []).map((prefix) =>
          pascalCase(`${prefix} ${typeName}`),
        ),
        ...(suffixes || []).map((suffix) =>
          pascalCase(`${typeName} ${suffix}`),
        ),
      ],
      shouldReserve,
    );
  };

  getComplexType = (schema) => {
    if (schema.oneOf) return SCHEMA_TYPES.COMPLEX_ONE_OF;
    if (schema.allOf) return SCHEMA_TYPES.COMPLEX_ALL_OF;
    if (schema.anyOf) return SCHEMA_TYPES.COMPLEX_ANY_OF;
    // TODO :(
    if (schema.not) return SCHEMA_TYPES.COMPLEX_NOT;

    return SCHEMA_TYPES.COMPLEX_UNKNOWN;
  };

  getInternalSchemaType = (schema) => {
    if (
      (schema.enum && schema.enum.length > 0) ||
      (this.getEnumNames(schema) && this.getEnumNames(schema).length > 0)
    ) {
      return SCHEMA_TYPES.ENUM;
    }
    if (schema.discriminator) {
      return SCHEMA_TYPES.DISCRIMINATOR;
    }
    if (schema.allOf || schema.oneOf || schema.anyOf || schema.not) {
      return SCHEMA_TYPES.COMPLEX;
    }
    if (schema.properties && Object.keys(schema.properties).length > 0) {
      return SCHEMA_TYPES.OBJECT;
    }
    if (schema.type === SCHEMA_TYPES.ARRAY) {
      return SCHEMA_TYPES.ARRAY;
    }

    return SCHEMA_TYPES.PRIMITIVE;
  };

  getSchemaType = (schema) => {
    if (!schema) return this.config.Ts.Keyword.Any;

    const refTypeInfo = this.getSchemaRefType(schema);

    if (refTypeInfo) {
      const typeName = this.typeNameFormatter.format(refTypeInfo.typeName);
      const refType =
        this.config.enumStyle !== "union" &&
        Array.isArray(get(refTypeInfo.rawTypeData, "enum"))
          ? this.safeAddNullToType(refTypeInfo.rawTypeData, typeName)
          : typeName;

      return this.checkAndAddRequiredKeys(
        schema,
        this.safeAddNullToType(schema, refType),
      );
    }

    let resultType: string;

    if (this.isConstantSchema(schema) && !schema.enum) {
      resultType = this.formatJsValue(schema.const);
    } else {
      const primitiveType = this.getSchemaPrimitiveType(schema);

      if (primitiveType == null) {
        return this.config.Ts.Keyword.Any;
      }

      if (
        primitiveType === this.config.Ts.Keyword.String &&
        !schema.format &&
        this.isBinaryLikeMimeType(schema.contentMediaType)
      ) {
        resultType = this.config.Ts.UnionType([
          this.config.Ts.Keyword.File,
          this.config.Ts.Keyword.Blob,
        ]);
      } else {
        const typeAlias =
          get(this.config.primitiveTypes, [primitiveType, schema.format]) ||
          get(this.config.primitiveTypes, [primitiveType, "$default"]) ||
          this.config.primitiveTypes[primitiveType];

        if (typeof typeAlias === "function") {
          resultType = typeAlias(schema, this);
        } else {
          resultType = typeAlias || primitiveType;
        }
      }
    }

    if (!resultType) {
      return this.config.Ts.Keyword.Any;
    }

    return this.checkAndAddRequiredKeys(
      schema,
      this.safeAddNullToType(schema, resultType),
    );
  };

  buildTypeNameFromPath = (schemaPath) => {
    schemaPath = uniq(compact(schemaPath || []));

    if (!schemaPath || !schemaPath[0]) return null;

    return pascalCase(
      uniq([schemaPath[0], schemaPath[schemaPath.length - 1]]).join("_"),
    );
  };

  isConstantSchema(schema) {
    return "const" in schema;
  }

  formatJsValue = (value) => {
    switch (typeof value) {
      case "string": {
        return this.config.Ts.StringValue(value);
      }
      case "boolean": {
        return this.config.Ts.BooleanValue(value);
      }
      case "number": {
        return this.config.Ts.NumberValue(value);
      }
      default: {
        if (value === null) {
          return this.config.Ts.NullValue(value);
        }

        return this.config.Ts.Keyword.Any;
      }
    }
  };
}
