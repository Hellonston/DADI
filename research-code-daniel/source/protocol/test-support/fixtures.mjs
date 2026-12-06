export const TEST_ULID = "00000000000000000000000000";

export function fixture(schema) {
  if (schema === true) return null;
  if (Array.isArray(schema.type)) return fixture({ ...schema, type: schema.type[0] });
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.oneOf) return fixture(schema.oneOf[0]);
  if (schema.anyOf) return fixture(schema.anyOf[0]);
  if (schema.type === "null") return null;
  if (schema.type === "boolean") return false;
  if (schema.type === "integer" || schema.type === "number") return schema.minimum ?? 0;
  if (schema.type === "string") {
    if (schema.format === "uuid") return "11111111-1111-4111-8111-111111111111";
    if (schema.format === "uri") return "https://example.test/resource";
    if (schema.pattern?.includes("0-7")) return TEST_ULID;
    if (schema.pattern?.includes("{16}")) return "A".repeat(16);
    if (schema.pattern?.includes("{42}")) return "A".repeat(43);
    if (schema.pattern?.includes("a-f0-9") && schema.pattern?.includes("64")) return "a".repeat(64);
    if (schema.pattern?.includes("AQgw")) return "AA";
    if (schema.pattern?.includes("\\S")) return "x";
    return "x".repeat(schema.minLength ?? 1);
  }
  if (schema.type === "array") return Array.from({ length: schema.minItems ?? 0 }, () => fixture(schema.items ?? {}));
  if (schema.type === "object") {
    const output = {};
    for (const key of schema.required ?? []) output[key] = fixture(schema.properties?.[key] ?? {});
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (Object.keys(output).length >= (schema.minProperties ?? 0)) break;
      if (!Object.hasOwn(output, key)) output[key] = fixture(propertySchema);
    }
    return output;
  }
  throw new Error(`cannot make fixture for schema ${JSON.stringify(schema)}`);
}
