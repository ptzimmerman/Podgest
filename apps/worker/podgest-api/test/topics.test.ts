import { describe, expect, it } from "vitest";
import { parseTopicExtraction } from "../src/topics";

describe("parseTopicExtraction", () => {
  it("accepts a bare JSON object", () => {
    const parsed = parseTopicExtraction(`{
      "topics": ["Fed policy"],
      "themes": ["macro"],
      "summary": "Hosts discussed rates.",
      "key_points": ["Cuts are priced in"],
      "sentiment": "mixed"
    }`);
    expect(parsed).toMatchObject({
      topics: ["Fed policy"],
      sentiment: "mixed",
    });
  });

  it("strips markdown fences", () => {
    const parsed = parseTopicExtraction("```json\n{\"topics\":[\"AI\"],\"themes\":[\"tech\"],\"summary\":\"A talk.\",\"key_points\":[\"GPUs\"],\"sentiment\":\"neutral\"}\n```");
    expect(parsed?.topics).toEqual(["AI"]);
  });

  it("returns null when required fields are missing so the caller can retry", () => {
    expect(parseTopicExtraction("{\"topics\":[]}")).toBeNull();
    expect(parseTopicExtraction("not json")).toBeNull();
    expect(parseTopicExtraction("{\"topics\":[\"AI\"],\"themes\":[\"t\"],\"summary\":\"\",\"key_points\":[],\"sentiment\":\"neutral\"}")).toBeNull();
  });
});
