import OpenAI from "openai";

const client = new OpenAI();

// Every model call in the app goes through this helper.
export async function callModel(
  name: string,
  system: string,
  prompt: string,
): Promise<string> {
  const response = await client.chat.completions.create({
    model: "acme/large-1",
    messages: [
      { role: "system", content: system },
      { role: "user", content: prompt },
    ],
  });
  console.log(name, response.usage);
  return response.choices[0]?.message.content ?? "";
}
