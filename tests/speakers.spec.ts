import { expect, test } from "@playwright/test";
import { attribute, findSpeech, ServiceStopped } from "../desktop/speakers.ts";

// The speaker pass runs on the desktop (node), no page needed. A book once went on with Gemini out of credits:
// every failed batch was saved as "all narration", and the narrator read 3,500 paragraphs of everyone's lines.
const paras = ["Listen, Uncle Ned says, the river is higher.", "I look at the water.", "We should go, Aunt May says."];
const cast = [{ name: "Uncle Ned", voice: "" }, { name: "Aunt May", voice: "" }];
const opts = { title: "T", paras, from: 0, to: 3, cast };

test("speaker pass: a service that won't answer, or only garbage, stops it instead of reading it all as narration", async ({ }, info) => {
  test.skip(info.project.name !== "iphone", "node only; once is enough");
  const stopped = async () => { throw new ServiceStopped("credits depleted"); };
  await expect(findSpeech(stopped, opts)).rejects.toBeInstanceOf(ServiceStopped);
  await expect(findSpeech(async () => "> not json", opts)).rejects.toThrow(/no answer/);
  await expect(findSpeech(async () => { throw new Error("offline"); }, opts)).rejects.toThrow(/offline/);
  const quoted = { ...opts, paras: ["“Go,” Ned said.", "I went."], to: 2, known: new Map<string, string>() };
  await expect(attribute(stopped, quoted)).rejects.toBeInstanceOf(ServiceStopped);
  // one garbled reply about who says a quote is still worked around (the director's guess stands)
  await expect(attribute(async () => "> not json", quoted)).resolves.toBeInstanceOf(Map);
  // and a real answer still goes through
  const ok = await findSpeech(async () => JSON.stringify({ paragraphs: [
    { p: 0, why: "", spoken: true, speaker: "Uncle Ned", not_said: ["Uncle Ned says,"] },
    { p: 1, why: "", spoken: false, speaker: "", not_said: [] },
    { p: 2, why: "", spoken: true, speaker: "Aunt May", not_said: ["Aunt May says."] }] }), opts);
  expect([...ok.said.values()]).toEqual(["Uncle Ned", "Uncle Ned", "Aunt May"]);
});
