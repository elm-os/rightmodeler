import { describe, expect, it } from "vitest";

import { callOpenParen, maskSource } from "./matchers/utils.js";

const closing: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

// Independent recursive-descent reference: a type argument list is `<` items `>`, an
// item is a nested list, a bracketed group, or any other character. `=>` is never a
// closer, and `;` ends the statement unless a bracket is open.
function reference(text: string): number | undefined {
  const fail = Symbol("fail");
  const skip = (index: number): number => {
    while (text[index] === " ") index += 1;
    return index;
  };
  // Returns the index after the construct that opens at `index`, or `fail`.
  const group = (index: number, inBracket: boolean): number | typeof fail => {
    const opener = text[index]!;
    const closer = opener === "<" ? ">" : closing[opener]!;
    const inside = inBracket || opener !== "<";
    let at = index + 1;
    while (at < text.length) {
      const character = text[at]!;
      const isCloser =
        character === ")" ||
        character === "]" ||
        character === "}" ||
        (character === ">" && text[at - 1] !== "=");
      if (isCloser) return character === closer ? at + 1 : fail;
      if ("<([{".includes(character)) {
        const next = group(at, inside);
        if (next === fail) return fail;
        at = next;
        continue;
      }
      if (character === ";" && !inside) return fail;
      at += 1;
    }
    return fail;
  };
  const start = skip(0);
  if (text[start] === "(") return start;
  if (text[start] !== "<") return undefined;
  const end = group(start, false);
  if (end === fail) return undefined;
  const open = skip(end);
  return text[open] === "(" ? open : undefined;
}

describe("callOpenParen", () => {
  it("exhaustive: terminates and agrees with the reference on every string of length 6 or less", () => {
    const alphabet = ["<", ">", "(", ")", "=", ",", "T", " "];
    let strings = [""];
    let checked = 0;
    const disagreements: unknown[] = [];
    for (let length = 0; length <= 6; length += 1) {
      for (const text of strings) {
        const actual = callOpenParen(text, 0);
        const expected = reference(text);
        if (actual !== expected) disagreements.push({ text, actual, expected });
        checked += 1;
      }
      strings = strings.flatMap((text) =>
        alphabet.map((character) => text + character),
      );
    }
    expect(disagreements).toEqual([]);
    expect(checked).toBe((8 ** 7 - 1) / 7);
  });

  it("exhaustive: accepts every type argument list from a small grammar to depth 3", () => {
    const forms = (inner: readonly string[]): string[] => [
      ...inner.map((type) => `Id<${type}>`),
      ...inner.map((type) => `(${type}) => ${type}`),
      ...inner.map((type) => `{k: ${type}}`),
      ...inner.map((type) => `${type}[]`),
      ...inner.flatMap((left) => inner.map((right) => `Id<${left}, ${right}>`)),
    ];
    let types = ["Id"];
    for (let depth = 1; depth <= 3; depth += 1) {
      types = [...new Set(["Id", ...forms(types)])];
    }
    expect(types.length).toBeGreaterThan(1000);
    for (const type of types) {
      const call = `streamText <${type}> ({ model })`;
      const masked = maskSource(call, "a.ts");
      expect([type, callOpenParen(masked, "streamText".length)]).toEqual([
        type,
        call.lastIndexOf("("),
      ]);
    }
  });

  it("reads string literal types as blank on masked text", () => {
    const call = 'streamText<"a)" | "<b">({ model })';
    expect(callOpenParen(maskSource(call, "a.ts"), "streamText".length)).toBe(
      call.indexOf("({"),
    );
  });

  it.each([
    ["a bracket mismatch", "<{k: T)>("],
    ["a square bracket mismatch", "<T[}>("],
    ["a statement end outside brackets", "<T; >("],
    ["no parenthesis after the type arguments", "<T>.x("],
    ["an unclosed list", "<Id<T>("],
  ])("returns undefined for %s", (_label, text) => {
    expect(callOpenParen(text, 0)).toBeUndefined();
  });

  it("allows a statement end inside braces", () => {
    expect(callOpenParen("<{a: T; b: U}>(", 0)).toBe(14);
  });

  it("gives up after 4,096 characters", () => {
    const inside = (length: number) => `<${"T".repeat(length)}>(`;
    expect(callOpenParen(inside(4094), 0)).toBe(4096);
    expect(callOpenParen(inside(4095), 0)).toBeUndefined();
  });
});
