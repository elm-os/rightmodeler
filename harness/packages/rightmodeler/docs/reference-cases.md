# Reference cases

rightmodeler validates a swap on recorded model calls: the prompts your app sent and the outputs you accepted. If your app does not record prompts and outputs, for example because telemetry runs with `recordInputs` and `recordOutputs` off, write reference cases instead: a file of inputs, the prompts your app builds from them, and the outputs you accepted for them. rightmodeler reads the file like any other trace file, replays each case on cheaper or newer candidate models, and has a judge grade every answer against the output you accepted.

A verdict on reference cases measures agreement with the outputs in that file, so it is only as good as the inputs you chose and the outputs you accepted.

## Write the cases

1. Give every model call a string-literal telemetry functionId: `telemetry: { functionId: "summarize" }` on AI SDK 7, `experimental_telemetry: { isEnabled: true, functionId: "summarize" }` before it. The scanner records it on the call site, and each case names the call site it belongs to by that functionId. A helper of yours that passes on a functionId from its caller is read another way: see [A helper that makes every model call](#a-helper-that-makes-every-model-call).
2. Choose test inputs you may use, run your own prompt builders on them, call the model the app uses today, and keep only the outputs you accept. The judge grades every candidate against these outputs, so an output you would not accept sets the wrong bar.
3. Write one line per case in the `openai-jsonl` shape that the OpenAI log reader reads, as described in [The case file](#the-case-file).
4. Write enough cases (see [How many cases](#how-many-cases)).
5. Run rightmodeler on the file:

   ```sh
   npx rightmodeler init --traces cases.jsonl --base-url https://provider.example/v1 --repo .
   ```

## The case file

Each line is one JSON object:

| Field                         | Value                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `name`                        | The call site's functionId. It names the family the case belongs to.                                                |
| `case_id`                     | A string that no other line uses. Lines that share a `case_id` are read as the steps of one run, in file order.     |
| `model`                       | The catalog id of the model the call used, as your provider's model list names it.                                  |
| `messages`                    | The messages as sent: the system message, then the user message. A system message becomes the case's system prompt. |
| `response.choices[0].message` | The output you accepted, as `{ "role": "assistant", "content": "..." }`.                                            |
| `usage.prompt_tokens`         | The input tokens the provider reported for the call.                                                                |
| `usage.completion_tokens`     | The output tokens the provider reported for the call.                                                               |

Token usage is required. The replay plan, the spend estimate and the current model's cost per case come from it, and rightmodeler never estimates it. A file without it is read through the `corpus` stage, and the run stops at `shortlist` with `active_corpus_usage_unavailable`.

One line, wrapped here for reading:

```json
{
  "name": "summarize",
  "case_id": "summarize-001",
  "model": "acme/large-1",
  "messages": [
    { "role": "system", "content": "Summarize the article in two sentences." },
    {
      "role": "user",
      "content": "Article 1: the library extended its weekend hours after visits rose 18 percent."
    }
  ],
  "response": {
    "choices": [
      {
        "index": 0,
        "message": {
          "role": "assistant",
          "content": "The library extended its weekend hours. Visits rose 18 percent this spring."
        },
        "finish_reason": "stop"
      }
    ]
  },
  "usage": { "prompt_tokens": 31, "completion_tokens": 14 }
}
```

In the file, each case is a single line.

## How many cases

The cases are split in two by a fixed hash: about half of all cases are held out, and candidates are screened on the rest. Each line counts as its own case, so a repeated input adds no new evidence: give every case its own input.

A candidate is recommended only when the statistical lower bound of its agreement on the held-out cases reaches the quality floor, adjusted for the number of candidates tried. At the default quality floor of 0.85, the table gives the smallest number of held-out cases that can clear it, and only when every one of them passes:

| Candidates tried | Held-out cases |
| ---------------- | -------------- |
| 1                | 22             |
| 3                | 33             |
| 6                | 40             |

The default shortlist tries up to 3 candidates. Because about half of the cases are held out, write at least twice the number in the table for each family, and more for a family where you expect a candidate to miss now and then: each failed held-out case raises the number needed.

## What replay runs

Replay sends each case as text. A call site that needs tools or structured output cannot be replayed: its cases are left out of the family's replay sample with a `family_cases_left_out` warning, and a family whose cases all come from such call sites abstains with `bound_call_sites_not_replayable` before any spend.

When a call does not name its model in the code, for example because it reads it from a lookup table, rightmodeler takes the model from the cases bound to that call site, when they all name the same one.

A string literal passed to your own helper is read as the model id: with `model: modelFor("router")`, the scanner reads `router` as the call's model. When the provider catalog does not list the model written at a call site, and every case of the family on that call site ran one model the catalog lists, that model is used as the current model, and the run warns with `scanned_model_not_in_catalog`:

```text
Family router: the model written at src/lib/router.ts:15 (router) is not in the provider catalog. The recorded cases ran acme/large-1, which is used as the current model. apply will not edit this call.
```

`apply` refuses to edit such a call with `model_outside_call`, because the value written there is not the model the cases ran; change the model where it is defined. This needs cases placed on the call, which its literal functionId does (step 1): a key such as `router` matches no model in the cases, so it cannot tie them to the call. When the cases on the call ran more than one model, or one the catalog does not list either, the family gets the warning `shortlist_current_model_absent` (`Family router: Current model is absent from the provider catalog: router`) and abstains with `provider_catalog_drift`. A key passed through a constant or a variable, as in `model: modelFor(LAYER.router)`, leaves the call's model unknown, so the model is taken from the cases as described above.

## A helper that makes every model call

An AI SDK call that takes its functionId from its caller serves every traced family that no literal functionId claims and whose cases reach that call or no call site at all. It takes its functionId from the caller when the value is a variable or a property (`telemetry: { functionId: options.name }`), the shorthand `{ functionId }`, or a template literal with a substitution, under `telemetry` or `experimental_telemetry`. Each such family gets a step of its own at that call, is replayed there on its own cases and gets its own verdict. A family whose cases matched no call site in the code is given that call too. `scan` still lists the call once.

Planning warns with `caller_key_binding`, once per such call, when the shortlist stage runs:

```text
src/lib/llm.ts:12 takes its functionId from the caller. Families enrich-keywords, enrich-summary, router are replayed on it by the functionId in their traces, not by a literal in the code. apply will not edit this call.
```

The report adds the section `Call sites that take their functionId from the caller`, with each call and its families, and each `estimate` entry for such a step names its `family` and `binding: caller_key`. A family that abstains at planning has no step on the call and is named in neither place.

`apply` never edits such a call, because a model change there applies to every family it serves. When the call writes the model itself as a literal, as in `model: gateway("acme/large-1")`, it refuses with `shared_call_site`:

```text
The call site src/lib/llm.ts:11 takes its functionId from the caller and serves 3 traced families (enrich-keywords, enrich-summary, router), so a model change there applies to all of them. rightmodeler does not edit it. Change the model there yourself when every family's verdict supports it, or give each family its own call.
```

Otherwise, for example when the model comes from the caller too (`model: gateway(options.model)`) or from a table, it refuses once for the call with `model_outside_call` (`The model for src/lib/llm.ts:12 is set outside the call (a lookup table, a helper or a variable), so rightmodeler cannot edit it. Change the model identifier where it is defined.`). Change the model where it is set.

Limits:

- When the app has two such calls and a family's cases reach both, the family is planned on both. Like a family on two call sites that share a literal functionId, it then needs confirmation. Without `--modeb-config` it ends `recommend (unconfirmed)` with the blocker `Sandbox confirmation cannot target a call site that takes its functionId from the caller. Give each call its own literal functionId to confirm this family.` With `--modeb-config` no family gets a step of its own at such a call, because a step map names scanned call sites only, so its families go back to `ambiguous_call_site_binding`.
- A family that shares the call with a family that has two or more call sites of its own, or with cases that have no `name`, keeps the outcome it would have without the helper, usually `ambiguous_call_site_binding`. Give every call through the helper a functionId, and every case a `name`.
- A functionId that starts with a literal, such as `"task-" + name`, is read as that literal (`task-`), so the call is not one that takes its functionId from its caller. Pass the whole functionId as one value.
- A telemetry object held in a variable (`telemetry: options`) and a template literal without a substitution are not read.
- A function of yours that makes the call through another SDK is one call site, and its families cannot be told apart: each abstains with `ambiguous_call_site_binding`. Give each family its own call site.

## What the scanner does not see

- A model call inside a template-literal interpolation (`${...}`).
- A call through an aliased import, such as `import { generateText as gen } from "ai"`.
- Files under these directory names: `.git`, `.next`, `.nuxt`, `.rightmodeler`, `.svelte-kit`, `.tox`, `.turbo`, `.venv`, `__pycache__`, `build`, `coverage`, `dist`, `graphify-out`, `node_modules`, `out`, `site-packages`, `target`, `vendor`, `venv`.

Two AI SDK calls with the same shape in one function, with no distinct literal functionId, are scanned as one call site, and the scan warns with `call_sites_collapsed`, naming the file and lines. Give each call its own literal functionId, and they become separate call sites.
