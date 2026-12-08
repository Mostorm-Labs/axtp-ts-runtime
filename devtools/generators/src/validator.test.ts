import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { emitAll } from "./emitters/index.js";
import { emitTsFiles } from "./emitters/ts.js";
import { GeneratorError } from "./errors.js";
import { loadSpec } from "./loader.js";
import type { SpecModel } from "./models.js";
import { loadProtocolSources } from "./sourceLoader.js";
import { normalizeId } from "./util.js";
import { validateSpec } from "./validator.js";

// Runs `promise` and returns the caught rejection, or undefined when it resolves.
async function rejectionError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function throwCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as GeneratorError).code;
  }
  return undefined;
}

// Writes a minimal but loadable spec tree. `schemaYaml` is spliced into
// common_fields.yaml and `domainYaml` (when given) into a registry/domains
// file so sourceLoader picks it up.
async function writeProbeSpec(
  dir: string,
  schemaYaml: string,
  domainYaml?: string
): Promise<void> {
  const files: Record<string, string> = {
    "generator.yaml": "generator: {}\n",
    "registry/version.yaml": "spec:\n  version: 1.0.0\n",
    "registry/core/payload_type.yaml": "payload_types: []\n",
    "registry/core/control_opcode.yaml": "control_opcodes: []\n",
    "registry/core/rpc_encoding.yaml": "rpc_encodings: []\n",
    "registry/core/rpc_body_encoding.yaml": "rpc_body_encodings: []\n",
    "registry/core/rpc_op.yaml": "rpc_ops: []\n",
    "registry/core/protocol_meta.yaml": "protocol:\n  name: Probe\n",
    "registry/error/error_code.yaml": "errors: []\n",
    "registry/capability/capability_registry.yaml": "capabilities: []\n",
    "registry/capability/mvp_profile.yaml":
      "mvp:\n  methods: []\n  events: []\n  errors: []\n  capabilities: []\n",
    "registry/schema/common_fields.yaml": schemaYaml,
    "registry/schema/control_schema.yaml": "schemas: {}\n",
    "registry/schema/event_schema.yaml": "schemas: {}\n",
    "registry/schema/session_schema.yaml": "schemas: {}\n",
    ...(domainYaml === undefined
      ? {}
      : { "registry/domains/probe/domain.yaml": domainYaml })
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf8");
  }
}

function baseSpec(): SpecModel {
  return {
    specRoot: "/tmp/spec",
    config: {},
    version: {},
    payloadTypes: [{ id: 1, value: 1, name: "CONTROL", domain: "protocol", status: "mvp" }],
    controlOpcodes: [{ id: 1, value: 1, name: "OPEN", domain: "control", status: "mvp" }],
    rpcEncodings: [{ id: 4, value: 4, name: "JSON_BINARY", domain: "rpc", status: "mvp" }],
    rpcBodyEncodings: [{ id: 1, value: 1, name: "TLV8", domain: "rpc", status: "mvp" }],
    rpcOps: [{ id: 7, value: 7, name: "REQUEST", domain: "rpc", status: "mvp" }],
    streamProfiles: [],
    domainRegistry: [],
    methods: [
      {
        id: 0x0902,
        name: "audio.setAlgorithmConfig",
        domain: "audio",
        status: "stable",
        bitOffset: 0,
        rpcOp: "request_response",
        requestSchema: "AudioSetAlgorithmConfigRequest",
        responseSchema: "AudioSetAlgorithmConfigResponse",
        recommendedEncoding: ["binary_tlv"],
        capabilities: ["audio.algorithm"],
        events: ["audio.algorithmConfigChanged"],
        errors: ["SUCCESS"]
      }
    ],
    events: [
      {
        id: 0x0901,
        name: "audio.algorithmConfigChanged",
        domain: "audio",
        status: "stable",
        bitOffset: 0,
        eventSchema: "AudioAlgorithmConfigChangedEvent",
        trigger: ["audio.setAlgorithmConfig"],
        capabilities: ["audio.algorithm"]
      }
    ],
    errors: [{ id: 0, name: "SUCCESS", domain: "common", status: "stable", retryable: false }],
    capabilities: [
      {
        id: 0x0901,
        name: "audio.algorithm",
        domain: "audio",
        status: "stable",
        type: "object",
        schema: "AudioAlgorithmCapability"
      }
    ],
    legacyMappings: [
      {
        legacyProtocol: "axdp_hid",
        legacyCmdValue: 0x42,
        legacyName: "CommonSetNoiseSuppressionLevel",
        axtpMethodId: 0x0902,
        axtpMethodName: "audio.setAlgorithmConfig",
        direction: "request_response",
        statusMapping: { "0x00": "SUCCESS" }
      }
    ],
    schemas: [
      { name: "AudioAlgorithmCapability", type: "object", fields: [] },
      {
        name: "AudioSetAlgorithmConfigRequest",
        type: "object",
        fields: [{ id: 1, name: "config", type: "object", required: true, deprecated: false }]
      },
      {
        name: "AudioSetAlgorithmConfigResponse",
        type: "object",
        fields: [{ id: 1, name: "applyState", type: "enum", required: true, deprecated: false }]
      },
      {
        name: "AudioAlgorithmConfigChangedEvent",
        type: "object",
        fields: [{ id: 1, name: "reason", type: "enum", required: true, deprecated: false }]
      }
    ],
    mvpProfile: {
      methods: [],
      events: [],
      errors: ["SUCCESS"],
      capabilities: []
    }
  };
}

describe("normalizeId", () => {
  it("normalizes decimal and hex ids", () => {
    expect(normalizeId("0x0602", "test")).toBe(0x0602);
    expect(normalizeId(1538, "test")).toBe(0x0602);
  });
});

describe("validateSpec", () => {
  it("accepts a valid spec", () => {
    expect(validateSpec(baseSpec())).toContain("[OK] method_registry.yaml: 1 methods checked");
  });

  it("rejects duplicate method ids", () => {
    const spec = baseSpec();
    spec.methods.push({ ...spec.methods[0], name: "display.duplicate" });
    expect(() => validateSpec(spec)).toThrow(/AXTP-GEN-1002|duplicate methodId/);
  });

  it("rejects non-contiguous source bitOffset values", () => {
    const spec = baseSpec();
    spec.methods[0].bitOffset = 2;
    expect(() => validateSpec(spec)).toThrow(/bitOffset must be contiguous from 0/);
  });

  it("rejects missing schema references", () => {
    const spec = baseSpec();
    spec.methods[0].requestSchema = "MissingSchema";
    expect(() => validateSpec(spec)).toThrow(/missing schema/);
  });

  it("accepts a valid variants binding and warns about enum fields without declared values", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a", "b"] },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: {
            discriminator: "kind",
            mapping: {
              a: "AudioSetAlgorithmConfigRequest",
              b: "AudioSetAlgorithmConfigResponse"
            }
          }
        }
      ]
    });
    const report = validateSpec(spec);
    expect(report).toContain("[OK] schema: 5 schemas checked");
    expect(report).toContain(
      "[WARN] AudioSetAlgorithmConfigResponse: 1 enum field(s) without declared enum values (applyState)"
    );
    expect(report).toContain(
      "[WARN] AudioAlgorithmConfigChangedEvent: 1 enum field(s) without declared enum values (reason)"
    );
  });

  it("rejects variants on a non-object carrier field", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a"] },
        {
          id: 2,
          name: "payload",
          type: "string",
          required: true,
          deprecated: false,
          variants: { discriminator: "kind", mapping: { a: "AudioSetAlgorithmConfigRequest" } }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(/with variants must use type object/);
  });

  it("rejects a variants discriminator without a matching sibling field", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a"] },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: { discriminator: "missing", mapping: { a: "AudioSetAlgorithmConfigRequest" } }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(
      /variants\.discriminator must reference a sibling field/
    );
  });

  it("rejects a variants discriminator that is not a declared enum field", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: { discriminator: "kind", mapping: { a: "AudioSetAlgorithmConfigRequest" } }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(
      /variants\.discriminator must reference an enum field with declared enum values/
    );
  });

  it("rejects a variants mapping key outside the declared enum values", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a"] },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: {
            discriminator: "kind",
            mapping: {
              a: "AudioSetAlgorithmConfigRequest",
              c: "AudioSetAlgorithmConfigResponse"
            }
          }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(/variants\.mapping key is not a declared enum value/);
  });

  it("rejects a variants mapping that does not cover all enum values", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a", "b"] },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: { discriminator: "kind", mapping: { a: "AudioSetAlgorithmConfigRequest" } }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(/variants\.mapping must cover all enum values/);
  });

  it("rejects a variants mapping value without a registered schema", () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a"] },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: { discriminator: "kind", mapping: { a: "MissingVariantSchema" } }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(/missing schema: MissingVariantSchema/);
  });

  it("rejects a variants mapping value that is not an object schema", () => {
    const spec = baseSpec();
    spec.schemas.push({ name: "NotAnObjectSchema", type: "enum", fields: [] });
    spec.schemas.push({
      name: "VariantCarrier",
      type: "object",
      fields: [
        { id: 1, name: "kind", type: "enum", required: true, deprecated: false, enum: ["a"] },
        {
          id: 2,
          name: "payload",
          type: "object",
          required: true,
          deprecated: false,
          variants: { discriminator: "kind", mapping: { a: "NotAnObjectSchema" } }
        }
      ]
    });
    expect(() => validateSpec(spec)).toThrow(/variants\.mapping must reference an object schema/);
  });

  it("rejects ids outside the Domain Registry range", () => {
    const spec = baseSpec();
    spec.capabilities[0].id = 0x0301;
    expect(() => validateSpec(spec)).toThrow(/Domain Registry/);
  });

  it("accepts a domain high byte declared by source registry entries", () => {
    const spec = baseSpec();
    spec.methods.push({
      ...spec.methods[0],
      id: 0x1701,
      name: "widget.getState",
      domain: "widget",
      bitOffset: 0,
      capabilities: [],
      events: ["widget.stateChanged"]
    });
    spec.events.push({
      ...spec.events[0],
      id: 0x1701,
      name: "widget.stateChanged",
      domain: "widget",
      bitOffset: 0,
      capabilities: []
    });

    expect(validateSpec(spec)).toContain("[OK] method_registry.yaml: 2 methods checked");
  });

  it("rejects reserved references", () => {
    const spec = baseSpec();
    spec.capabilities[0].status = "reserved";
    expect(() => validateSpec(spec)).toThrow(/reserved capability/);
  });

  it("rejects missing MVP items", () => {
    const spec = baseSpec();
    spec.mvpProfile.methods.push("missing.method");
    expect(() => validateSpec(spec)).toThrow(/missing method/);
  });

  it("rejects invalid legacy targets", () => {
    const spec = baseSpec();
    spec.legacyMappings[0].axtpMethodId = 0xffff;
    expect(() => validateSpec(spec)).toThrow(/target method does not exist/);
  });

  it("rejects a non-boolean nullable with AXTP-GEN-1004", () => {
    const spec = baseSpec();
    (spec.schemas[1].fields[0] as { nullable?: unknown }).nullable = "true";
    expect(() => validateSpec(spec)).toThrow(/nullable must be a boolean/);
    expect(throwCode(() => validateSpec(spec))).toBe("AXTP-GEN-1004");
  });

  it("rejects default: null without nullable: true with AXTP-GEN-1004", () => {
    const spec = baseSpec();
    spec.schemas[1].fields[0].default = null;
    expect(() => validateSpec(spec)).toThrow(/default: null must declare nullable: true/);
    expect(throwCode(() => validateSpec(spec))).toBe("AXTP-GEN-1004");
  });

  it("accepts default: null when nullable: true is declared", () => {
    const spec = baseSpec();
    spec.schemas[1].fields[0].default = null;
    spec.schemas[1].fields[0].nullable = true;
    expect(throwCode(() => validateSpec(spec))).toBeUndefined();
    expect(validateSpec(spec)).toContain("[OK] schema: 4 schemas checked");
  });

  it("warns when a TLV method reaches nullable fields across all traversal paths and stays silent for JSON-only methods", () => {
    const spec = baseSpec();
    spec.schemas.push(
      {
        name: "NullableReachabilityRequest",
        type: "object",
        fields: [
          { id: 1, name: "cycle", type: "SelfRefCycle", required: false, deprecated: false },
          {
            id: 2,
            name: "nested",
            type: "object",
            schema: "NestedSchema",
            required: false,
            deprecated: false
          },
          {
            id: 3,
            name: "typedItems",
            type: "array",
            array: { itemType: "ItemTypeSchema" },
            required: false,
            deprecated: false
          },
          {
            id: 4,
            name: "schemaItems",
            type: "array",
            array: { itemSchema: "ItemSchemaEntry" },
            required: false,
            deprecated: false
          },
          {
            id: 5,
            name: "kind",
            type: "enum",
            enum: ["alpha"],
            required: true,
            deprecated: false
          },
          {
            id: 6,
            name: "payload",
            type: "object",
            variants: { discriminator: "kind", mapping: { alpha: "VariantAlpha" } },
            required: false,
            deprecated: false
          }
        ]
      },
      {
        name: "SelfRefCycle",
        type: "object",
        fields: [
          { id: 1, name: "child", type: "SelfRefCycle", required: false, deprecated: false },
          { id: 2, name: "note", type: "string", required: false, nullable: true, deprecated: false }
        ]
      },
      {
        name: "NestedSchema",
        type: "object",
        fields: [
          {
            id: 1,
            name: "label",
            type: "string",
            required: false,
            nullable: true,
            deprecated: false
          }
        ]
      },
      {
        name: "ItemTypeSchema",
        type: "object",
        fields: [
          { id: 1, name: "tag", type: "string", required: false, nullable: true, deprecated: false }
        ]
      },
      {
        name: "ItemSchemaEntry",
        type: "object",
        fields: [
          {
            id: 1,
            name: "detail",
            type: "string",
            required: false,
            nullable: true,
            deprecated: false
          }
        ]
      },
      {
        name: "VariantAlpha",
        type: "object",
        fields: [
          {
            id: 1,
            name: "extra",
            type: "string",
            required: false,
            nullable: true,
            deprecated: false
          }
        ]
      },
      {
        name: "NullableResponseOnly",
        type: "object",
        fields: [
          {
            id: 1,
            name: "reason",
            type: "string",
            required: false,
            nullable: true,
            deprecated: false
          }
        ]
      }
    );
    const originalRequestSchema = spec.methods[0].requestSchema;
    const originalResponseSchema = spec.methods[0].responseSchema;
    const expectedRequestWarn =
      "[WARN] audio.setAlgorithmConfig: declares TLV encoding while referencing nullable field(s) (ItemSchemaEntry.detail, ItemTypeSchema.tag, NestedSchema.label, SelfRefCycle.note, VariantAlpha.extra); AXTP v1 TLV has no null sentinel and omits null fields";

    // Covers binary_tlv (from baseSpec) and tlv encodings via requestSchema.
    spec.methods[0].requestSchema = "NullableReachabilityRequest";
    expect(validateSpec(spec)).toContain(expectedRequestWarn);

    spec.methods[0].recommendedEncoding = ["json", "tlv"];
    expect(validateSpec(spec)).toContain(expectedRequestWarn);

    // Covers responseSchema traversal when requestSchema has no nullable fields.
    spec.methods[0].requestSchema = originalRequestSchema;
    spec.methods[0].responseSchema = "NullableResponseOnly";
    expect(validateSpec(spec)).toContain(
      "[WARN] audio.setAlgorithmConfig: declares TLV encoding while referencing nullable field(s) (NullableResponseOnly.reason); AXTP v1 TLV has no null sentinel and omits null fields"
    );

    // Stays silent for a TLV method whose request and response contain no nullable fields.
    spec.methods[0].responseSchema = originalResponseSchema;
    expect(
      validateSpec(spec).some((line) => line.startsWith("[WARN] audio.setAlgorithmConfig:"))
    ).toBe(false);

    // Stays silent for JSON-only methods even when referencing nullable fields.
    spec.methods[0].requestSchema = "NullableReachabilityRequest";
    spec.methods[0].recommendedEncoding = ["json"];
    expect(
      validateSpec(spec).some((line) => line.startsWith("[WARN] audio.setAlgorithmConfig:"))
    ).toBe(false);
  });
});

describe("loader", () => {
  it("reports YAML parse failures", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-gen-invalid-"));
    try {
      await writeFile(path.join(dir, "generator.yaml"), "generator: [");
      await expect(loadSpec(dir)).rejects.toThrow(/Flow sequence|parse/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves nullable: true, collapses nullable: false to undefined, and rejects non-boolean values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-gen-nullable-"));
    try {
      await writeProbeSpec(
        dir,
        `schemas:
  NullableProbe:
    type: object
    fields:
      - id: 0x01
        name: note
        type: string
        required: false
        nullable: true
      - id: 0x02
        name: flag
        type: bool
        required: false
        nullable: false
`
      );
      const spec = await loadSpec(dir);
      const schema = spec.schemas.find((item) => item.name === "NullableProbe")!;
      expect(schema.fields.find((field) => field.name === "note")?.nullable).toBe(true);
      expect(schema.fields.find((field) => field.name === "flag")?.nullable).toBeUndefined();

      await writeProbeSpec(
        dir,
        `schemas:
  NullableProbe:
    type: object
    fields:
      - id: 0x01
        name: note
        type: string
        required: false
        nullable: "true"
`
      );
      const err = await rejectionError(loadSpec(dir));
      expect(err).toBeInstanceOf(GeneratorError);
      expect((err as GeneratorError).code).toBe("AXTP-GEN-1001");
      expect((err as GeneratorError).message).toContain("field nullable must be a boolean");
      expect((err as GeneratorError).entry).toBe("NullableProbe");
      expect((err as GeneratorError).field).toBe("note.nullable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("sourceLoader", () => {
  it("preserves nullable: true, collapses nullable: false to undefined, and rejects non-boolean values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-src-nullable-"));
    try {
      await writeProbeSpec(
        dir,
        "schemas: {}\n",
        `domain: probe
schemas:
  DomainNullableProbe:
    kind: object
    fields:
      - id: 0x01
        name: note
        type: string
        required: false
        nullable: true
      - id: 0x02
        name: flag
        type: bool
        required: false
        nullable: false
`
      );
      const spec = await loadProtocolSources(dir);
      const schema = spec.schemas.find((item) => item.name === "DomainNullableProbe")!;
      expect(schema.fields.find((field) => field.name === "note")?.nullable).toBe(true);
      expect(schema.fields.find((field) => field.name === "flag")?.nullable).toBeUndefined();

      const badDir = path.join(dir, "bad");
      await writeProbeSpec(
        badDir,
        "schemas: {}\n",
        `domain: probe
schemas:
  DomainNullableProbe:
    kind: object
    fields:
      - id: 0x01
        name: note
        type: string
        required: false
        nullable: "true"
`
      );
      const err = await rejectionError(loadProtocolSources(badDir));
      expect(err).toBeInstanceOf(GeneratorError);
      expect((err as GeneratorError).code).toBe("AXTP-GEN-1001");
      expect((err as GeneratorError).message).toContain("field nullable must be a boolean");
      expect((err as GeneratorError).entry).toBe("DomainNullableProbe");
      expect((err as GeneratorError).field).toBe("note.nullable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("emitTsFiles", () => {
  it("renders nullable fields as <base> | null for scalars, refs, arrays and variants", async () => {
    const spec = baseSpec();
    spec.schemas.push({
      name: "NullableShowcase",
      type: "object",
      fields: [
        {
          id: 1,
          name: "optionalScalar",
          type: "string",
          required: false,
          nullable: true,
          deprecated: false
        },
        {
          id: 2,
          name: "requiredScalar",
          type: "uint32",
          required: true,
          nullable: true,
          deprecated: false
        },
        {
          id: 3,
          name: "explicitFalse",
          type: "bool",
          required: false,
          nullable: false,
          deprecated: false
        },
        { id: 4, name: "omittedNullable", type: "uint8", required: false, deprecated: false },
        {
          id: 5,
          name: "nullableRef",
          type: "AudioAlgorithmCapability",
          required: false,
          nullable: true,
          deprecated: false
        },
        {
          id: 6,
          name: "nullableArray",
          type: "array",
          required: false,
          nullable: true,
          deprecated: false,
          array: { itemType: "string" }
        },
        {
          id: 7,
          name: "nullableVariants",
          type: "object",
          required: false,
          nullable: true,
          deprecated: false,
          variants: {
            discriminator: "kind",
            mapping: {
              a: "AudioSetAlgorithmConfigRequest",
              b: "AudioSetAlgorithmConfigResponse"
            }
          }
        }
      ]
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-ts-nullable-"));
    try {
      await emitTsFiles(spec, dir);
      const schemas = await readFile(path.join(dir, "schemas_generated.ts"), "utf8");
      expect(schemas).toContain("optionalScalar?: string | null;");
      expect(schemas).toContain("requiredScalar: number | null;");
      expect(schemas).toContain("explicitFalse?: boolean;");
      expect(schemas).toContain("omittedNullable?: number;");
      expect(schemas).toContain("nullableRef?: AudioAlgorithmCapability | null;");
      expect(schemas).toContain("nullableArray?: string[] | null;");
      expect(schemas).toContain(
        "nullableVariants?: AudioSetAlgorithmConfigRequest | AudioSetAlgorithmConfigResponse | null;"
      );
      expect(schemas).not.toContain("| null | null");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("emitters", () => {
  it("generates stable output snapshots", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-gen-out-"));
    try {
      await mkdir(dir, { recursive: true });
      await emitAll(baseSpec(), dir);
      await expect(
        await readFile(path.join(dir, "cpp", "axtp_ids_generated.h"), "utf8")
      ).toMatchFileSnapshot("./__snapshots__/axtp_ids_generated.h");
      await expect(
        await readFile(path.join(dir, "docs", "method_registry.generated.md"), "utf8")
      ).toMatchFileSnapshot("./__snapshots__/method_registry.generated.md");
      await expect(
        await readFile(path.join(dir, "json", "method_registry.generated.json"), "utf8")
      ).toMatchFileSnapshot("./__snapshots__/method_registry.generated.json");
      await expect(
        await readFile(path.join(dir, "test_vectors", "manifest.json"), "utf8")
      ).toMatchFileSnapshot("./__snapshots__/manifest.json");
      expect(await readFile(path.join(dir, "test_vectors", "control_open.hex"), "utf8")).toContain(
        "415801010005"
      );
      expect(
        await readFile(path.join(dir, "test_vectors", "rpc_audio_set_algorithm_config.hex"), "utf8")
      ).toContain("0902");
      expect(
        await readFile(path.join(dir, "test_vectors", "stream_object_chunk.hex"), "utf8")
      ).toContain("00000009000000010000000000000001");
      await expect(
        await readFile(path.join(dir, "ts", "axtp_ids_generated.ts"), "utf8")
      ).toMatchFileSnapshot("./__snapshots__/axtp_ids_generated.ts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
