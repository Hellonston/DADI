import {
  httpIntegration,
  schema,
  validateValue,
} from "../capabilities/validation.mjs";
import { invalid, object, text } from "../workers/validation.mjs";

export function integration(definition, options) {
  if (definition?.version === undefined)
    return httpIntegration(definition, options);
  object(definition, [
    "version",
    "id",
    "revision",
    "name",
    "category",
    "svg",
    "source",
    "origins",
    "auth",
    "operations",
    "capabilities",
    "headers",
    "transport",
    "setup",
    "probe",
  ]);
  if (definition.version !== 2)
    throw invalid("Unsupported integration version");
  const { version, transport, setup, probe, ...base } = definition;
  object(transport, ["kind", "endpoint", "command", "credentialEnv"]);
  if (!["http", "mcp", "cli"].includes(transport.kind))
    throw invalid("Unsupported integration transport");
  const operations = Object.entries(base.operations ?? {});
  if (!operations.length || operations.length > 100)
    throw invalid("Invalid integration operations");
  const placeholder = {
    type: "object",
    properties: {},
    additionalProperties: true,
  };
  const common = httpIntegration(
    {
      ...base,
      operations: Object.fromEntries(
        operations.map(([name, operation]) => [
          name,
          {
            method: "GET",
            path: "/",
            capability: operation.capability,
            inputSchema: operation.inputSchema,
            outputSchema: operation.outputSchema,
          },
        ]),
      ),
    },
    options,
  );
  for (const [name, operation] of operations) {
    object(operation, [
      "method",
      "path",
      "tool",
      "args",
      "stdin",
      "capability",
      "inputSchema",
      "outputSchema",
      "effect",
    ]);
    if (!["read", "write"].includes(operation.effect))
      throw invalid("Declare each operation's effect");
    schema(operation.inputSchema);
    schema(operation.outputSchema);
    if (transport.kind === "http") {
      httpIntegration(
        {
          ...base,
          operations: {
            [name]: {
              method: operation.method,
              path: operation.path,
              capability: operation.capability,
              inputSchema: operation.inputSchema,
              outputSchema: operation.outputSchema,
            },
          },
        },
        options,
      );
    } else if (transport.kind === "mcp") text(operation.tool, "MCP tool", 200);
    else {
      if (
        !Array.isArray(operation.args) ||
        operation.args.length > 100 ||
        !["json", "none"].includes(operation.stdin)
      )
        throw invalid("Invalid CLI operation");
      for (const argument of operation.args) {
        if (typeof argument === "string") text(argument, "CLI argument", 2000);
        else {
          object(argument, ["input"]);
          if (
            !Object.hasOwn(
              operation.inputSchema.properties ?? {},
              argument.input,
            )
          )
            throw invalid("Unknown CLI input");
        }
      }
    }
  }
  if (transport.kind === "mcp") {
    const endpoint = new URL(transport.endpoint);
    if (
      !base.origins.includes(endpoint.origin) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.search
    )
      throw invalid("Invalid MCP endpoint");
  }
  if (
    transport.kind === "cli" &&
    (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(transport.command ?? "") ||
      !/^[A-Z][A-Z0-9_]{0,100}_(?:TOKEN|KEY|SECRET)$/.test(
        transport.credentialEnv ?? "",
      ))
  )
    throw invalid("Invalid managed CLI");
  object(setup, ["label", "guideUrl", "permissions"]);
  text(setup.label, "credential label", 100);
  const guide = new URL(setup.guideUrl);
  if (
    guide.protocol !== "https:" ||
    guide.username ||
    guide.password ||
    guide.hash
  )
    throw invalid("Invalid credential guide");
  if (!Array.isArray(setup.permissions) || setup.permissions.length > 50)
    throw invalid("Invalid integration permissions");
  setup.permissions.forEach((permission) =>
    text(permission, "permission", 200),
  );
  object(probe, ["operation", "input", "cost"]);
  text(probe.cost, "probe cost", 500);
  const operation = base.operations[probe.operation];
  if (!operation || operation.effect !== "read")
    throw invalid("The connection probe must be a declared read");
  validateValue(operation.inputSchema ?? placeholder, probe.input);
  return structuredClone({
    ...common,
    operations: base.operations,
    version,
    transport,
    setup,
    probe,
  });
}

export const integrationDefinitionSchema = {
  type: "object",
  description:
    "Use version 2 for managed setup. Declare id, revision, name, category, safe svg, official source, origins, auth, capabilities, operations, transport, setup and a read-only probe. Discover the complete contract with integration.context.",
};
