import { computeStepId } from "@rightmodeler/core";

// Builds one AI SDK source file from a seeded random subset of features, and knows which
// calls in it are model call sites. It is the oracle for the swarm test, so it derives the
// expected identity from its own model of the file, never from the scanner's helpers.
//
// Raw-text rules the scanner applies, which the generator respects on purpose: a
// `function`, `const` or `class` declaration names the enclosing symbol, so function bodies,
// comments and strings never contain one; and a comment inside an argument list hides the
// next argument key, so comments are only placed between statements.

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const FEATURES = [
  "generics",
  "callbacks",
  "wrappers",
  "tools",
  "lookalikes",
  "functionIds",
  "duplicateFunctionIds",
  "aliasedImports",
  "interpolation",
] as const;
// Drawn from a stream of their own, so every file the features above produce is unchanged.
const LATER_FEATURES = ["callerFunctionIds", "toolChoice"] as const;
type Feature = (typeof FEATURES)[number] | (typeof LATER_FEATURES)[number];

type Callee = "generateText" | "streamText" | "generateObject" | "streamObject";

const SLUGS: Record<Callee, string> = {
  generateText: "js-ai-sdk-generate-text",
  streamText: "js-ai-sdk-stream-text",
  generateObject: "js-ai-sdk-generate-object",
  streamObject: "js-ai-sdk-stream-object",
};

const ALIASES: Record<Callee, string> = {
  generateText: "askText",
  streamText: "askStream",
  generateObject: "askObject",
  streamObject: "askObjectStream",
};

// Balanced type arguments with parentheses, arrows, nesting and string literal types.
const GENERICS = [
  "<TOOLS, never>",
  "<typeof tools>",
  "<(input: string) => Promise<void>>",
  "<{ answer: string; score: number }>",
  "<Array<Map<string, Set<number>>>>",
  '<Record<"a" | "b", (x: number) => string[]>>',
  "<[string, number], Partial<{ k: T[] }>>",
];

const LAYERS = ["router", "enricher", "agent", "vision"];
const MODEL_IDS = ["acme/large-1", "acme/small-2"];

type ModelForm =
  | { kind: "literal"; id: string }
  | { kind: "lookup"; key: string }
  | { kind: "layer"; key: string }
  | { kind: "variable" };

type Telemetry =
  | { kind: "none" }
  | { kind: "literal"; id: string; experimental: boolean }
  | { kind: "variable" }
  | {
      kind: "caller";
      form: "member" | "shorthand" | "template";
      experimental: boolean;
    }
  | { kind: "object" };

type Placement =
  "statement" | "callback" | "nested" | "interpolation" | "aliased";

interface SwarmCall {
  id: number;
  callee: Callee;
  generic?: string;
  model: ModelForm;
  keys: string[];
  order: number[];
  telemetry: Telemetry;
  toolChoice?: "toolChoice" | "tool_choice";
  placement: Placement;
  multiline: boolean;
  templatePrompt: boolean;
}

type Statement =
  { kind: "call"; call: SwarmCall } | { kind: "lookalike"; variant: number };

type ModuleItem =
  | { kind: "function"; name: string; statements: Statement[] }
  | { kind: "tool"; name: string; dynamic: boolean; generic: boolean };

export interface SwarmFile {
  seed: number;
  features: Record<Feature, boolean>;
  items: ModuleItem[];
}

export interface RenderedCall {
  call: SwarmCall;
  enclosing: string;
  line: number;
  found: boolean;
}

export interface RenderedFile {
  source: string;
  calls: RenderedCall[];
  toolLines: number[];
  lookalikeLines: number[];
}

export interface RenderEdits {
  // Seed for inserting blank lines and comments between statements and blank lines
  // between arguments.
  noise?: number;
  stripGenerics?: boolean;
  renameKeys?: boolean;
}

export function generateSwarmFile(seed: number): SwarmFile {
  const random = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T =>
    values[Math.floor(random() * values.length)]!;
  const later = mulberry32(seed ^ 0x5bd1e995);
  const pickLater = <T>(values: readonly T[]): T =>
    values[Math.floor(later() * values.length)]!;
  const features = Object.fromEntries([
    ...FEATURES.map((feature) => [feature, random() < 0.5]),
    ...LATER_FEATURES.map((feature) => [feature, later() < 0.5]),
  ]) as Record<Feature, boolean>;
  const functionIds = features.duplicateFunctionIds
    ? ["shared-task", "other-task"]
    : undefined;
  let nextId = 0;
  const items: ModuleItem[] = [];
  const functionCount = 1 + Math.floor(random() * 3);
  for (let index = 0; index < functionCount; index += 1) {
    const statements: Statement[] = [];
    const callCount = 1 + Math.floor(random() * 5);
    for (let callIndex = 0; callIndex < callCount; callIndex += 1) {
      const id = nextId;
      nextId += 1;
      const callee = pick<Callee>([
        "generateText",
        "generateText",
        "streamText",
        "generateObject",
        "streamObject",
      ]);
      const keys =
        callee === "generateText" || callee === "streamText"
          ? pick([
              ["prompt"],
              ["system", "prompt"],
              ["messages", "tools"],
              ["prompt", "output"],
            ])
          : pick([
              ["schema", "prompt"],
              ["schema", "messages"],
            ]);
      const model: ModelForm = features.wrappers
        ? pick<ModelForm>([
            { kind: "literal", id: pick(MODEL_IDS) },
            { kind: "lookup", key: pick(LAYERS) },
            { kind: "layer", key: pick(LAYERS) },
            { kind: "variable" },
          ])
        : random() < 0.7
          ? { kind: "literal", id: pick(MODEL_IDS) }
          : { kind: "variable" };
      let telemetry: Telemetry = { kind: "none" };
      if (features.functionIds) {
        const roll = random();
        if (roll < 0.6) {
          telemetry = {
            kind: "literal",
            id: functionIds === undefined ? `task-${id}` : pick(functionIds),
            experimental: random() < 0.25,
          };
        } else if (roll < 0.75) {
          telemetry = { kind: "variable" };
        }
      }
      let placement: Placement = "statement";
      if (features.callbacks && random() < 0.5) {
        placement = random() < 0.5 ? "callback" : "nested";
      }
      if (features.aliasedImports && random() < 0.2) placement = "aliased";
      if (features.interpolation && random() < 0.2) {
        placement = "interpolation";
      }
      const propertyCount =
        1 + keys.length + (telemetry.kind === "none" ? 0 : 1);
      const order = Array.from({ length: propertyCount }, (_, at) => at);
      for (let at = order.length - 1; at > 0; at -= 1) {
        const swap = Math.floor(random() * (at + 1));
        [order[at], order[swap]] = [order[swap]!, order[at]!];
      }
      let laterProperties = 0;
      if (
        features.callerFunctionIds &&
        telemetry.kind === "none" &&
        later() < 0.6
      ) {
        laterProperties += 1;
        // A telemetry object held in a variable names no functionId the scanner can see.
        telemetry =
          later() < 0.2
            ? { kind: "object" }
            : {
                kind: "caller",
                // A backtick inside a call in template interpolation would end the template.
                form:
                  placement === "interpolation"
                    ? pickLater<"member" | "shorthand">(["member", "shorthand"])
                    : pickLater<"member" | "shorthand" | "template">([
                        "member",
                        "shorthand",
                        "template",
                      ]),
                experimental: later() < 0.4,
              };
      }
      // The scanner reads a tool choice from the argument keys alone, so any call may set one.
      const toolChoice =
        features.toolChoice && later() < 0.5
          ? pickLater<"toolChoice" | "tool_choice">([
              "toolChoice",
              "tool_choice",
            ])
          : undefined;
      if (toolChoice !== undefined) laterProperties += 1;
      for (let extra = 0; extra < laterProperties; extra += 1) {
        order.splice(
          Math.floor(later() * (order.length + 1)),
          0,
          propertyCount + extra,
        );
      }
      const call: SwarmCall = {
        id,
        callee,
        model,
        keys,
        order,
        telemetry,
        ...(toolChoice === undefined ? {} : { toolChoice }),
        placement,
        multiline: random() < 0.5,
        templatePrompt: placement !== "interpolation" && random() < 0.3,
        ...(features.generics && random() < 0.5
          ? { generic: pick(GENERICS) }
          : {}),
      };
      statements.push({ kind: "call", call });
      if (features.lookalikes && random() < 0.4) {
        statements.push({
          kind: "lookalike",
          variant: Math.floor(random() * 5),
        });
      }
    }
    items.push({ kind: "function", name: `step${index}`, statements });
  }
  if (features.tools) {
    const toolCount = 1 + Math.floor(random() * 3);
    for (let index = 0; index < toolCount; index += 1) {
      const at = Math.floor(random() * (items.length + 1));
      items.splice(at, 0, {
        kind: "tool",
        name: `tool${index}`,
        dynamic: random() < 0.5,
        generic: features.generics && random() < 0.5,
      });
    }
  }
  return { seed, features, items };
}

// Marks a position in the source; removed before the text is returned.
const MARK = "⟦";
const MARK_END = "⟧";

function renamed(key: string, edits: RenderEdits): string {
  return edits.renameKeys === true ? `${key}2` : key;
}

function modelText(model: ModelForm, edits: RenderEdits): string {
  switch (model.kind) {
    case "literal":
      return `"${model.id}"`;
    case "lookup":
      return `modelFor("${renamed(model.key, edits)}")`;
    case "layer":
      return `modelFor(LAYER.${renamed(model.key, edits)})`;
    case "variable":
      return "chosenModel";
  }
}

function telemetryProperty(telemetry: Telemetry): string {
  if (telemetry.kind === "variable") {
    return "telemetry: { functionId: input.task }";
  }
  if (telemetry.kind === "object") return "telemetry: input.telemetry";
  if (telemetry.kind === "caller") {
    const property =
      telemetry.form === "shorthand"
        ? "functionId"
        : telemetry.form === "template"
          ? "functionId: `task-${input.task}`"
          : "functionId: input.task";
    return telemetry.experimental
      ? `experimental_telemetry: { isEnabled: true, ${property} }`
      : `telemetry: { ${property} }`;
  }
  if (telemetry.kind === "literal" && telemetry.experimental) {
    return `experimental_telemetry: { isEnabled: true, functionId: "${telemetry.id}" }`;
  }
  return `telemetry: { functionId: "${(telemetry as { id: string }).id}" }`;
}

function propertyText(key: string, call: SwarmCall): string {
  switch (key) {
    case "prompt":
      return call.templatePrompt
        ? "prompt: `Summarize: ${input.text}`"
        : "prompt: input.text";
    case "system":
      return "system: SYSTEM";
    case "messages":
      return "messages: input.messages";
    case "tools":
      return "tools: input.tools";
    case "output":
      return "output: Output.object({ schema: input.schema })";
    case "toolChoice":
      return 'toolChoice: "required"';
    case "tool_choice":
      return 'tool_choice: "auto"';
    default:
      return "schema: input.schema";
  }
}

function callText(
  call: SwarmCall,
  indent: string,
  edits: RenderEdits,
  noise: (() => number) | undefined,
): string {
  const properties = [
    `model: ${modelText(call.model, edits)}`,
    ...call.keys.map((key) => propertyText(key, call)),
    ...(call.telemetry.kind === "none"
      ? []
      : [telemetryProperty(call.telemetry)]),
    ...(call.toolChoice === undefined
      ? []
      : [propertyText(call.toolChoice, call)]),
  ];
  const ordered = call.order.map((at) => properties[at]!);
  const name =
    call.placement === "aliased" ? ALIASES[call.callee] : call.callee;
  const generic = edits.stripGenerics === true ? "" : (call.generic ?? "");
  const head = `${MARK}${call.id}${MARK_END}${name}${generic}({`;
  if (!call.multiline) return `${head} ${ordered.join(", ")} })`;
  const lines = ordered.map((property) => {
    const blank = noise !== undefined && noise() < 0.3 ? "\n" : "";
    return `${blank}${indent}  ${property},`;
  });
  return `${head}\n${lines.join("\n")}\n${indent}})`;
}

const LOOKALIKES = [
  (mark: string) =>
    `  // ${mark}generateText({ model: "acme/large-1", prompt: input.text })`,
  (mark: string) =>
    `  /* ${mark}streamText<TOOLS, never>({ model: modelFor("agent"), tools }) */`,
  (mark: string) => `  console.log("${mark}streamText(");`,
  (mark: string) =>
    `  console.log(\`${mark}generateText(\${input.items.length})\`);`,
  (mark: string) =>
    `  /*\n   * ${mark}generateObject({ schema, prompt: input.text })\n   */`,
];

function statementText(
  call: SwarmCall,
  edits: RenderEdits,
  noise: (() => number) | undefined,
): string {
  switch (call.placement) {
    case "callback":
      return [
        "  await Promise.all(",
        `    input.items.map(async (item) => ${callText(call, "    ", edits, noise)}),`,
        "  );",
      ].join("\n");
    case "nested":
      return [
        "  await Promise.all(",
        "    input.groups.map(async (group) => {",
        "      await Promise.all(",
        `        group.items.map(async (item) => { await ${callText(call, "        ", edits, noise)}; }),`,
        "      );",
        "    }),",
        "  );",
      ].join("\n");
    case "interpolation":
      // A call inside template-literal interpolation is a documented miss. The call is
      // kept on one line with no backtick in it, so the template stays one literal.
      return `  console.log(\`Result: \${(await ${callText({ ...call, multiline: false }, "  ", edits, undefined)}).text}\`);`;
    default:
      return `  await ${callText(call, "  ", edits, noise)};`;
  }
}

function toolText(
  item: Extract<ModuleItem, { kind: "tool" }>,
  edits: RenderEdits,
): string {
  const callee = item.dynamic ? "dynamicTool" : "tool";
  const generic =
    item.generic && edits.stripGenerics !== true
      ? "<{ id: string }, { found: boolean }>"
      : "";
  return [
    `export const ${item.name} = ${MARK}tool${MARK_END}${callee}${generic}({`,
    '  description: "Look up a record by id",',
    "  inputSchema: z.object({ id: z.string() }),",
    "  execute: async ({ id }) => ({ id, found: true }),",
    "});",
  ].join("\n");
}

export function renderSwarmFile(
  file: SwarmFile,
  edits: RenderEdits = {},
): RenderedFile {
  const noise = edits.noise === undefined ? undefined : mulberry32(edits.noise);
  const noiseLines = (indent: string): string[] => {
    if (noise === undefined) return [];
    const lines: string[] = [];
    while (noise() < 0.4) {
      lines.push(noise() < 0.5 ? "" : `${indent}// reviewed, keep as it is`);
    }
    return lines;
  };
  const { features } = file;
  const parts: string[] = [
    'import { dynamicTool, gateway, generateObject, generateText, Output, streamObject, streamText, tool } from "ai";',
  ];
  if (features.aliasedImports) {
    parts.push(
      'import { generateObject as askObject, generateText as askText, streamObject as askObjectStream, streamText as askStream } from "ai";',
    );
  }
  parts.push('import { z } from "zod";', "");
  parts.push('const SYSTEM = "You are a careful assistant.";');
  if (features.wrappers) {
    const keys = LAYERS.map((key) => renamed(key, edits));
    parts.push(
      `const MODELS = { ${keys.map((key) => `${key}: "acme/large-1"`).join(", ")} };`,
      `const LAYER = { ${keys.map((key) => `${key}: "${key}"`).join(", ")} };`,
      "",
      "function modelFor(layer) {",
      "  return gateway(MODELS[layer]);",
      "}",
    );
  }
  const enclosing = new Map<number, string>();
  for (const item of file.items) {
    parts.push("", ...noiseLines(""));
    if (item.kind === "tool") {
      parts.push(toolText(item, edits));
      continue;
    }
    parts.push(
      `export async function ${item.name}(input, chosenModel) {`,
      ...noiseLines("  "),
    );
    item.statements.forEach((statement, index) => {
      if (index > 0) parts.push(...noiseLines("  "));
      if (statement.kind === "lookalike") {
        parts.push(LOOKALIKES[statement.variant]!(`${MARK}look${MARK_END}`));
        return;
      }
      enclosing.set(statement.call.id, item.name);
      parts.push(statementText(statement.call, edits, noise));
    });
    parts.push("}");
  }
  const marked = `${parts.join("\n")}\n`;

  const calls = new Map<number, number>();
  const toolLines: number[] = [];
  const lookalikeLines: number[] = [];
  let source = "";
  let line = 1;
  for (let index = 0; index < marked.length; index += 1) {
    const character = marked[index]!;
    if (character === MARK) {
      const end = marked.indexOf(MARK_END, index);
      const label = marked.slice(index + 1, end);
      if (label === "tool") toolLines.push(line);
      else if (label === "look") lookalikeLines.push(line);
      else calls.set(Number(label), line);
      index = end;
      continue;
    }
    if (character === "\n") line += 1;
    source += character;
  }
  return {
    source,
    calls: file.items.flatMap((item) =>
      item.kind === "tool"
        ? []
        : item.statements.flatMap((statement) =>
            statement.kind === "call"
              ? [
                  {
                    call: statement.call,
                    enclosing: enclosing.get(statement.call.id)!,
                    line: calls.get(statement.call.id)!,
                    found:
                      statement.call.placement !== "interpolation" &&
                      statement.call.placement !== "aliased",
                  },
                ]
              : [],
          ),
    ),
    toolLines,
    lookalikeLines,
  };
}

export interface ExpectedRecord {
  callId: number;
  line: number;
  slug: string;
  stepId: string;
  currentModel: string | null;
  traceKey: string | null;
  family: string;
  capabilityRequirements: string[];
  traceKeyFromCaller: boolean;
}

export interface ExpectedScan {
  records: ExpectedRecord[];
  collapsed: { kept: number; dropped: number[] }[];
}

function argumentKeysOf(call: SwarmCall): string[] {
  const telemetry =
    call.telemetry.kind === "none"
      ? []
      : (call.telemetry.kind === "literal" ||
            call.telemetry.kind === "caller") &&
          call.telemetry.experimental
        ? ["experimental_telemetry"]
        : ["telemetry"];
  return [
    ...new Set([
      "model",
      ...call.keys,
      ...telemetry,
      ...(call.toolChoice === undefined ? [] : [call.toolChoice]),
    ]),
  ].sort();
}

export function shapeGroupKey(site: RenderedCall): string {
  return JSON.stringify([
    site.call.callee,
    argumentKeysOf(site.call),
    site.enclosing,
  ]);
}

function traceKeyOf(call: SwarmCall): string | undefined {
  return call.telemetry.kind === "literal" ? call.telemetry.id : undefined;
}

// Same-shape calls group on callee, argument keys and enclosing function. Calls without
// type arguments order first, in source order; the first keeps the plain stepId, a later
// call is kept when its literal functionId differs from every kept one, the rest collapse.
export function expectedScan(
  rendered: RenderedFile,
  { projectId, path }: { projectId: string; path: string },
  edits: RenderEdits = {},
): ExpectedScan {
  const groups = new Map<string, RenderedCall[]>();
  for (const site of rendered.calls) {
    if (!site.found) continue;
    const key = shapeGroupKey(site);
    groups.set(key, [...(groups.get(key) ?? []), site]);
  }
  const generic = (site: RenderedCall): boolean =>
    site.call.generic !== undefined && edits.stripGenerics !== true;
  const records: ExpectedRecord[] = [];
  const collapsed: ExpectedScan["collapsed"] = [];
  for (const group of groups.values()) {
    const ordered = [
      ...group.filter((site) => !generic(site)),
      ...group.filter(generic),
    ];
    const kept: RenderedCall[] = [];
    const dropped = new Map<RenderedCall, number[]>();
    for (const site of ordered) {
      const traceKey = traceKeyOf(site.call);
      const first = kept[0];
      const owner =
        first === undefined
          ? undefined
          : traceKey === undefined
            ? first
            : kept.find((other) => traceKeyOf(other.call) === traceKey);
      if (owner !== undefined) {
        dropped.set(owner, [...(dropped.get(owner) ?? []), site.line]);
        continue;
      }
      const model = site.call.model;
      const currentModel =
        model.kind === "literal"
          ? model.id
          : model.kind === "lookup"
            ? renamed(model.key, edits)
            : model.kind === "variable"
              ? "chosenModel"
              : null;
      const keys = argumentKeysOf(site.call);
      const requirements: string[] = [];
      if (
        site.call.callee === "generateObject" ||
        site.call.callee === "streamObject" ||
        keys.includes("output")
      ) {
        requirements.push("structured_output");
      }
      if (keys.includes("tools")) requirements.push("tools");
      if (keys.includes("toolChoice") || keys.includes("tool_choice")) {
        requirements.push("tool_choice");
      }
      records.push({
        callId: site.call.id,
        line: site.line,
        slug: SLUGS[site.call.callee],
        stepId: computeStepId({
          projectId,
          normalizedPath: path,
          enclosingSymbolPath: site.enclosing,
          normalizedCallShape: {
            callee: site.call.callee,
            argumentKeys: keys,
            enclosing: site.enclosing,
          },
          traceKey: first === undefined ? undefined : traceKey,
        }),
        currentModel,
        traceKey: traceKey ?? null,
        family: traceKey ?? SLUGS[site.call.callee],
        capabilityRequirements: requirements,
        // Only the kept call of a group reaches the record, so its own telemetry decides.
        traceKeyFromCaller:
          site.call.telemetry.kind === "variable" ||
          site.call.telemetry.kind === "caller",
      });
      kept.push(site);
    }
    for (const [owner, lines] of dropped) {
      collapsed.push({
        kept: owner.line,
        dropped: [...lines].sort((a, b) => a - b),
      });
    }
  }
  return {
    records: records.sort((a, b) => a.line - b.line),
    collapsed: collapsed.sort((a, b) => a.kept - b.kept),
  };
}
