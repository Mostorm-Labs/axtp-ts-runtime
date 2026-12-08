import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { emitProtocolDocs } from "./emitters/index.js";
import { GeneratorError } from "./errors.js";
import { buildProtocolDefinition } from "./protocolBuilder.js";
import { loadProtocolDocs, validateProtocolDocsConsistency } from "./protocolDocsValidator.js";
import { loadProtocolDefinition, loadProtocolDefinitionFromRaw } from "./protocolLoader.js";
import type { ProtocolModel } from "./protocolModel.js";
import { validateProtocolDefinition } from "./protocolValidator.js";
import { loadProtocolSources } from "./sourceLoader.js";
import { validateSpec } from "./validator.js";

const repoRoot = process.env.AXTP_SPEC_PATH ?? path.resolve("../../third_party/axtp-spec");

function cloneModel(model: ProtocolModel): ProtocolModel {
  return structuredClone(model);
}

// Runs `fn` and returns the caught error's GeneratorError code, or undefined
// when `fn` does not throw / the error carries no code.
function throwCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as GeneratorError).code;
  }
  return undefined;
}

// Markdown table cells escape pipes, so a nullable union renders as `A \| null`.
function escapedNullable(base: string): string {
  return `${base} \\| null`;
}

function launcherUpdatePolicyField(
  model: ProtocolModel,
  name: string
): { nullable?: boolean } | undefined {
  return model.schemas
    .find((schema) => schema.name === "LauncherUpdatePolicy")
    ?.fields.find((field) => field.name === name);
}

async function loadCurrentProtocol(): Promise<ProtocolModel> {
  return loadProtocolDefinition(repoRoot);
}

describe("protocol definition loader", () => {
  it("loads and validates the current protocol definition", async () => {
    const model = await loadCurrentProtocol();
    expect(model.protocol.name).toBe("AXTP");
    expect(validateProtocolDefinition(model)).toContain(
      `[OK] protocol/axtp.protocol.yaml: ${model.methods.length} methods checked`
    );
  });
});

describe("protocol source pipeline", () => {
  it("loads registry/domain sources and builds a valid protocol definition", async () => {
    const sources = await loadProtocolSources(repoRoot);
    expect(validateSpec(sources)).toContain(
      `[OK] method_registry.yaml: ${sources.methods.length} methods checked`
    );
    expect(
      sources.methods.find((method) => method.name === "audio.setAlgorithmConfig")?.requestSchema
    ).toBe("AudioSetAlgorithmConfigRequest");
    expect(
      sources.methods.find((method) => method.name === "audio.getAlgorithmCapabilities")
        ?.responseSchema
    ).toBe("AudioGetAlgorithmCapabilitiesResponse");
    const model = buildProtocolDefinition(sources);
    expect(
      model.methods.find((method) => method.name === "audio.getAlgorithmConfig")?.response.type
    ).toBe("AudioAlgorithmConfig");
    expect(
      model.methods.find((method) => method.name === "audio.resetAlgorithmConfig")?.response.type
    ).toBe("AudioSetAlgorithmConfigResponse");
    expect(validateProtocolDefinition(model)).toContain(
      `[OK] protocol/axtp.protocol.yaml: ${model.methods.length} methods checked`
    );
  });

  it("rejects deprecated top-level domain YAML sources", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-legacy-domains-"));
    try {
      await mkdir(path.join(dir, "domains", "stream"), { recursive: true });
      await writeFile(
        path.join(dir, "domains", "stream", "domain.yaml"),
        "domain: stream\n",
        "utf8"
      );
      await expect(loadProtocolSources(dir)).rejects.toThrow(/top-level domains\/ is deprecated/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol definition validator", () => {
  it("rejects duplicate method ids", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.methods.push({ ...model.methods[0], name: "device.duplicate" });
    expect(() => validateProtocolDefinition(model)).toThrow(/duplicate methodId/);
  });

  it("rejects duplicate event ids", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.events.push({ ...model.events[0], name: "display.duplicateChanged" });
    expect(() => validateProtocolDefinition(model)).toThrow(/duplicate eventId/);
  });

  it("accepts a declared retired method slot without letting live methods reuse its ID or bit", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const method = model.methods.find((entry) => entry.name === "audio.setAlgorithmConfig")!;
    const { methodId: id, domain, bitOffset } = method;
    model.retiredAllocations = [...(model.retiredAllocations ?? []), { kind: "method", id, domain, bitOffset }];
    expect(() => validateProtocolDefinition(model)).toThrow(/reused retired method ID/);
    method.methodId = Math.max(...model.methods.filter((entry) => entry.domain === domain).map((entry) => entry.methodId)) + 1;
    expect(() => validateProtocolDefinition(model)).toThrow(/duplicate method bitOffset/);
    method.bitOffset = Math.max(...model.methods.filter((entry) => entry.domain === domain).map((entry) => entry.bitOffset)) + 1;
    expect(validateProtocolDefinition(model)).toContain(
      `[OK] protocol/axtp.protocol.yaml: ${model.methods.length} methods checked`
    );
  });

  it("rejects non-contiguous method bitOffset values in the same domain", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const maxAudioBitOffset = Math.max(
      ...model.methods
        .filter((method) => method.domain === "audio")
        .map((method) => method.bitOffset)
    );
    model.methods.find((method) => method.name === "audio.resetAlgorithmConfig")!.bitOffset =
      maxAudioBitOffset + 2;
    expect(() => validateProtocolDefinition(model)).toThrow(/bitOffset must be contiguous from 0/);
  });

  it("rejects non-contiguous event bitOffset values in the same domain", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const maxAudioBitOffset = Math.max(
      ...model.events.filter((event) => event.domain === "audio").map((event) => event.bitOffset)
    );
    model.events.find((event) => event.name === "audio.algorithmConfigChanged")!.bitOffset =
      maxAudioBitOffset + 2;
    expect(() => validateProtocolDefinition(model)).toThrow(/bitOffset must be contiguous from 0/);
  });

  it("rejects legacy stream header fields", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.stream.header.fields = [
      { name: "streamId", type: "uint32" },
      { name: "seq", type: "uint32" },
      { name: "position", type: "uint32" },
      { name: "chunkLength", type: "uint16" },
      { name: "flags", type: "uint16" }
    ];
    expect(() => validateProtocolDefinition(model)).toThrow(
      /legacy field: seq|STREAM header must contain/
    );
  });

  it("rejects stream headers that do not match streamId, seqId and cursor", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.stream.header.fields[2].type = "uint32";
    expect(() => validateProtocolDefinition(model)).toThrow(
      /STREAM header must be streamId:uint32, seqId:uint32, cursor:uint64/
    );
  });

  it("rejects protocol IR that does not declare network byte order", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.wire.byteOrder = "little-endian";
    expect(() => validateProtocolDefinition(model)).toThrow(/byte order must be big-endian/);
  });

  it("rejects old capability method mask derivation names", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "CapabilitySupportedMethodsResponse",
      kind: "object",
      fields: [
        {
          fieldId: 0x01,
          name: "methodMasks",
          type: "bytes",
          required: true,
          derivedFrom: "methods.bitOffset"
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(/methods\[\]\.bitOffset/);
  });

  it("rejects non-Empty empty request or response types", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({ name: "AudioEmptyButNamedRequest", kind: "object", fields: [] });
    model.methods.find((method) => method.name === "audio.getAlgorithmConfig")!.request.type =
      "AudioEmptyButNamedRequest";
    expect(() => validateProtocolDefinition(model)).toThrow(/empty request must use Empty/);
  });

  it("rejects duplicate type field ids", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const response = model.schemas.find(
      (schema) => schema.name === "AudioSetAlgorithmConfigResponse"
    )!;
    response.fields[1].fieldId = response.fields[0].fieldId;
    expect(() => validateProtocolDefinition(model)).toThrow(/duplicate fieldId/);
  });

  it("accepts a valid variants binding on an object field", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a", "b"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: {
            discriminator: "kind",
            mapping: { a: "VariantCarrier", b: "VariantCarrier" }
          }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).not.toThrow();
  });

  it("rejects variants on a non-object carrier field", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "string",
          required: true,
          variants: { discriminator: "kind", mapping: { a: "VariantCarrier" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(/with variants must use type object/);
  });

  it("rejects a variants discriminator without a matching sibling field", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: { discriminator: "missing", mapping: { a: "VariantCarrier" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.discriminator must reference a sibling field/
    );
  });

  it("rejects a variants discriminator that is not a declared enum field", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: { discriminator: "kind", mapping: { a: "VariantCarrier" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.discriminator must reference an enum field with declared enum values/
    );
  });

  it("rejects a variants mapping key outside the declared enum values", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: {
            discriminator: "kind",
            mapping: { a: "VariantCarrier", c: "VariantCarrier" }
          }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.mapping key is not a declared enum value/
    );
  });

  it("rejects a variants mapping that does not cover all enum values", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a", "b"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: { discriminator: "kind", mapping: { a: "VariantCarrier" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.mapping must cover all enum values/
    );
  });

  it("rejects an uncovered enum value that collides with an Object prototype key", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        {
          fieldId: 0x01,
          name: "kind",
          type: "enum",
          required: true,
          enumValues: ["toString", "error"]
        },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: { discriminator: "kind", mapping: { error: "VariantCarrier" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.mapping must cover all enum values/
    );
  });

  it("rejects a variants mapping value without a registered schema", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: { discriminator: "kind", mapping: { a: "MissingVariantSchema" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.mapping references missing schema/
    );
  });

  it("rejects a variants mapping value that is not an object schema", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({ name: "NotAnObjectSchema", kind: "enum", fields: [] });
    model.schemas.push({
      name: "VariantCarrier",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "kind", type: "enum", required: true, enumValues: ["a"] },
        {
          fieldId: 0x02,
          name: "payload",
          type: "object",
          required: true,
          variants: { discriminator: "kind", mapping: { a: "NotAnObjectSchema" } }
        }
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /variants\.mapping references non-object schema/
    );
  });

  it("rejects error categories outside their code range", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.errors.find((error) => error.name === "FW_VERIFY_FAILED")!.category = "stream";
    expect(() => validateProtocolDefinition(model)).toThrow(/category must be firmware/);
  });

  it("rejects profile capabilities not defined by profile meta spec", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    (model.raw as any).profiles[0].requiredCapabilities = ["device.info"];
    expect(() => validateProtocolDefinition(model)).toThrow(/requiredCapabilities is not defined/);
  });

  it("rejects profile frame profiles not backed by transports", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.profiles
      .find((profile) => profile.name === "AXTP-MVP")!
      .frameProfiles.push("UNUSED_FRAME");
    model.frameProfiles.push({ name: "UNUSED_FRAME", l1: "STANDARD_L1", l2: "STANDARD_L2" });
    expect(() => validateProtocolDefinition(model)).toThrow(/not used by transportProfiles/);
  });

  it("rejects compact frame profiles in current protocol ir", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.frameProfiles.push({ name: "COMPACT_FRAME", l1: "COMPACT_L1", l2: "COMPACT_L2" });
    expect(() => validateProtocolDefinition(model)).toThrow(/COMPACT_FRAME/);
  });

  it("rejects invalid websocket unframed json transport capabilities", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const transport = model.transports.find((item) => item.name === "AXTP-WS-JSON")!;
    transport.supportsStream = true;
    expect(() => validateProtocolDefinition(model)).toThrow(/must not support CONTROL or STREAM/);
  });

  it("rejects hid-64 profile references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.profiles.find((profile) => profile.name === "AXTP-MVP-HID")!.transportProfiles = [
      "AXTP-HID-64"
    ];
    expect(() => validateProtocolDefinition(model)).toThrow(/AXTP-USB-HID/);
  });

  it("rejects missing method type references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const method = model.methods.find((item) => item.name === "audio.setAlgorithmConfig")!;
    method.request.type = "MissingRequest";
    expect(() => validateProtocolDefinition(model)).toThrow(/missing type: MissingRequest/);
  });

  it("rejects missing method error references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.methods
      .find((item) => item.name === "audio.setAlgorithmConfig")!
      .errors.push("MISSING_ERROR");
    expect(() => validateProtocolDefinition(model)).toThrow(/missing error: MISSING_ERROR/);
  });

  it("rejects missing method event references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.methods
      .find((item) => item.name === "audio.setAlgorithmConfig")!
      .events.push("audio.missingEvent");
    expect(() => validateProtocolDefinition(model)).toThrow(/missing event: audio.missingEvent/);
  });

  it("rejects missing profile method references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.profiles.find((item) => item.name === "AXTP-MVP")!.requiredMethods.push("missing.method");
    expect(() => validateProtocolDefinition(model)).toThrow(/missing method: missing.method/);
  });

  it("rejects missing profile event references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.profiles.find((item) => item.name === "AXTP-MVP")!.requiredEvents.push("missing.event");
    expect(() => validateProtocolDefinition(model)).toThrow(/missing event: missing.event/);
  });

  it("rejects missing profile error references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.profiles.find((item) => item.name === "AXTP-MVP")!.requiredErrors.push("MISSING_ERROR");
    expect(() => validateProtocolDefinition(model)).toThrow(/missing error: MISSING_ERROR/);
  });

  it("rejects missing profile transport references", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.profiles.find((item) => item.name === "AXTP-MVP")!.transportProfiles.push("AXTP-MISSING");
    expect(() => validateProtocolDefinition(model)).toThrow(/missing transport: AXTP-MISSING/);
  });

  it("rejects forbidden legacy protocol definition fields", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    (model.raw as any).methods[0].bitmapId = 1;
    expect(() => validateProtocolDefinition(model)).toThrow(
      /forbidden legacy Protocol Definition field: bitmapId/
    );

    const requestsModel = cloneModel(await loadCurrentProtocol());
    (requestsModel.raw as any).profiles[0].requests = ["legacy.request"];
    expect(() => validateProtocolDefinition(requestsModel)).toThrow(
      /forbidden legacy Protocol Definition field: requests/
    );

    const requiredRequestsModel = cloneModel(await loadCurrentProtocol());
    (requiredRequestsModel.raw as any).profiles[0].requiredRequests = ["legacy.request"];
    expect(() => validateProtocolDefinition(requiredRequestsModel)).toThrow(
      /forbidden legacy Protocol Definition field: requiredRequests/
    );
  });
});

describe("protocol docs consistency validator", () => {
  it("accepts the current protocol docs facts", async () => {
    const model = await loadCurrentProtocol();
    const docs = await loadProtocolDocs(repoRoot);
    expect(validateProtocolDocsConsistency(model, docs)).toContain(
      "[OK] specs: STREAM header facts checked"
    );
  });

  it("rejects missing stream header facts in docs", async () => {
    const model = await loadCurrentProtocol();
    const docs = await loadProtocolDocs(repoRoot);
    docs.streamSpec = docs.streamSpec.replace("cursor:uint64", "cursor:uint32");
    expect(() => validateProtocolDocsConsistency(model, docs)).toThrow(/cursor:uint64/);
  });

  it("rejects missing byte order facts in docs", async () => {
    const model = await loadCurrentProtocol();
    const docs = await loadProtocolDocs(repoRoot);
    docs.frameSpec = docs.frameSpec.replace(/Big-Endian/g, "Little-Endian");
    expect(() => validateProtocolDocsConsistency(model, docs)).toThrow(/Big-Endian/);
  });

  it("rejects yaml that disagrees with docs facts", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const docs = await loadProtocolDocs(repoRoot);
    model.stream.header.fields[1].name = "seq";
    expect(() => validateProtocolDocsConsistency(model, docs)).toThrow(
      /legacy field: seq|seqId:uint32/
    );
  });
});

describe("protocol definition emitters", () => {
  it("generates stable protocol snapshots", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-protocol-out-"));
    try {
      const model = await loadCurrentProtocol();
      await emitProtocolDocs(model, dir);
      const json = await readFile(path.join(dir, "protocol.json"), "utf8");
      const markdown = await readFile(path.join(dir, "protocol.md"), "utf8");
      expect(json).toContain('"byteOrder": "big-endian"');
      expect(json).toContain('"byteOrderAlias": "network"');
      expect(json).toContain('"supportsStream": false');
      expect(json).toContain('"supportsControl": false');
      expect(markdown).toContain("## Main Table of Contents");
      expect(markdown).toContain("## Protocol Framework");
      expect(markdown).toContain("Wire Byte Order");
      expect(markdown).toContain("big-endian / network");
      expect(markdown).toContain("## Supported Connection Profiles");
      expect(markdown).toContain("AXTP-USB-HID");
      expect(markdown).toContain("AXTP-TCP");
      expect(markdown).toContain("AXTP-WS-JSON");
      expect(markdown).toContain("AXTP-WS-CLOUD-REVERSE");
      expect(markdown).toContain("Logical Server sends Hello");
      expect(markdown).not.toContain("AXTP-HID-64");
      expect(markdown).not.toContain("Compact Header");
      expect(markdown).toContain("## audio Methods");
      expect(markdown).toContain("### audio.setAlgorithmConfig");
      expect(markdown).toContain("#### Request Fields");
      expect(markdown).toContain("#### Response Fields");
      expect(markdown).toContain("#### Payload Fields");
      expect(markdown).toContain("## Implemented Domains");
      expect(markdown).toContain("### Methods in this domain");
      expect(markdown).toContain("# Errors Reference");
      expect(markdown).toContain("# Profiles Reference");
      expect(markdown).not.toContain("## Frame Profiles");
      expect(markdown).not.toContain("## Transport Profiles");
      expect(markdown).toContain("## Payload Types");
      expect(markdown).not.toContain("## Control Rules");
      expect(markdown).not.toContain("## Stream Transfer Model");
      expect(markdown).not.toContain("## Types Reference");
      await expect(json).toMatchFileSnapshot("./__snapshots__/protocol.generated.json");
      await expect(markdown).toMatchFileSnapshot("./__snapshots__/protocol.generated.md");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol nullable fields", () => {
  it("loads nullable schedule/conditions via protocolLoader and keeps non-nullable fields undefined", async () => {
    const model = await loadCurrentProtocol();
    expect(launcherUpdatePolicyField(model, "schedule")?.nullable).toBe(true);
    expect(launcherUpdatePolicyField(model, "conditions")?.nullable).toBe(true);
    expect(launcherUpdatePolicyField(model, "updateMode")?.nullable).toBeUndefined();
    expect(launcherUpdatePolicyField(model, "channel")?.nullable).toBeUndefined();
  });

  it("collapses nullable: false to undefined and rejects non-boolean nullable in protocolLoader", async () => {
    const model = await loadCurrentProtocol();
    const rawFalse = structuredClone(model.raw as any) as any;
    const scheduleFalse = rawFalse.schemas.LauncherUpdatePolicy.fields.find(
      (field: any) => field.name === "schedule"
    );
    scheduleFalse.nullable = false;
    const rebuiltFalse = loadProtocolDefinitionFromRaw(model.specRoot, model.sourcePath, rawFalse);
    expect(launcherUpdatePolicyField(rebuiltFalse, "schedule")?.nullable).toBeUndefined();
    expect(launcherUpdatePolicyField(rebuiltFalse, "conditions")?.nullable).toBe(true);

    const rawInvalid = structuredClone(model.raw as any) as any;
    const scheduleInvalid = rawInvalid.schemas.LauncherUpdatePolicy.fields.find(
      (field: any) => field.name === "schedule"
    );
    scheduleInvalid.nullable = "true";
    let caught: unknown;
    try {
      loadProtocolDefinitionFromRaw(model.specRoot, model.sourcePath, rawInvalid);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GeneratorError);
    expect((caught as GeneratorError).code).toBe("AXTP-GEN-1001");
    expect((caught as GeneratorError).message).toContain("field nullable must be a boolean");
    expect((caught as GeneratorError).entry).toBe("LauncherUpdatePolicy");
    expect((caught as GeneratorError).field).toBe("schedule.nullable");
  });

  it("propagates nullable through protocolBuilder and collapses nullable: false to undefined", async () => {
    const sources = await loadProtocolSources(repoRoot);
    const sourceSchema = sources.schemas.find(
      (schema) => schema.name === "LauncherUpdatePolicy"
    )!;
    const sourceField = (name: string) =>
      sourceSchema.fields.find((field) => field.name === name)!;
    expect(sourceField("schedule").nullable).toBe(true);
    expect(sourceField("conditions").nullable).toBe(true);
    expect(sourceField("updateMode").nullable).toBeUndefined();
    expect(sourceField("channel").nullable).toBeUndefined();

    const cloned = structuredClone(sources);
    const clonedSchema = cloned.schemas.find(
      (schema) => schema.name === "LauncherUpdatePolicy"
    )!;
    clonedSchema.fields.find((field) => field.name === "schedule")!.nullable = false;
    const model = buildProtocolDefinition(cloned);
    expect(launcherUpdatePolicyField(model, "schedule")?.nullable).toBeUndefined();
    expect(launcherUpdatePolicyField(model, "conditions")?.nullable).toBe(true);
    expect(launcherUpdatePolicyField(model, "updateMode")?.nullable).toBeUndefined();
    expect(launcherUpdatePolicyField(model, "channel")?.nullable).toBeUndefined();
  });

  it("rejects a non-boolean nullable with AXTP-GEN-1004", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "NullableProbe",
      kind: "object",
      fields: [
        { fieldId: 0x01, name: "note", type: "string", required: false, nullable: "true" } as any
      ]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(/nullable must be a boolean/);
    expect(throwCode(() => validateProtocolDefinition(model))).toBe("AXTP-GEN-1004");
  });

  it("rejects default: null without nullable: true with AXTP-GEN-1004", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "NullableProbe",
      kind: "object",
      fields: [{ fieldId: 0x01, name: "note", type: "string", required: false, default: null }]
    });
    expect(() => validateProtocolDefinition(model)).toThrow(
      /default: null must declare nullable: true/
    );
    expect(throwCode(() => validateProtocolDefinition(model))).toBe("AXTP-GEN-1004");
  });

  it("accepts default: null when nullable: true is declared", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push({
      name: "NullableProbe",
      kind: "object",
      fields: [
        {
          fieldId: 0x01,
          name: "note",
          type: "string",
          required: false,
          nullable: true,
          default: null
        }
      ]
    });
    expect(throwCode(() => validateProtocolDefinition(model))).toBeUndefined();
  });

  it("warns when a TLV method reaches nullable fields across all traversal paths and stays silent for JSON-only methods", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    model.schemas.push(
      {
        name: "NullableReachabilityRequest",
        kind: "object",
        fields: [
          { fieldId: 0x01, name: "cycle", type: "SelfRefCycle", required: false },
          {
            fieldId: 0x02,
            name: "nested",
            type: "object",
            schema: "NestedSchema",
            required: false
          },
          {
            fieldId: 0x03,
            name: "typedItems",
            type: "array",
            array: { itemType: "ItemTypeSchema" },
            required: false
          },
          {
            fieldId: 0x04,
            name: "schemaItems",
            type: "array",
            array: { itemSchema: "ItemSchemaEntry" },
            required: false
          },
          {
            fieldId: 0x05,
            name: "kind",
            type: "enum",
            enumValues: ["alpha"],
            required: true
          },
          {
            fieldId: 0x06,
            name: "payload",
            type: "object",
            variants: { discriminator: "kind", mapping: { alpha: "VariantAlpha" } },
            required: false
          }
        ]
      },
      {
        name: "SelfRefCycle",
        kind: "object",
        fields: [
          { fieldId: 0x01, name: "child", type: "SelfRefCycle", required: false },
          { fieldId: 0x02, name: "note", type: "string", required: false, nullable: true }
        ]
      },
      {
        name: "NestedSchema",
        kind: "object",
        fields: [{ fieldId: 0x01, name: "label", type: "string", required: false, nullable: true }]
      },
      {
        name: "ItemTypeSchema",
        kind: "object",
        fields: [{ fieldId: 0x01, name: "tag", type: "string", required: false, nullable: true }]
      },
      {
        name: "ItemSchemaEntry",
        kind: "object",
        fields: [{ fieldId: 0x01, name: "detail", type: "string", required: false, nullable: true }]
      },
      {
        name: "VariantAlpha",
        kind: "object",
        fields: [{ fieldId: 0x01, name: "extra", type: "string", required: false, nullable: true }]
      },
      {
        name: "NullableResponseOnly",
        kind: "object",
        fields: [{ fieldId: 0x01, name: "reason", type: "string", required: false, nullable: true }]
      }
    );
    const method = model.methods.find((item) => item.name === "audio.setAlgorithmConfig")!;
    const originalRequestType = method.request.type;
    const originalResponseType = method.response.type;
    const expectedRequestWarn =
      "[WARN] audio.setAlgorithmConfig: declares TLV encoding while referencing nullable field(s) (ItemSchemaEntry.detail, ItemTypeSchema.tag, NestedSchema.label, SelfRefCycle.note, VariantAlpha.extra); AXTP v1 TLV has no null sentinel and omits null fields";

    // Covers both tlv and binary_tlv encodings via request.type.
    method.request.type = "NullableReachabilityRequest";
    method.encodings = ["tlv"];
    expect(validateProtocolDefinition(model)).toContain(expectedRequestWarn);

    method.encodings = ["json", "binary_tlv"];
    expect(validateProtocolDefinition(model)).toContain(expectedRequestWarn);

    // Covers response.type traversal when request.type has no nullable fields.
    method.request.type = originalRequestType;
    method.response.type = "NullableResponseOnly";
    method.encodings = ["json", "tlv"];
    expect(validateProtocolDefinition(model)).toContain(
      "[WARN] audio.setAlgorithmConfig: declares TLV encoding while referencing nullable field(s) (NullableResponseOnly.reason); AXTP v1 TLV has no null sentinel and omits null fields"
    );

    // Stays silent for a TLV method whose request and response contain no nullable fields.
    method.response.type = originalResponseType;
    expect(
      validateProtocolDefinition(model).some((line) =>
        line.startsWith("[WARN] audio.setAlgorithmConfig:")
      )
    ).toBe(false);

    // Stays silent for JSON-only methods even when referencing nullable fields.
    method.request.type = "NullableReachabilityRequest";
    method.encodings = ["json"];
    expect(
      validateProtocolDefinition(model).some((line) =>
        line.startsWith("[WARN] audio.setAlgorithmConfig:")
      )
    ).toBe(false);
  });

  it("emits nullable facts into protocol.json and protocol.md", async () => {
    const model = await loadCurrentProtocol();
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-nullable-docs-"));
    try {
      await emitProtocolDocs(model, dir);
      const json = await readFile(path.join(dir, "protocol.json"), "utf8");
      expect(json).toContain('"nullable": true');
      const markdown = await readFile(path.join(dir, "protocol.md"), "utf8");
      const sectionStart = markdown.indexOf("## LauncherUpdatePolicy");
      expect(sectionStart).toBeGreaterThanOrEqual(0);
      const nextHeading = markdown.indexOf("\n## ", sectionStart + 1);
      const policySection =
        nextHeading === -1 ? markdown.slice(sectionStart) : markdown.slice(sectionStart, nextHeading);
      expect(policySection).toMatch(
        /^\| \?schedule \| UpdateSchedule \\\| null \| 0x02 \| [^|\n]+ \| nullable \|/m
      );
      expect(policySection).toMatch(
        /^\| \?conditions \| UpdateConditions \\\| null \| 0x04 \| [^|\n]+ \| nullable \|/m
      );
      expect(policySection).toMatch(
        /^\| updateMode \| [^|\n]+ \| 0x01 \| [^|\n]+ \| None \|/m
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("renders array fields with nullable: true as Array<Item> | null", async () => {
    const model = cloneModel(await loadCurrentProtocol());
    const schema = model.schemas.find(
      (item) => item.name === "AudioAlgorithmConfigChangedEvent"
    )!;
    const field = schema.fields.find((item) => item.name === "changedFields")!;
    expect(field.array?.itemType).toBe("string");
    field.nullable = true;
    const dir = await mkdtemp(path.join(os.tmpdir(), "axtp-nullable-array-"));
    try {
      await emitProtocolDocs(model, dir);
      const markdown = await readFile(path.join(dir, "protocol.md"), "utf8");
      expect(markdown).toContain(escapedNullable("Array<String>"));
      expect(markdown).not.toContain("Array<String \\| null>");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
