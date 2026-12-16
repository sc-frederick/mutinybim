/**
 * @jest-environment node
 * @mutinybim-bare-kernel
 *
 * Exercise the real stdio transport and the WASM loader in Node outside Jest.
 */
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

describe("programmable discovery experiment", () => {
  const client = new Client({ name: "discovery-test", version: "1" });
  beforeAll(async () => {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(__dirname, "../bin/mutinybim-mcp.mjs"), "--stdio", "--read-only"],
      env: { MUTINYBIM_REFERENCE_INDEX: "programmable" },
    }));
  }, 60_000);
  afterAll(async () => { await client.close(); });

  async function reference(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await client.callTool({ name: "bim_script_reference", arguments: args });
    const content = response.content as Array<{ text: string }>;
    const text = content[0]!.text;
    return response.isError ? { refused: text } : JSON.parse(text);
  }

  it("offers a fixed guide and composes ranked search, signatures and example source", async () => {
    const guide = await reference({});
    expect(guide).toHaveProperty("discover");
    expect(JSON.stringify(guide).length).toBeLessThan(1200);
    expect(guide).not.toHaveProperty("examples");
    expect(await reference({ discover: String(guide.sample) })).toMatchObject({
      result: { hits: expect.arrayContaining([expect.objectContaining({ kind: "recipe" })]) },
    });
    expect(await reference({ discover: `kit => {
      const f = kit.functions.find(f => f.name === "ctx.edit");
      return [kit.topic(f.name).signature === f.signature, kit.example(kit.examples[0].name).length > 0, kit.recipes.length > 0];
    }` })).toEqual({ result: [true, true, true] });
    expect(await reference({ discover: 'kit => kit.declarations("routespec").includes("interface RouteSpec")' })).toEqual({ result: true });
    expect(await reference({ topic: "ctx.edit" })).toHaveProperty("signature");
  });

  it("rejects mixed selectors, oversized responses and runaway queries, then serves a fresh runtime", async () => {
    expect(await reference({ discover: "kit => 1", topic: "ctx.edit" })).toHaveProperty("refused");
    expect(await reference({ discover: "kit => 'x'.repeat(6001)" })).toEqual({ refused: expect.stringContaining("6000") });
    expect(await reference({ discover: "kit => { while (true) {} }" })).toHaveProperty("refused");
    expect(await reference({ discover: "kit => Array.from({length:17}, () => kit.example('missing'))" })).toHaveProperty("refused");
    expect(await reference({ discover: "kit => [typeof process, typeof fetch, typeof require, typeof kit.model]" }))
      .toEqual({ result: Array(4).fill("undefined") });
  });
});
