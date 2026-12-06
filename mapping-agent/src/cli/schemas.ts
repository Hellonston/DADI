#!/usr/bin/env -S npx tsx
// Writes the producer-consumer JSON Schemas to schemas/ from src/handoff/schema-defs.ts.
import { SCHEMA_DIR, writeSchemas } from "../handoff/schemas.js";
console.log(`wrote ${writeSchemas().join(", ")} to ${SCHEMA_DIR}`);
