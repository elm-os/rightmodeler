// Writes lookup-table-app.jsonl, the reference cases for ../lookup-table-app, and prints how
// the corpus split divides them. Run from the repository root after building the harness:
//   node harness/fixtures/reference-cases/generate.mjs
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { minimumTrialsForFloor } from "../../packages/kernel/dist/index.js";
import {
  buildCorpus,
  openAiJsonlAdapter,
} from "../../packages/rightmodeler/dist/data/index.js";

const MODEL = "acme/large-1";
// The stub catalog lists two models cheaper than acme/large-1 (acme/small-1, acme/lite-1).
const CANDIDATES = 2;
const MARGIN = 5;
const TEXT_CASES = 84;
// The corpus seed the pipeline uses (CORPUS_SEED in packages/rightmodeler/src/pipeline.ts).
const CORPUS_SEED = 42;

const routes = [
  ["I was charged twice for my March invoice.", "billing"],
  ["My parcel has not moved since Tuesday.", "shipping"],
  ["I cannot reset my password from the login page.", "account"],
  ["Do you have a store in Lisbon?", "other"],
  ["Please update the card on file for my plan.", "billing"],
  ["The courier left my package at the wrong address.", "shipping"],
  ["How do I change the email on my profile?", "account"],
  ["What are your opening hours on holidays?", "other"],
];

const documents = [
  [
    "The city library extended its weekend hours after visits rose by a fifth over the spring.",
    "The city library opened longer on weekends because spring visits rose by a fifth.",
    "library, weekend hours, visits",
  ],
  [
    "A regional bakery moved to electric ovens and cut its gas use to zero within a year.",
    "A regional bakery switched to electric ovens and stopped using gas within a year.",
    "bakery, electric ovens, gas",
  ],
  [
    "The school board approved a later start time so students get more sleep before class.",
    "The school board moved the start time later to give students more sleep.",
    "school board, start time, sleep",
  ],
  [
    "A ferry operator added two evening crossings after commuters asked for later returns.",
    "A ferry operator added two evening crossings at commuters' request.",
    "ferry, evening crossings, commuters",
  ],
  [
    "The museum lent forty paintings to a touring show and will reopen the wing in June.",
    "The museum lent forty paintings to a touring show and reopens the wing in June.",
    "museum, paintings, touring show",
  ],
  [
    "Volunteers planted three hundred trees along the river path over two weekends.",
    "Volunteers planted three hundred riverside trees over two weekends.",
    "volunteers, trees, river path",
  ],
];

const agentQuestions = [
  ["Where is order ORD-104?", "Order ORD-104 shipped on Monday."],
  [
    "Can I return a jacket after 20 days?",
    "Yes, returns are open for 30 days.",
  ],
  ["Is order ORD-215 delayed?", "Order ORD-215 is on time."],
  ["Do you ship to Norway?", "Yes, we ship to Norway."],
];

const invoices = [
  [
    "Northwind Supplies, total 412.50 EUR",
    '{"vendor":"Northwind Supplies","total":412.5,"currency":"EUR"}',
  ],
  [
    "Contoso Paper, total 89.00 USD",
    '{"vendor":"Contoso Paper","total":89,"currency":"USD"}',
  ],
  [
    "Fabrikam Tools, total 1250.00 GBP",
    '{"vendor":"Fabrikam Tools","total":1250,"currency":"GBP"}',
  ],
  [
    "Tailspin Freight, total 64.20 EUR",
    '{"vendor":"Tailspin Freight","total":64.2,"currency":"EUR"}',
  ],
];

function tokens(text) {
  return Math.max(1, Math.ceil(text.length / 4));
}

function line(name, index, system, user, output) {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  return {
    name,
    case_id: `${name}-${String(index + 1).padStart(3, "0")}`,
    model: MODEL,
    messages,
    response: {
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: output },
          finish_reason: "stop",
        },
      ],
    },
    usage: {
      prompt_tokens: tokens(system) + tokens(user) + 8,
      completion_tokens: tokens(output),
    },
  };
}

const range = (count) => Array.from({ length: count }, (_, index) => index);

const records = [
  ...range(TEXT_CASES).map((index) => {
    const [message, route] = routes[index % routes.length];
    return line(
      "router",
      index,
      "Route the message to billing, shipping, account or other. Answer with the route only.",
      `Message ${index + 1}: ${message}`,
      route,
    );
  }),
  ...range(TEXT_CASES).map((index) => {
    const [doc, summary] = documents[index % documents.length];
    return line(
      "enrich-summary",
      index,
      "Summarize the document in one sentence.",
      `Document ${index + 1}: ${doc}`,
      summary,
    );
  }),
  ...range(TEXT_CASES).map((index) => {
    const [doc, , keywords] = documents[index % documents.length];
    return line(
      "enrich-keywords",
      index,
      "List three keywords for the document, separated by commas.",
      `Document ${index + 1}: ${doc}`,
      keywords,
    );
  }),
  ...agentQuestions.map(([question, answer], index) =>
    line(
      "chat-agent",
      index,
      "You are the support agent. Use the tools to look up orders.",
      question,
      answer,
    ),
  ),
  ...invoices.map(([invoice, fields], index) =>
    line(
      "extract-invoice",
      index,
      "Read the vendor, total and currency from this invoice.",
      `Invoice ${index + 1}: ${invoice}`,
      fields,
    ),
  ),
];

writeFileSync(
  fileURLToPath(new URL("./lookup-table-app.jsonl", import.meta.url)),
  `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
);

const corpus = buildCorpus(openAiJsonlAdapter.adapt(records), {
  seed: CORPUS_SEED,
});
const required = minimumTrialsForFloor(0.85, CANDIDATES) + MARGIN;
const textFamilies = new Set(["router", "enrich-summary", "enrich-keywords"]);
for (const family of new Set(records.map(({ name }) => name))) {
  const cases = corpus.cases.filter(({ content }) => content.family === family);
  const heldOut = cases.filter(({ split }) => split === "holdout").length;
  console.log(`${family}: ${cases.length} cases, ${heldOut} held out`);
  if (textFamilies.has(family) && heldOut < required) {
    throw new Error(
      `${family} has ${heldOut} held-out cases; it needs at least ${required}.`,
    );
  }
}
