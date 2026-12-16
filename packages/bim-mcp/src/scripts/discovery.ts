import { KIT_ENTRIES, KIT_EXAMPLES, allKitRecipes, kitDeclarations, referenceTopic, searchReference } from "@permitzip/bim-script";

export const discoveryGuide = {
  discover: "Pass discover alone as a synchronous JS arrow function of kit. Return JSON, max 6000 characters. Filter and combine lookups in one call.",
  kit: "kit.search(words) -> ranked hits (kind,name,summary); kit.topic(name) -> signature and sample; kit.example(name) -> complete source; kit.functions (name,summary,signature), kit.recipes, kit.examples are arrays; kit.declarations(term) -> TypeScript lines containing that literal, case insensitive.",
  sample: 'kit => ({hits: kit.search("wall"), signatures: kit.functions.filter(f => f.name.includes("wall")).slice(0,3).map(f => f.signature)})',
  workflow: "Copy the closest example. Use bim_check_output, then bim_run_script, inspect preview, apply only with approval.",
  other: "Direct search, topic, example, namespace, command, stage and script_id lookups still work.",
};

// Fresh WASM runtime per call. Only primitive strings cross the boundary.
// No model, file, saved script, network or module loader is provided to the guest.
export async function discover(source: string): Promise<string> {
  const { getQuickJS } = await import("quickjs-emscripten");
  const engine = await getQuickJS();
  const vm = engine.newContext();
  try {
    vm.runtime.setMemoryLimit(24 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    const deadline = performance.now() + 250;
    vm.runtime.setInterruptHandler(() => performance.now() > deadline);
    const refuse = (message: string) => ({ error: vm.newError(message) });
    let remaining = 16;
    let declarations: string[] | undefined;
    const read = vm.newFunction("read", (op, arg) => {
      if (--remaining < 0 || !op || !arg || vm.typeof(op) !== "string" || vm.typeof(arg) !== "string") {
        return refuse("Expected string arguments and at most 16 reads");
      }
      const name = vm.getString(arg);
      if (name.length > 200) return refuse("Lookup too long");
      switch (vm.getString(op)) {
        case "search": return vm.newString(JSON.stringify(searchReference(name).map(hit => ({
          kind: hit.kind, name: hit.name, summary: "summary" in hit ? hit.summary : hit.kind === "read" ? hit.label : hit.title,
        }))));
        case "topic": return vm.newString(JSON.stringify(referenceTopic(name) ?? null));
        case "example": return vm.newString(JSON.stringify(KIT_EXAMPLES.find(e => e.name === name)?.source ?? null));
        case "declarations": {
          const term = name.trim().toLowerCase();
          if (!term) return refuse("Supply a declaration name or keyword");
          declarations ??= kitDeclarations().split("\n");
          const matches = declarations.filter(line => line.toLowerCase().includes(term));
          return vm.newString(JSON.stringify(matches.join("\n")));
        }
        case "functions": return vm.newString(JSON.stringify(KIT_ENTRIES.map(({ name, summary, signature }) => ({ name, summary, signature }))));
        case "recipes": return vm.newString(JSON.stringify(allKitRecipes()));
        case "examples": return vm.newString(JSON.stringify(KIT_EXAMPLES.map(({ name, title, builds }) => ({ name, title, builds }))));
        default: return refuse("Unknown lookup");
      }
    });
    read.consume(handle => vm.setProp(vm.global, "read", handle));
    vm.newString(source).consume(handle => vm.setProp(vm.global, "query", handle));
    const result = vm.evalCode(`
      (() => {
        const get = (op, arg = "") => JSON.parse(read(op, arg));
        const kit = {
          search: q => get("search", q), topic: n => get("topic", n),
          example: n => get("example", n), declarations: term => get("declarations", term)
        };
        for (const key of ["functions", "recipes", "examples"]) {
          let rows;
          Object.defineProperty(kit, key, {get() { return rows ??= get(key); }});
        }
        const fn = Function('"use strict"; return (' + query + '\\n)');
        const value = fn()(kit);
        if (value === undefined || typeof value?.then === "function") return "";
        return JSON.stringify({result: value});
      })()
    `, "discover.js", { type: "global" });
    if (result.error) {
      result.error.dispose();
      throw new Error("Discovery failed. Use a synchronous kit => expression within 16 lookups and 250 ms.");
    }
    const output = result.value.consume(handle => vm.getString(handle));
    if (!output || output === "{}") throw new Error("Return a synchronous JSON value from kit => ...");
    if (output.length > 6000) throw new Error("Discovery exceeds 6000 characters. Select fewer fields or slice the result.");
    return output;
  } finally {
    vm.dispose();
  }
}
