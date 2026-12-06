import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createMatcherRegistry,
  scan,
  scanRepository,
  type CandidateMatch,
  type Matcher,
} from "./index.js";

const demoApp = fileURLToPath(
  new URL("../../../fixtures/demo-app", import.meta.url),
);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("scan", () => {
  it("finds every planted call site with its capability hints", () => {
    const records = scan(demoApp, createMatcherRegistry(), "demo-project");

    expect(records.map(({ callSite }) => callSite.matcherSlug).sort()).toEqual([
      "cfg-litellm-yaml",
      "js-ai-sdk-generate-object",
      "js-ai-sdk-generate-text",
      "js-ai-sdk-stream-text",
      "py-anthropic-messages",
      "py-openai-chat-completions",
    ]);
    expect(
      records.some(({ callSite }) => callSite.path === "src/model-notes.ts"),
    ).toBe(false);
    expect(
      Object.fromEntries(
        records.map((record) => [
          record.callSite.matcherSlug,
          record.capabilityRequirements,
        ]),
      ),
    ).toEqual({
      "cfg-litellm-yaml": [],
      "js-ai-sdk-generate-object": ["structured_output"],
      "js-ai-sdk-generate-text": [],
      "js-ai-sdk-stream-text": [],
      "py-anthropic-messages": [],
      "py-openai-chat-completions": ["tools"],
    });
    expect(
      records.every(({ currentModel }) => currentModel === "acme/large-1"),
    ).toBe(true);

    const structured = records.find(
      ({ callSite }) => callSite.matcherSlug === "js-ai-sdk-generate-object",
    );
    const text = records.find(
      ({ callSite }) => callSite.matcherSlug === "js-ai-sdk-generate-text",
    );
    const tools = records.find(
      ({ callSite }) => callSite.matcherSlug === "py-openai-chat-completions",
    );
    expect(structured).toMatchObject({
      currentModel: "acme/large-1",
      capabilityRequirements: ["structured_output"],
      status: "pending",
    });
    expect(tools).toMatchObject({
      currentModel: "acme/large-1",
      capabilityRequirements: ["tools"],
      status: "pending",
    });
    expect(text?.callSite.line).toBe(4);
    expect(
      createMatcherRegistry()
        .getBySlug("js-ai-sdk-generate-text")!
        .match(
          'import { generateText } from "ai";\nexport async function summarize() { return generateText({ prompt, model: "acme/large-1", system: instructions }) }',
          "src/summarize.ts",
        )[0],
    ).toMatchObject({
      enclosingSymbolPath: "summarize",
      normalizedCallShape: {
        callee: "generateText",
        argumentKeys: ["model", "prompt", "system"],
        enclosing: "summarize",
      },
    });
  });

  it("keeps identity stable when a line is inserted above a call site", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "rightmodeler-scanner-identity-"),
    );
    temporaryDirectories.push(root);
    await cp(demoApp, root, { recursive: true });
    const registry = createMatcherRegistry();
    const before = scan(root, registry, "demo-project").find(
      ({ callSite }) => callSite.matcherSlug === "js-ai-sdk-generate-text",
    )!;
    const filePath = join(root, "src/summarize.ts");
    const content = await readFile(filePath, "utf8");
    await writeFile(filePath, `\n${content}`);
    const after = scan(root, registry, "demo-project").find(
      ({ callSite }) => callSite.matcherSlug === "js-ai-sdk-generate-text",
    )!;

    expect(after.callSite.line).toBe(before.callSite.line + 1);
    expect(after.stepId).toBe(before.stepId);
  });

  it("keeps identity stable across differently named roots", async () => {
    const parent = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-roots-"));
    temporaryDirectories.push(parent);
    const firstRoot = join(parent, "demo-app");
    const secondRoot = join(parent, "demo-app-clone");
    await Promise.all([
      cp(demoApp, firstRoot, { recursive: true }),
      cp(demoApp, secondRoot, { recursive: true }),
    ]);
    const registry = createMatcherRegistry();

    const firstIds = scan(firstRoot, registry, "same-project").map(
      ({ stepId }) => stepId,
    );
    const secondIds = scan(secondRoot, registry, "same-project").map(
      ({ stepId }) => stepId,
    );

    expect(secondIds).toEqual(firstIds);
  });

  it("does not read files outside the registered file patterns", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-filter-"));
    temporaryDirectories.push(root);
    const binaryPath = join(root, "artifact.bin");
    await writeFile(binaryPath, "unreadable");
    await chmod(binaryPath, 0o000);

    expect(scan(root, createMatcherRegistry(), "demo-project")).toEqual([]);
  });

  it("skips build output, virtual environments, vendored trees and the store", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-ignore-"));
    temporaryDirectories.push(root);
    const paths = [
      "src/app.ts",
      ".next/server/chunks/app.js",
      "vendor/sdk/index.js",
      "venv/lib/python3.12/site-packages/litellm/main.py",
      ".rightmodeler/config/models.json",
      "graphify-out/viewer.js",
    ];
    await Promise.all(
      paths.map((path) => mkdir(join(root, path, ".."), { recursive: true })),
    );
    await Promise.all([
      writeFile(
        join(root, "src/app.ts"),
        'import { generateText } from "ai";\ngenerateText({ model: "acme/large-1", prompt })',
      ),
      writeFile(
        join(root, ".next/server/chunks/app.js"),
        'import { generateText } from "ai";\ngenerateText({ model: "acme/large-1", prompt })',
      ),
      writeFile(
        join(root, "vendor/sdk/index.js"),
        'import { generateText } from "ai";\ngenerateText({ model: "acme/large-1", prompt })',
      ),
      writeFile(
        join(root, "venv/lib/python3.12/site-packages/litellm/main.py"),
        'import litellm\nlitellm.completion(model="acme/large-1", messages=[])',
      ),
      writeFile(
        join(root, ".rightmodeler/config/models.json"),
        '{"ai":{"primary":{"model":"acme/large-1"}}}',
      ),
      writeFile(
        join(root, "graphify-out/viewer.js"),
        'import { generateText } from "ai";\ngenerateText({ model: "acme/large-1", prompt })',
      ),
    ]);

    expect(
      scan(root, createMatcherRegistry(), "p").map(
        ({ callSite }) => callSite.path,
      ),
    ).toEqual(["src/app.ts"]);
  });

  it("keeps scanning when a matcher throws and reports the skipped file", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-skip-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "src"));
    await Promise.all([
      writeFile(
        join(root, "src/a.ts"),
        'import { generateText } from "ai";\nexplode();\ngenerateText({ model: "acme/large-1", prompt })',
      ),
      writeFile(
        join(root, "src/b.ts"),
        'import { generateText } from "ai";\ngenerateText({ model: "acme/large-1", prompt })',
      ),
    ]);
    const plugin: Matcher = {
      slug: "plugin-explode",
      description: "Exploding plugin",
      noiseTier: "normal",
      filePatterns: ["**/*.ts"],
      examples: ["pluginCall()"],
      match(content): CandidateMatch[] {
        if (content.includes("explode")) throw new Error("boom");
        if (content !== "pluginCall()") return [];
        return [
          {
            slug: this.slug,
            label: "plugin",
            snippet: content,
            enclosingSymbolPath: "<module>",
            normalizedCallShape: {
              callee: "pluginCall",
              argumentKeys: [],
              enclosing: "<module>",
            },
            needsTools: false,
            needsStructuredOutput: false,
            line: 1,
          },
        ];
      },
    };

    const result = scanRepository(root, createMatcherRegistry([plugin]), "p");

    expect(result.records.map(({ callSite }) => callSite.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(result.skipped).toEqual([
      {
        path: "src/a.ts",
        matcherSlug: "plugin-explode",
        reason: "boom",
      },
    ]);
  });

  it("masks each file once and hands the masked text to every matcher", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-mask-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/a.ts"),
      "// generateText(\nconst x = pluginCall();\n",
    );
    let suppliedMask: string | undefined;
    const plugin: Matcher = {
      slug: "plugin-mask",
      description: "Masked text plugin",
      noiseTier: "normal",
      filePatterns: ["**/*.ts"],
      examples: ["pluginCall()"],
      match(content, _path, searchable): CandidateMatch[] {
        suppliedMask = searchable;
        if (content !== "pluginCall()") return [];
        return [
          {
            slug: this.slug,
            label: "plugin",
            snippet: content,
            enclosingSymbolPath: "<module>",
            normalizedCallShape: {
              callee: "pluginCall",
              argumentKeys: [],
              enclosing: "<module>",
            },
            needsTools: false,
            needsStructuredOutput: false,
            line: 1,
          },
        ];
      },
    };

    scan(root, createMatcherRegistry([plugin]), "p");

    expect(suppliedMask).toBe("                \nconst x = pluginCall();\n");
  });

  async function scanSource(source: string) {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-ai-sdk-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.ts"), source);
    return scan(root, createMatcherRegistry(), "p");
  }

  it("records the literal telemetry functionId as the trace key", async () => {
    const records = await scanSource(
      [
        'import { generateText } from "ai";',
        "export async function summarize(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, telemetry: { functionId: "summarize" } });',
        "}",
        "export async function triage(prompt) {",
        "  return generateText({ model: \"acme/large-1\", prompt, experimental_telemetry: { metadata: { a: 1 }, functionId: 'triage' } });",
        "}",
      ].join("\n"),
    );

    expect(records.map(({ traceKey }) => traceKey)).toEqual([
      "summarize",
      "triage",
    ]);
  });

  it("records no trace key for a variable or template functionId", async () => {
    const records = await scanSource(
      [
        'import { generateText } from "ai";',
        "export async function summarize(prompt, name) {",
        '  return generateText({ model: "acme/large-1", prompt, telemetry: { functionId: name } });',
        "}",
        "export async function triage(prompt, kind) {",
        '  return generateText({ model: "acme/large-1", prompt, telemetry: { functionId: `triage-${kind}` } });',
        "}",
      ].join("\n"),
    );

    expect(records).toHaveLength(2);
    expect(records.map((record) => "traceKey" in record)).toEqual([
      false,
      false,
    ]);
  });

  it("flags a functionId the caller supplies and leaves a literal or a variable telemetry unflagged", async () => {
    const calls: [string, boolean][] = [
      ['telemetry: { functionId: "summarize" }', false],
      [
        "experimental_telemetry: { isEnabled: true, functionId: 'triage' }",
        false,
      ],
      ["telemetry: { functionId: `summarize` }", false],
      ["telemetry: { functionId: name }", true],
      ["telemetry: { functionId }", true],
      ["telemetry: { isEnabled: true, functionId, metadata: { a: 1 } }", true],
      ["telemetry: { functionId: `triage-${name}` }", true],
      [
        "experimental_telemetry: { metadata: { a: 1 }, functionId: ids.task }",
        true,
      ],
      ["telemetry: options", false],
      ["telemetry", false],
      ["telemetry: { metadata: { functionId: name } }", false],
      ["telemetry: { isEnabled: functionId }", false],
    ];
    const records = await scanSource(
      [
        'import { generateText } from "ai";',
        ...calls.map(
          ([telemetry], index) =>
            `export async function call${index}(prompt, name, ids, options, telemetry, functionId) {\n  return generateText({ model: "acme/large-1", prompt, ${telemetry} });\n}`,
        ),
      ].join("\n"),
    );

    expect(records).toHaveLength(calls.length);
    expect(records.map((record) => "traceKeyFromCaller" in record)).toEqual(
      calls.map(([, flagged]) => flagged),
    );
  });

  // A known limit: a functionId that starts with a literal is read as that literal, so the
  // call is a literal key site and never takes its functionId from the caller.
  it("reads a concatenated functionId as its leading literal and does not flag it", async () => {
    const [record, ...others] = await scanSource(
      [
        'import { generateText } from "ai";',
        "export async function call(prompt, name) {",
        '  return generateText({ model: "acme/large-1", prompt, telemetry: { functionId: "task-" + name } });',
        "}",
      ].join("\n"),
    );

    expect(others).toEqual([]);
    expect(record!.traceKey).toBe("task-");
    expect("traceKeyFromCaller" in record!).toBe(false);
  });

  it("adds the tool_choice requirement when a call sets a tool choice", async () => {
    const records = await scanSource(
      [
        'import { generateText, Output } from "ai";',
        "export async function pick(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, tools, toolChoice: "required" });',
        "}",
        "export async function extract(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, output: Output.object({ schema }), tools, toolChoice: { type: "tool", toolName: "a" } });',
        "}",
        "export async function plain(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, tools });',
        "}",
        "export async function answer(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, system: "Say toolChoice." });',
        "}",
      ].join("\n"),
    );
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-py-"));
    temporaryDirectories.push(root);
    await writeFile(
      join(root, "app.py"),
      [
        "from openai import OpenAI",
        "client = OpenAI()",
        "def route(messages):",
        '    return client.chat.completions.create(model="acme/large-1", messages=messages, tools=TOOLS, tool_choice="auto")',
        "def answer(messages):",
        '    return client.chat.completions.create(model="acme/large-1", messages=messages)',
      ].join("\n"),
    );
    const python = scan(root, createMatcherRegistry(), "p");

    expect(
      records.map(({ capabilityRequirements }) => capabilityRequirements),
    ).toEqual([
      ["tools", "tool_choice"],
      ["structured_output", "tools", "tool_choice"],
      ["tools"],
      [],
    ]);
    expect(
      python.map(({ capabilityRequirements }) => capabilityRequirements),
    ).toEqual([["tools", "tool_choice"], []]);
  });

  it("marks a structured output request as structured", async () => {
    const records = await scanSource(
      [
        'import { generateText, Output } from "ai";',
        "export async function extract(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, output: Output.object({ schema }) });',
        "}",
        "export async function answer(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, output: Output.text() });',
        "}",
      ].join("\n"),
    );

    expect(
      records.map(({ capabilityRequirements }) => capabilityRequirements),
    ).toEqual([["structured_output"], []]);
  });

  it("finds streamObject calls", async () => {
    const records = await scanSource(
      'import { streamObject } from "ai";\nstreamObject({ model: "acme/large-1", schema, prompt });\n',
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      callSite: { matcherSlug: "js-ai-sdk-stream-object", line: 2 },
      currentModel: "acme/large-1",
      capabilityRequirements: ["structured_output"],
    });
  });

  it("keeps same-shape calls that distinct functionIds tell apart and reports the rest", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-same-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/a.ts"),
      [
        'import { generateText } from "ai";',
        "export async function enrich(doc) {",
        "  return Promise.all([",
        '    generateText({ model, prompt: doc, telemetry: { functionId: "summary" } }),',
        '    generateText({ model, prompt: doc, telemetry: { functionId: "keywords" } }),',
        "  ]);",
        "}",
        "export async function retry(doc) {",
        "  try {",
        "    return await generateText({ model, prompt: doc });",
        "  } catch {",
        "    return generateText({ model, prompt: doc });",
        "  }",
        "}",
      ].join("\n"),
    );

    const result = scanRepository(root, createMatcherRegistry(), "p");

    expect(
      result.records.map(({ callSite, traceKey }) => [callSite.line, traceKey]),
    ).toEqual([
      [4, "summary"],
      [5, "keywords"],
      [10, undefined],
    ]);
    expect(new Set(result.records.map(({ stepId }) => stepId)).size).toBe(3);
    expect(
      result.collapsed.map(({ path, kept, dropped }) => [
        path,
        kept.line,
        dropped.map(({ line }) => line),
      ]),
    ).toEqual([["src/a.ts", 10, [12]]]);
  });

  it("finds a call with explicit type arguments under the stepId of the same call without them", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-generic-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "src"));
    const route = (typeArguments: string) =>
      [
        'import { streamText, tool } from "ai";',
        "type TOOLS = typeof tools;",
        "export async function POST(request: Request) {",
        `  const result = streamText${typeArguments}({`,
        '    model: "acme/large-1",',
        "    system,",
        "    messages,",
        "    tools,",
        '    telemetry: { functionId: "chat-agent" },',
        "  });",
        "  return result.toUIMessageStreamResponse();",
        "}",
      ].join("\n");
    await writeFile(join(root, "src/generic.ts"), route("<TOOLS, never>"));
    await writeFile(join(root, "src/plain.ts"), route(""));

    const { records } = scanRepository(root, createMatcherRegistry(), "p");
    expect(records.map(({ callSite }) => callSite.path)).toEqual([
      "src/generic.ts",
      "src/plain.ts",
    ]);
    const [generic, plain] = records;
    expect(generic).toMatchObject({
      callSite: { line: 4, matcherSlug: "js-ai-sdk-stream-text" },
      currentModel: "acme/large-1",
      traceKey: "chat-agent",
      capabilityRequirements: ["tools"],
    });
    // Identity hashes the path, so compare it with the path held fixed.
    await writeFile(join(root, "src/plain.ts"), route("<TOOLS, never>"));
    const regeneric = scanRepository(
      root,
      createMatcherRegistry(),
      "p",
    ).records.find(({ callSite }) => callSite.path === "src/plain.ts")!;
    expect(regeneric.stepId).toBe(plain!.stepId);
  });

  it("reports a collapsed group only for a matcher that reads a functionId", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-advise-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/a.ts"),
      [
        'import { generateText } from "ai";',
        "export async function retry(doc) {",
        "  try {",
        "    return await generateText({ model, prompt: doc });",
        "  } catch {",
        "    return generateText({ model, prompt: doc });",
        "  }",
        "}",
      ].join("\n"),
    );
    await writeFile(
      join(root, "src/graph.py"),
      [
        "def build_graph():",
        "    builder = StateGraph(AppState)",
        '    builder.add_node("classify", classify)',
        '    builder.add_node("lookup", lookup)',
        '    builder.add_node("answer", answer)',
        "    return builder.compile()",
      ].join("\n"),
    );

    const result = scanRepository(root, createMatcherRegistry(), "p");

    expect(
      result.records.map(({ callSite }) => [
        callSite.path,
        callSite.matcherSlug,
      ]),
    ).toEqual([
      ["src/a.ts", "js-ai-sdk-generate-text"],
      ["src/graph.py", "py-langgraph-node"],
    ]);
    expect(
      result.collapsed.map(({ path, kept, dropped }) => [
        path,
        kept.slug,
        kept.line,
        dropped.map(({ line }) => line),
      ]),
    ).toEqual([["src/a.ts", "js-ai-sdk-generate-text", 4, [6]]]);
  });

  it("does not treat tool definitions as call sites", async () => {
    const records = await scanSource(
      [
        'import { dynamicTool, generateText, tool } from "ai";',
        "export const weather = tool({ description: 'Weather', inputSchema, execute });",
        "export const lookup = dynamicTool({ description: 'Lookup', inputSchema, execute });",
        "export async function answer(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, tools: { weather, lookup } });',
        "}",
      ].join("\n"),
    );

    expect(
      records.map(({ callSite }) => [callSite.line, callSite.matcherSlug]),
    ).toEqual([[5, "js-ai-sdk-generate-text"]]);
  });

  it("names a keyed call site's family after its trace key", async () => {
    const records = await scanSource(
      [
        'import { generateText } from "ai";',
        "export async function summarize(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt, telemetry: { functionId: "summarize" } });',
        "}",
        "export async function triage(prompt) {",
        '  return generateText({ model: "acme/large-1", prompt });',
        "}",
      ].join("\n"),
    );

    expect(records.map(({ family, traceKey }) => [family, traceKey])).toEqual([
      ["summarize", "summarize"],
      ["js-ai-sdk-generate-text", undefined],
    ]);
  });

  describe("model ids passed through a wrapper", () => {
    // Pins what the scanner reads for model: NAME("x") and neighbouring forms, so a change
    // to these values is deliberate. A literal passed to any wrapper is read as the model id.
    const rows = [
      {
        form: "esm package import, slashless id",
        lines: [
          'import { openai } from "@ai-sdk/openai";',
          'export async function a(p) { return generateText({ model: openai("gpt-4o-mini"), prompt: p }); }',
        ],
        expected: "gpt-4o-mini",
      },
      {
        form: "commonjs require destructure",
        lines: [
          'const { openai } = require("@ai-sdk/openai");',
          'async function a(p) { return generateText({ model: openai("gpt-4o-mini"), prompt: p }); }',
        ],
        expected: "gpt-4o-mini",
      },
      {
        form: "default plus named import",
        lines: [
          'import sdk, { openai } from "@ai-sdk/openai";',
          'export async function a(p) { return generateText({ model: openai("gpt-4o-mini"), prompt: p }); }',
        ],
        expected: "gpt-4o-mini",
      },
      {
        form: "provider re-exported from an app alias path",
        lines: [
          'import { openai } from "@/lib/ai";',
          'export async function a(p) { return generateText({ model: openai("gpt-4o-mini"), prompt: p }); }',
        ],
        expected: "gpt-4o-mini",
      },
      {
        form: "provider re-exported from a relative path, digitless id",
        lines: [
          'import { mistral } from "./providers";',
          'export async function a(p) { return generateText({ model: mistral("mistral-large-latest"), prompt: p }); }',
        ],
        expected: "mistral-large-latest",
      },
      {
        form: "same-file helper forwarding a real id",
        lines: [
          'import { openai } from "@ai-sdk/openai";',
          "const model = (id) => openai(id);",
          'export async function a(p) { return generateText({ model: model("gpt-4o-mini"), prompt: p }); }',
        ],
        expected: "gpt-4o-mini",
      },
      {
        form: "app wrapper with a layer key (cross file)",
        lines: [
          'import { modelFor } from "@/lib/models";',
          'export async function a(p) { return generateText({ model: modelFor("router"), prompt: p }); }',
        ],
        expected: "router",
      },
      {
        form: "app wrapper with a layer key (same file)",
        lines: [
          "function modelFor(layer) { return TABLE[layer]; }",
          'export async function a(p) { return generateText({ model: modelFor("router"), prompt: p }); }',
        ],
        expected: "router",
      },
      {
        form: "wrapper with a non-literal argument",
        lines: [
          'import { modelFor } from "@/lib/models";',
          "export async function a(p, layer) { return generateText({ model: modelFor(layer), prompt: p }); }",
        ],
        expected: null,
      },
      {
        form: "lookup table member",
        lines: [
          'import { gateway } from "ai";',
          "export async function a(p, layer) { return generateText({ model: gateway(MODELS[layer]), prompt: p }); }",
        ],
        expected: null,
      },
    ];

    it.each(rows)("reads $form as $expected", async ({ lines, expected }) => {
      const records = await scanSource(
        ['import { generateText } from "ai";', ...lines].join("\n"),
      );

      expect(records).toHaveLength(1);
      expect(records[0]!.currentModel).toBe(expected);
    });

    it("reads the wrapper argument in Python too", async () => {
      const root = await mkdtemp(join(tmpdir(), "rightmodeler-scanner-py-"));
      temporaryDirectories.push(root);
      await writeFile(
        join(root, "app.py"),
        [
          "from openai import OpenAI",
          "def answer(client, messages):",
          '    return client.chat.completions.create(model=pick("router"), messages=messages)',
        ].join("\n"),
      );

      const records = scan(root, createMatcherRegistry(), "p");
      expect(records).toHaveLength(1);
      expect(records[0]!.currentModel).toBe("router");
    });
  });
});
