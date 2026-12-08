import { GeneratorError } from "./errors.js";
import { buildSourceDomainByHighByte, type DomainByHighByte } from "./domainRegistry.js";
import type { Capability, ErrorCode, Event, Field, Method, Schema, SpecModel } from "./models.js";
import { retiredBits } from "./retiredAllocations.js";
import { hex } from "./util.js";

function assertUniqueIds<T extends { id: number; name: string }>(
  items: T[],
  label: string,
  file: string
): void {
  const seen = new Map<number, string>();
  for (const item of items) {
    const existing = seen.get(item.id);
    if (existing) {
      throw new GeneratorError({
        code: "AXTP-GEN-1002",
        file,
        entry: item.name,
        field: "id",
        message: `duplicate ${label} ${hex(item.id)}: ${existing} / ${item.name}`
      });
    }
    seen.set(item.id, item.name);
  }
}

function assertUniqueNames<T extends { name: string }>(
  items: T[],
  label: string,
  file: string
): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.name)) {
      throw new GeneratorError({
        code: "AXTP-GEN-1002",
        file,
        entry: item.name,
        field: "name",
        message: `duplicate ${label} name: ${item.name}`
      });
    }
    seen.add(item.name);
  }
}

function assertSchemaFields(schema: Schema): void {
  const ids = new Map<number, string>();
  const names = new Set<string>();
  for (const field of schema.fields) {
    const existing = ids.get(field.id);
    if (existing) {
      throw new GeneratorError({
        code: "AXTP-GEN-1002",
        file: "schema/*.yaml",
        entry: schema.name,
        field: field.name,
        message: `duplicate fieldId ${hex(field.id, 2)}: ${existing} / ${field.name}`
      });
    }
    if (names.has(field.name)) {
      throw new GeneratorError({
        code: "AXTP-GEN-1002",
        file: "schema/*.yaml",
        entry: schema.name,
        field: field.name,
        message: `duplicate field name: ${field.name}`
      });
    }
    ids.set(field.id, field.name);
    names.add(field.name);
  }
}

function assertDomainBitOffsets<T extends { name: string; domain: string; bitOffset: number }>(
  items: T[],
  label: string,
  file: string
): void {
  const byDomain = new Map<string, T[]>();
  for (const item of items) {
    if (!Number.isInteger(item.bitOffset) || item.bitOffset < 0) {
      throw new GeneratorError({
        code: "AXTP-GEN-1004",
        file,
        entry: item.name,
        field: "bitOffset",
        message: `${label} bitOffset is required and must be a non-negative integer`
      });
    }
    const list = byDomain.get(item.domain) ?? [];
    list.push(item);
    byDomain.set(item.domain, list);
  }
  for (const [domain, itemsInDomain] of byDomain) {
    const seen = new Map<number, string>();
    for (const item of itemsInDomain) {
      const existing = seen.get(item.bitOffset);
      if (existing) {
        throw new GeneratorError({
          code: "AXTP-GEN-1002",
          file,
          entry: item.name,
          field: "bitOffset",
          message: `duplicate ${label} bitOffset in domain ${domain}: ${item.bitOffset} (${existing} / ${item.name})`
        });
      }
      seen.set(item.bitOffset, item.name);
    }
    const bits = [...seen.keys()].sort((a, b) => a - b);
    bits.forEach((bit, index) => {
      if (bit !== index) {
        throw new GeneratorError({
          code: "AXTP-GEN-1004",
          file,
          entry: domain,
          field: "bitOffset",
          message: `${label} bitOffset must be contiguous from 0 in domain ${domain}: ${bits.join(",")}`
        });
      }
    });
  }
}

function assertRegistryDomainRanges<T extends { id: number; name: string; domain: string }>(
  items: T[],
  label: string,
  file: string,
  zeroByteDomains: string[],
  domainByHighByte: DomainByHighByte
): void {
  const zeroByte = new Set(zeroByteDomains);
  for (const item of items) {
    const highByte = item.id >> 8;
    const expected = domainByHighByte.get(highByte);
    if (expected) {
      if (item.domain !== expected) {
        throw new GeneratorError({
          code: "AXTP-GEN-1004",
          file,
          entry: item.name,
          field: "id",
          message: `${label} high byte must match Domain Registry: ${hex(highByte, 2)} = ${expected}`
        });
      }
      continue;
    }
    if (highByte === 0x00 && zeroByte.has(item.domain)) continue;
    if (highByte >= 0x70 && highByte <= 0x7e && item.domain === "vendor") continue;
    if (highByte === 0x7f && item.domain === "legacy") continue;
    throw new GeneratorError({
      code: "AXTP-GEN-1004",
      file,
      entry: item.name,
      field: "id",
      message: `${label} id ${hex(item.id)} is outside the Domain Registry ranges`
    });
  }
}

function assertKnownSchema(
  schemaName: string | undefined,
  schemas: Set<string>,
  entry: string,
  field: string
): void {
  if (!schemaName) return;
  if (!schemas.has(schemaName)) {
    throw new GeneratorError({
      code: "AXTP-GEN-1004",
      file: "registry/*.yaml",
      entry,
      field,
      message: `missing schema: ${schemaName}`
    });
  }
}

function assertKnownFieldItemType(
  itemType: string | undefined,
  schemas: Set<string>,
  entry: string,
  field: string
): void {
  if (!itemType) return;
  const builtins = new Set([
    "bool",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "int8",
    "int16",
    "int32",
    "int64",
    "number",
    "string",
    "bytes",
    "enum",
    "bitmap",
    "array",
    "object"
  ]);
  if (builtins.has(itemType) || schemas.has(itemType)) return;
  throw new GeneratorError({
    code: "AXTP-GEN-1004",
    file: "registry/*.yaml",
    entry,
    field,
    message: `missing array item type: ${itemType}`
  });
}

function assertValidVariants(
  field: Field,
  schema: Schema,
  schemaNames: Set<string>,
  objectSchemaNames: Set<string>
): void {
  const variants = field.variants!;
  const failVariant = (key: string, message: string): never => {
    throw new GeneratorError({
      code: "AXTP-GEN-1004",
      file: "registry/*.yaml",
      entry: schema.name,
      field: `${field.name}.${key}`,
      message
    });
  };
  if (field.type !== "object") {
    failVariant("variants", `field with variants must use type object: ${field.type}`);
  }
  const discriminator = schema.fields.find((item) => item.name === variants.discriminator);
  if (!discriminator) {
    failVariant(
      "variants.discriminator",
      `variants.discriminator must reference a sibling field in the same schema: ${variants.discriminator}`
    );
  }
  const enumValues = Array.isArray(discriminator!.enum)
    ? discriminator!.enum.map(String)
    : discriminator!.enum === undefined
      ? undefined
      : [String(discriminator!.enum)];
  if (discriminator!.type !== "enum" || enumValues === undefined || enumValues.length === 0) {
    failVariant(
      "variants.discriminator",
      `variants.discriminator must reference an enum field with declared enum values: ${discriminator!.name}`
    );
  }
  for (const key of Object.keys(variants.mapping)) {
    if (!enumValues!.includes(key)) {
      failVariant(
        "variants.mapping",
        `variants.mapping key is not a declared enum value of ${discriminator!.name}: ${key}`
      );
    }
  }
  for (const value of enumValues!) {
    if (!Object.hasOwn(variants.mapping, value)) {
      failVariant(
        "variants.mapping",
        `variants.mapping must cover all enum values of ${discriminator!.name}: missing ${value}`
      );
    }
  }
  for (const target of Object.values(variants.mapping)) {
    assertKnownSchema(target, schemaNames, schema.name, `${field.name}.variants.mapping`);
    if (!objectSchemaNames.has(target)) {
      failVariant("variants.mapping", `variants.mapping must reference an object schema: ${target}`);
    }
  }
}

function assertReservedReferences(spec: SpecModel): void {
  const capabilityByName = new Map(spec.capabilities.map((item) => [item.name, item]));
  const eventByName = new Map(spec.events.map((item) => [item.name, item]));
  const errorByName = new Map(spec.errors.map((item) => [item.name, item]));

  for (const method of spec.methods) {
    for (const capability of method.capabilities) {
      const item = capabilityByName.get(capability);
      if (item?.status === "reserved") {
        throw new GeneratorError({
          code: "AXTP-GEN-1005",
          file: "method_registry.yaml",
          entry: method.name,
          field: "capabilities",
          message: `method references reserved capability: ${capability}`
        });
      }
    }
    for (const event of method.events) {
      const item = eventByName.get(event);
      if (item?.status === "reserved") {
        throw new GeneratorError({
          code: "AXTP-GEN-1005",
          file: "method_registry.yaml",
          entry: method.name,
          field: "events",
          message: `method references reserved event: ${event}`
        });
      }
    }
    for (const error of method.errors) {
      const item = errorByName.get(error);
      if (item?.status === "reserved") {
        throw new GeneratorError({
          code: "AXTP-GEN-1005",
          file: "method_registry.yaml",
          entry: method.name,
          field: "errors",
          message: `method references reserved error: ${error}`
        });
      }
    }
  }
}

function assertMvpItems<T extends { name: string }>(
  actual: T[],
  required: string[],
  label: string
): void {
  const names = new Set(actual.map((item) => item.name));
  for (const item of required) {
    if (!names.has(item)) {
      throw new GeneratorError({
        code: "AXTP-GEN-1006",
        file: "registry/mvp_profile.yaml",
        entry: item,
        field: label,
        message: `missing ${label}: ${item}`
      });
    }
  }
}

function assertLegacyMappings(spec: SpecModel): void {
  const methodById = new Map<number, Method>(spec.methods.map((item) => [item.id, item]));
  const errorByName = new Map<string, ErrorCode>(spec.errors.map((item) => [item.name, item]));
  const seen = new Map<string, string>();

  for (const item of spec.legacyMappings) {
    const key = `${item.legacyProtocol}:${item.legacyCmdValue}`;
    const existing = seen.get(key);
    if (existing) {
      throw new GeneratorError({
        code: "AXTP-GEN-1008",
        file: "legacy_mapping.yaml",
        entry: item.legacyName,
        field: "legacy_cmd_value",
        message: `duplicate legacy command ${key}: ${existing} / ${item.legacyName}`
      });
    }
    seen.set(key, item.legacyName);

    if (!methodById.has(item.axtpMethodId)) {
      throw new GeneratorError({
        code: "AXTP-GEN-1008",
        file: "legacy_mapping.yaml",
        entry: item.legacyName,
        field: "axtp_method_id",
        message: `legacy mapping target method does not exist: ${hex(item.axtpMethodId)}`
      });
    }
    for (const error of Object.values(item.statusMapping)) {
      if (!errorByName.has(error)) {
        throw new GeneratorError({
          code: "AXTP-GEN-1008",
          file: "legacy_mapping.yaml",
          entry: item.legacyName,
          field: "status_mapping",
          message: `legacy status maps to unknown errorCode: ${error}`
        });
      }
    }
  }
}

export function validateSpec(spec: SpecModel): string[] {
  const domainByHighByte = buildSourceDomainByHighByte(spec);

  assertUniqueIds(spec.methods, "methodId", "method_registry.yaml");
  assertUniqueNames(spec.methods, "method", "method_registry.yaml");
  assertUniqueIds(spec.events, "eventId", "event_registry.yaml");
  assertUniqueNames(spec.events, "event", "event_registry.yaml");
  assertRegistryDomainRanges(
    spec.methods,
    "methodId",
    "method_registry.yaml",
    [],
    domainByHighByte
  );
  assertRegistryDomainRanges(spec.events, "eventId", "event_registry.yaml", [], domainByHighByte);
  const methodBits = retiredBits(spec.retiredAllocations, "method", spec.methods.map((item) => item.id), "method_registry.yaml");
  const eventBits = retiredBits(spec.retiredAllocations, "event", spec.events.map((item) => item.id), "event_registry.yaml");
  assertDomainBitOffsets([...spec.methods, ...methodBits], "method", "method_registry.yaml");
  assertDomainBitOffsets([...spec.events, ...eventBits], "event", "event_registry.yaml");
  assertUniqueIds(spec.errors, "errorCode", "error_code.yaml");
  assertUniqueNames(spec.errors, "error", "error_code.yaml");
  assertUniqueIds(spec.capabilities, "capabilityId", "capability_registry.yaml");
  assertUniqueNames(spec.capabilities, "capability", "capability_registry.yaml");
  assertRegistryDomainRanges(
    spec.errors,
    "errorCode",
    "error_code.yaml",
    ["common", "frame", "control", "rpc"],
    domainByHighByte
  );
  assertRegistryDomainRanges(
    spec.capabilities,
    "capabilityId",
    "capability_registry.yaml",
    ["protocol", "common", "reserved"],
    domainByHighByte
  );
  assertUniqueNames(spec.schemas, "schema", "schema/*.yaml");

  for (const schema of spec.schemas) assertSchemaFields(schema);

  const schemaNames = new Set(spec.schemas.map((item) => item.name));
  for (const method of spec.methods) {
    assertKnownSchema(method.requestSchema, schemaNames, method.name, "request_schema");
    assertKnownSchema(method.responseSchema, schemaNames, method.name, "response_schema");
  }
  for (const event of spec.events) {
    assertKnownSchema(event.eventSchema, schemaNames, event.name, "event_schema");
  }
  for (const capability of spec.capabilities) {
    assertKnownSchema(capability.schema, schemaNames, capability.name, "schema");
  }
  const objectSchemaNames = new Set(
    spec.schemas.filter((item) => item.type === "object").map((item) => item.name)
  );
  for (const schema of spec.schemas) {
    for (const field of schema.fields) {
      if (field.schema) assertKnownSchema(field.schema, schemaNames, schema.name, field.name);
      if (field.array?.itemSchema)
        assertKnownSchema(
          field.array.itemSchema,
          schemaNames,
          schema.name,
          `${field.name}.array.itemSchema`
        );
      if (field.array?.itemType)
        assertKnownFieldItemType(
          field.array.itemType,
          schemaNames,
          schema.name,
          `${field.name}.array.itemType`
        );
      if (
        field.type === "array" &&
        !field.schema &&
        !field.array?.itemType &&
        !field.array?.itemSchema
      ) {
        throw new GeneratorError({
          code: "AXTP-GEN-1004",
          file: "registry/*.yaml",
          entry: schema.name,
          field: field.name,
          message: "array field must declare schema, array.item_type, or array.item_schema"
        });
      }
      if (field.variants) {
        assertValidVariants(field, schema, schemaNames, objectSchemaNames);
      }
      if (field.nullable !== undefined && typeof field.nullable !== "boolean") {
        throw new GeneratorError({
          code: "AXTP-GEN-1004",
          file: "registry/*.yaml",
          entry: schema.name,
          field: `${field.name}.nullable`,
          message: `field ${field.name} nullable must be a boolean`
        });
      }
      if (field.default === null && field.nullable !== true) {
        throw new GeneratorError({
          code: "AXTP-GEN-1004",
          file: "registry/*.yaml",
          entry: schema.name,
          field: `${field.name}.default`,
          message: `field ${field.name} with default: null must declare nullable: true`
        });
      }
    }
  }

  assertReservedReferences(spec);
  assertMvpItems(spec.methods, spec.mvpProfile.methods, "method");
  assertMvpItems(spec.events, spec.mvpProfile.events, "event");
  assertMvpItems(spec.errors, spec.mvpProfile.errors, "error");
  assertMvpItems(spec.capabilities, spec.mvpProfile.capabilities, "capability");
  assertLegacyMappings(spec);

  const warnings: string[] = [];
  for (const schema of spec.schemas) {
    const missing = schema.fields
      .filter((field) => field.type === "enum" && field.enum === undefined)
      .map((field) => field.name);
    if (missing.length > 0) {
      warnings.push(
        `[WARN] ${schema.name}: ${missing.length} enum field(s) without declared enum values (${missing.join(", ")})`
      );
    }
  }

  const schemaMap = new Map(spec.schemas.map((s) => [s.name, s]));
  const collectNullableRefs = (
    rootName: string | undefined,
    visited: Set<string>,
    out: Set<string>
  ): void => {
    if (!rootName || visited.has(rootName)) return;
    visited.add(rootName);
    const schema = schemaMap.get(rootName);
    if (!schema) return;
    for (const field of schema.fields) {
      if (field.nullable === true) {
        out.add(`${schema.name}.${field.name}`);
      }
      collectNullableRefs(field.type, visited, out);
      if (field.schema) {
        collectNullableRefs(field.schema, visited, out);
      }
      if (field.array?.itemType) {
        collectNullableRefs(field.array.itemType, visited, out);
      }
      if (field.array?.itemSchema) {
        collectNullableRefs(field.array.itemSchema, visited, out);
      }
      if (field.variants) {
        for (const variantSchema of Object.values(field.variants.mapping)) {
          collectNullableRefs(variantSchema, visited, out);
        }
      }
    }
  };
  for (const method of spec.methods) {
    if (!method.recommendedEncoding.some((enc) => enc === "tlv" || enc === "binary_tlv")) {
      continue;
    }
    const visited = new Set<string>();
    const refs = new Set<string>();
    collectNullableRefs(method.requestSchema, visited, refs);
    collectNullableRefs(method.responseSchema, visited, refs);
    if (refs.size > 0) {
      const sortedRefs = [...refs].sort();
      warnings.push(
        `[WARN] ${method.name}: declares TLV encoding while referencing nullable field(s) (${sortedRefs.join(", ")}); AXTP v1 TLV has no null sentinel and omits null fields`
      );
    }
  }

  return [
    `[OK] method_registry.yaml: ${spec.methods.length} methods checked`,
    `[OK] event_registry.yaml: ${spec.events.length} events checked`,
    `[OK] error_code.yaml: ${spec.errors.length} errors checked`,
    `[OK] capability_registry.yaml: ${spec.capabilities.length} capabilities checked`,
    `[OK] schema: ${spec.schemas.length} schemas checked`,
    `[OK] legacy_mapping.yaml: ${spec.legacyMappings.length} mappings checked`,
    ...warnings
  ];
}
