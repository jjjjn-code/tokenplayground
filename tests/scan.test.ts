import { describe, expect, it } from "vitest";
import { applyPlan, readExisting } from "@/src/lib/figma/apply";
import { buildSpecs, hexToRgba, planSync } from "@/src/lib/figma/plan";
import { checkDrafts, draftsToTokens, partKey, scanComponent, summarise, withChoices, type Choices } from "@/src/lib/figma/scan";
import { donePreview, scanView, tokenMap } from "@/src/lib/figma/scan-view";
import { parseDtcg } from "@/src/lib/tokens";
import { applyScan, autoCategory, bindScan, guessStates, isStateProperty, publishScan, readComponentSet, suggestComponentName, whichIsDark, writeStates, type ComponentSetLike, type NodeLike, type PaintLike } from "@/src/lib/figma/scan-figma";
import { FakeFigma } from "./fake-figma";
import { codes, dummy } from "./helpers";

/** A Figma file with the dummy set synced into it, as the UAL UI Kit has its variables. */
async function file() {
  const fig = new FakeFigma();
  const { specs, skipped } = buildSpecs(dummy());
  await applyPlan(fig, planSync(specs, await readExisting(fig), skipped));
  return fig;
}

/** A paint bound to the variable with this Figma name, or a raw hex colour. */
function paint(fig: FakeFigma, value: string): PaintLike {
  if (value.startsWith("#")) {
    const { r, g, b, a } = hexToRgba(value)!;
    return { type: "SOLID", color: { r, g, b }, opacity: a };
  }
  const v = fig.byName(value);
  if (!v) throw new Error(`No variable ${value}`);
  return { type: "SOLID", color: { r: 0, g: 0, b: 0 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id: v.id } } };
}

let n = 0;
const node = (name: string, extra: Partial<NodeLike> = {}): NodeLike => ({ id: `N:${++n}`, name, type: "FRAME", ...extra });

type Parts = Record<string, { fill?: string; stroke?: string }>;

/** A component set; each variant has 1 layer per part, named after the part. */
function componentSet(fig: FakeFigma, name: string, variants: Record<string, Parts>, props?: Record<string, string[]>): ComponentSetLike {
  const children = Object.entries(variants).map(([vname, parts]) => {
    const variantProperties = Object.fromEntries(vname.split(", ").map((kv) => kv.split("=")));
    return node(vname, {
      type: "COMPONENT",
      variantProperties,
      children: Object.entries(parts).map(([layer, p]) =>
        node(layer, { fills: p.fill ? [paint(fig, p.fill)] : [], strokes: p.stroke ? [paint(fig, p.stroke)] : [] }),
      ),
    });
  });
  const defs: ComponentSetLike["componentPropertyDefinitions"] = {};
  for (const [k, opts] of Object.entries(props ?? { State: Object.keys(variants).map((v) => v.split("=")[1]) })) defs[k] = { type: "VARIANT", variantOptions: opts };
  return { id: `N:${++n}`, name, type: "COMPONENT_SET", children, componentPropertyDefinitions: defs };
}

const P = (s: string) => s; // primitives sit at the top of Colour primitives
const S = (s: string) => `Base/${s.split("-")[0].replace(/^./, (c) => c.toUpperCase())}/${s}`;

/** The control from the handoff, with the sample bindings. */
function control(fig: FakeFigma) {
  return componentSet(fig, "Control", {
    "State=Default": { surface: { fill: P("transparent") }, line: { stroke: S("line-default") }, content: { fill: S("content-default") } },
    "State=Hover": { surface: { fill: P("neutral-200") }, line: { stroke: S("line-default") }, content: { fill: S("content-default") } },
    "State=Pressed": { surface: { fill: P("neutral-600") }, line: { stroke: S("line-default") }, content: { fill: S("content-on-inverse") } },
    "State=Disabled": { surface: { fill: P("transparent") }, line: { stroke: S("line-disabled") }, content: { fill: P("neutral-400") } },
  });
}

const DARK: Choices = {
  "control-surface-hover": { dark: "neutral-600" },
  "control-surface-pressed": { dark: "neutral-200" },
  "control-content-disabled": { dark: "neutral-400" },
};

describe("component scan: reading", () => {
  it("reads every named layer in every variant, with the state from the State property", async () => {
    const fig = await file();
    const input = await readComponentSet(fig, control(fig));
    expect(input.variants.map((v) => v.state)).toEqual(["default", "hover", "pressed", "disabled"]);
    expect(input.paints).toHaveLength(12);
    expect(input.issues).toEqual([]);
    const r = scanComponent(input);
    expect(r.component).toBe("control");
    const hover = r.layers.filter((l) => l.paint.state === "hover");
    expect(hover.map((l) => [l.category, l.source.kind, l.sameInBoth])).toEqual([
      ["surface", "primitive", true],
      ["line", "semantic", false],
      ["content", "semantic", false],
    ]);
  });

  it("resolves a semantic binding to its primitive in light and dark", async () => {
    const fig = await file();
    const r = scanComponent(await readComponentSet(fig, control(fig)));
    const line = r.layers.find((l) => l.category === "line")!.source;
    expect(line).toMatchObject({ kind: "semantic", token: "line-default", light: { primitive: "neutral-700" }, dark: { primitive: "neutral-100" } });
  });

  it("stops when the State property is missing", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", { "Size=Small": { surface: { fill: P("neutral-200") } } }, { Size: ["Small"] });
    const r = scanComponent(await readComponentSet(fig, set));
    expect(r.status).toBe("blocked");
    expect(codes(r.issues)).toContain("scan.state");
  });
});

describe("component scan: drafting (the control)", async () => {
  const fig = await file();
  const set = control(fig);
  const input = await readComponentSet(fig, set);
  const r = scanComponent(input);
  const get = (name: string) => r.tokens.find((t) => t.name === name)!;

  it("drafts a full set: every part in every state, 3 parts x 4 states = 12 tokens (4 Dec)", () => {
    expect(r.status).toBe("draft");
    expect(r.tokens.map((t) => t.name)).toEqual([
      "control-surface-default",
      "control-surface-hover",
      "control-surface-pressed",
      "control-surface-disabled",
      "control-line-default",
      "control-line-hover",
      "control-line-pressed",
      "control-line-disabled",
      "control-content-default",
      "control-content-hover",
      "control-content-pressed",
      "control-content-disabled",
    ]);
  });

  it("names them for Figma without the component prefix, in Interactive / Control / [Category]", () => {
    expect(get("control-surface-hover")).toMatchObject({ figmaName: "surface-hover", figmaPath: "Interactive/Control/Surface/surface-hover" });
    expect(get("control-line-default").figmaPath).toBe("Interactive/Control/Line/line-default");
  });

  it("publishes only the -default tokens", () => {
    expect(r.tokens.filter((t) => t.published).map((t) => t.name)).toEqual(["control-surface-default", "control-line-default", "control-content-default"]);
  });

  it("points every token to a primitive, taking the primitive behind each semantic in each mode", () => {
    expect(get("control-line-default")).toMatchObject({ light: "neutral-700", dark: "neutral-100", needsDark: false, source: "From line-default" });
    expect(get("control-line-disabled")).toMatchObject({ light: "neutral-400", dark: "neutral-400" });
    expect(get("control-content-pressed")).toMatchObject({ light: "white", dark: "black", source: "From content-on-inverse" });
  });

  it("asks for a dark value when a part uses a primitive, but not for transparent", () => {
    expect(r.tokens.filter((t) => t.needsDark).map((t) => t.name)).toEqual(["control-surface-hover", "control-surface-pressed", "control-content-disabled"]);
    expect(get("control-surface-hover")).toMatchObject({ light: "neutral-200", dark: null });
    expect(get("control-surface-default")).toMatchObject({ light: "transparent", dark: "transparent", needsDark: false });
  });

  it("gives a state its own token even when it looks the same as Default, because a token names a need (4 Dec)", () => {
    expect(r.changes.some((c) => c.reused)).toBe(false);
    expect(r.changes).toHaveLength(12);
    expect(get("control-line-hover")).toMatchObject({ light: "neutral-700", dark: "neutral-100", source: "From line-default" });
    expect(get("control-surface-disabled")).toMatchObject({ light: "transparent", dark: "transparent" });
  });

  it("blocks Create until every dark value is chosen, then passes the token namer checks", () => {
    const before = checkDrafts(r, input.variables);
    expect(before.ok).toBe(false);
    expect(before.issues.filter((i) => i.code === "mode.missing").map((i) => i.token)).toEqual([
      "control-surface-hover",
      "control-surface-pressed",
      "control-content-disabled",
    ]);
    const after = checkDrafts(r, input.variables, DARK);
    expect(after.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(codes(after.issues)).toContain("component.no-role");
    expect(after.issues.find((i) => i.code === "scan.same-primitive")?.token).toBe("control-content-disabled");
  });

  it("sums up what Save and publish, and then Apply to layers, will do", () => {
    const sum = summarise(r, input.variables);
    expect(sum.sentence).toBe("This creates 12 variables in Colour tokens / Interactive / Control and hides 9 from publishing.");
    expect(sum.applySentence).toBe("This binds 12 layers across 4 variants to the new variables.");
  });

  it("gives tool tokens that point to primitives", () => {
    const t = draftsToTokens(withChoices(r.tokens, DARK)).find((x) => x.name === "control-surface-hover");
    expect(t).toEqual({ name: "control-surface-hover", layer: "component", kind: "color", component: "control", values: { light: { ref: "neutral-200" }, dark: { ref: "neutral-600" } }, status: "active" });
  });
});

describe("component scan: writing to Figma", () => {
  it("creates the variables, binds every layer, and fixes the dark theme", async () => {
    const fig = await file();
    const set = control(fig);
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    const drafts = withChoices(r.tokens, DARK);
    const result = await applyScan(fig, set, r, drafts, input.variables);
    expect(result).toMatchObject({ created: drafts.map((d) => d.name), updated: [], layers: 12 });

    const hover = fig.byName("Interactive/Control/Surface/surface-hover")!;
    expect(hover).toMatchObject({ hiddenFromPublishing: true, codeSyntax: { WEB: "var(--control-surface-hover)" } });
    expect(hover.getPluginData("token")).toBe("control-surface-hover");
    expect(fig.byName("Interactive/Control/Surface/surface-default")!.hiddenFromPublishing).toBe(false);

    // Hover surface: neutral-200 in light, neutral-600 in dark (before the scan it was neutral-200 in both).
    const hoverVariant = set.children.find((c) => c.name === "State=Hover")!;
    const surface = hoverVariant.children!.find((c) => c.name === "surface")!;
    const bound = (surface.fills as PaintLike[])[0].boundVariables!.color!.id;
    expect(bound).toBe(hover.id);
    expect(fig.resolve(bound, "Light")).toMatchObject(hexToRgba("#D1D1D1")!);
    expect(fig.resolve(bound, "Dark")).toMatchObject(hexToRgba("#3B3B3B")!);

    // Hover line has its own token, with the same colours as the default.
    const line = hoverVariant.children!.find((c) => c.name === "line")!;
    expect((line.strokes as PaintLike[])[0].boundVariables!.color!.id).toBe(fig.byName("Interactive/Control/Line/line-hover")!.id);
  });

  it("finds its own tokens on a second scan, and updates instead of duplicating", async () => {
    const fig = await file();
    const set = control(fig);
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    await applyScan(fig, set, r, withChoices(r.tokens, DARK), input.variables);
    const again = scanComponent(await readComponentSet(fig, set));
    expect(again.status).toBe("own-tokens");
    expect(again.layers.every((l) => l.source.kind === "component")).toBe(true);
  });

  it("refuses to write while a dark value is missing", async () => {
    const fig = await file();
    const set = control(fig);
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    await expect(applyScan(fig, set, r, r.tokens, input.variables)).rejects.toThrow(/Choose light and dark values/);
  });
});

describe("component scan: other cases", () => {
  it("says the component is fine when every part uses a semantic token", async () => {
    const fig = await file();
    const set = componentSet(fig, "Card", {
      "State=Default": { surface: { fill: S("surface-default") }, content: { fill: S("content-default") } },
      "State=Hover": { surface: { fill: S("surface-elevated") }, content: { fill: S("content-default") } },
    });
    const r = scanComponent(await readComponentSet(fig, set));
    expect(r.status).toBe("fine");
    expect(r.tokens).toEqual([]);
  });

  it("works out the part of a layer with another name from what it is, and the designer can change it (24 Nov)", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", {
      "State=Default": { surface: { fill: P("neutral-200") }, arrow: { fill: S("content-default") }, ring: { stroke: S("line-default") } },
    });
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    expect(r.unknown).toEqual([]);
    // A frame fill with another name is surface; a stroke is line.
    expect(r.layers.map((l) => [l.paint.layerName, l.category])).toEqual([["surface", "surface"], ["arrow", "surface"], ["ring", "line"]]);
    expect(r.issues.map((i) => i.code)).toContain("scan.conflict");
    // The designer says the arrow is content: the conflict goes.
    const fixed = scanComponent(input, undefined, { [partKey(r.layers[1].paint)]: "content" });
    expect(fixed.layers[1].category).toBe("content");
    expect(fixed.status).toBe("draft");
  });

  it("reads text and icon shapes as content", () => {
    expect(autoCategory({ id: "1", name: "Label", type: "TEXT" }, "fills")).toBe("content");
    expect(autoCategory({ id: "1", name: "Chevron", type: "VECTOR" }, "fills")).toBe("content");
    expect(autoCategory({ id: "1", name: "Box", type: "RECTANGLE" }, "fills")).toBe("surface");
    expect(autoCategory({ id: "1", name: "Box", type: "RECTANGLE" }, "strokes")).toBe("line");
  });

  it("names the component without words such as light, dark and copy", () => {
    expect(suggestComponentName("Control light")).toBe("Control");
    expect(suggestComponentName("Icon button / Dark")).toBe("Icon button");
    expect(suggestComponentName("dark")).toBe("dark");
  });

  it("lets the designer name states in the plugin when the set has no State property, and writes them to Figma", async () => {
    const fig = await file();
    const rows = LIGHT_ROWS.map((r) => ["Default", ...r.slice(1)] as [string, string | null, string, string]);
    // As in the sandbox file: every variant is Property 1=Default.
    const set = componentSetFromRows(fig, "Icon button", rows, "Property 1");
    const blocked = scanComponent(await readComponentSet(fig, set));
    expect(codes(blocked.issues)).toContain("scan.state");
    const states = guessStates(set);
    expect(Object.values(states)).toEqual(["Default", "Hover", "Pressed", "Disabled"]);
    const r = scanComponent(await readComponentSet(fig, set, { states }), undefined);
    expect(r.status).toBe("draft");
    expect(r.tokens.map((t) => t.name)).toContain("iconbutton-surface-hover");
    expect(writeStates(set, null, states)).toBe(4);
    expect(set.children.map((c) => c.name)).toEqual(["State=Default", "State=Hover", "State=Pressed", "State=Disabled"]);
  });

  it("reads the states from a property called states or State, in any case (4 Dec)", async () => {
    const fig = await file();
    // As in Jane's test: property "states", options in any case.
    const rows = LIGHT_ROWS.map((r, i) => [["default", "Hover", "PRESSED", "Disabled"][i], ...r.slice(1)] as [string, string | null, string, string]);
    const set = componentSetFromRows(fig, "Icon button", rows, "states");
    const input = await readComponentSet(fig, set);
    expect(input.issues).toEqual([]);
    expect(input.variants.map((v) => [v.state, v.role])).toEqual([["default", undefined], ["hover", undefined], ["pressed", undefined], ["disabled", undefined]]);
    expect(scanComponent(input).status).toBe("draft");
    expect(isStateProperty(" State ")).toBe(true);
    expect(isStateProperty("Property 1")).toBe(false);
  });

  it("stops when 2 variants are given the same state", async () => {
    const fig = await file();
    const set = componentSetFromRows(fig, "Icon button", LIGHT_ROWS, "Property 1");
    const ids = set.children.map((c) => c.id);
    const r = scanComponent(await readComponentSet(fig, set, { states: { [ids[0]]: "Default", [ids[1]]: "Hover", [ids[2]]: "Hover", [ids[3]]: "Disabled" } }));
    expect(codes(r.issues)).toContain("scan.same-state");
    expect(r.status).toBe("blocked");
  });

  it("matches a raw value to the primitive with the same colour, and asks for both values when none matches", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", {
      "State=Default": { surface: { fill: "#D1D1D1" } },
      "State=Hover": { surface: { fill: "#123456" } },
    });
    const r = scanComponent(await readComponentSet(fig, set));
    expect(r.tokens.map((t) => [t.name, t.light, t.needsLight, t.needsDark])).toEqual([
      ["control-surface-default", "neutral-200", false, true],
      ["control-surface-hover", null, true, true],
    ]);
    expect(r.tokens[1].source).toBe("Raw value #123456, no primitive has this colour");
  });

  it("treats a raw transparent fill as the transparent primitive", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", {
      "State=Default": { surface: { fill: "#00000000" }, line: { stroke: P("neutral-200") } },
    });
    const r = scanComponent(await readComponentSet(fig, set));
    expect(r.tokens[0]).toMatchObject({ name: "control-surface-default", light: "transparent", dark: "transparent", needsDark: false });
  });

  it("adds the role when the component has a second variant property", async () => {
    const fig = await file();
    const set = componentSet(
      fig,
      "Icon button",
      {
        "Variant=Primary, State=Default": { surface: { fill: P("orange-700") } },
        "Variant=Primary, State=Hover": { surface: { fill: P("orange-700-aa") } },
        "Variant=Secondary, State=Default": { surface: { fill: S("surface-elevated") } },
      },
      { Variant: ["Primary", "Secondary"], State: ["Default", "Hover"] },
    );
    const r = scanComponent(await readComponentSet(fig, set));
    expect(r.tokens.map((t) => t.name)).toEqual(["iconbutton-surface-primary-default", "iconbutton-surface-primary-hover", "iconbutton-surface-secondary-default"]);
    expect(r.tokens[0].figmaPath).toBe("Interactive/Iconbutton/Surface/surface-primary-default");
  });

  it("drafts a part that a state does not have, and asks the designer to choose its colours (4 Dec)", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", {
      "State=Default": { surface: { fill: P("neutral-200") } },
      "State=Pressed": { surface: { fill: P("neutral-600") }, line: { stroke: S("line-default") } },
    });
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    expect(r.status).toBe("draft");
    const missing = r.tokens.find((t) => t.name === "control-line-default")!;
    expect(missing).toMatchObject({ missing: true, suggested: false, light: null, dark: null });
    const checked = checkDrafts(r, input.variables);
    expect(checked.ok).toBe(false);
    expect(checked.issues.find((i) => i.code === "scan.missing-part")?.message).toBe("control-line-default: Default has no border in your design. Choose its light and dark colours.");
  });

  it("keeps a fill and a border apart, even on a layer named line (4 Dec)", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", {
      "State=Default": { line: { fill: P("transparent"), stroke: S("line-default") } },
      "State=Hover": { line: { fill: P("neutral-200"), stroke: S("line-default") } },
    });
    const r = scanComponent(await readComponentSet(fig, set));
    expect(codes(r.issues)).not.toContain("scan.conflict");
    expect(r.layers.map((l) => `${l.paint.paint}:${l.category}`)).toEqual(["fills:surface", "strokes:line", "fills:surface", "strokes:line"]);
  });

  it("blocks when 2 layers with the same name in 1 state have different colours", async () => {
    const fig = await file();
    const set = componentSet(fig, "Control", { "State=Default": { surface: { fill: P("neutral-200") } } });
    const v = set.children[0] as NodeLike & { children: NodeLike[] };
    v.children.push(node("surface", { fills: [paint(fig, P("neutral-600"))] }));
    const r = scanComponent(await readComponentSet(fig, set));
    expect(codes(r.issues)).toContain("scan.conflict");
    expect(r.status).toBe("blocked");
  });
});

describe("component scan: what the plugin shows", () => {
  it("gives every layer its binding and colour in light and dark", async () => {
    const fig = await file();
    const input = await readComponentSet(fig, control(fig));
    const v = scanView(scanComponent(input), input.variables);
    const hover = v.layers.find((l) => l.state === "hover" && l.category === "surface")!;
    expect(hover).toMatchObject({ kind: "primitive", label: "neutral-200", paint: "Fill", sameInBoth: true, light: { hex: "#D1D1D1", label: "neutral-200" }, dark: { hex: "#D1D1D1" } });
    const line = v.layers.find((l) => l.state === "default" && l.category === "line")!;
    expect(line).toMatchObject({ kind: "semantic", label: "line-default", paint: "Stroke", light: { label: "neutral-700" }, dark: { label: "neutral-100" } });
    expect(v.tokens.map((t) => t.group)).toEqual(["Surface", "Surface", "Surface", "Surface", "Line", "Line", "Line", "Line", "Content", "Content", "Content", "Content"]);
    expect(v.primitives.find((p) => p.label === "transparent")).toEqual({ label: "transparent", hex: "#00000000" });
  });

  it("previews the tokens, the JSON for Token Library and the CSS that Send to code writes", async () => {
    const fig = await file();
    const input = await readComponentSet(fig, control(fig));
    const done = donePreview(scanComponent(input), input.variables, DARK);
    expect(done.tokens).toHaveLength(12);
    expect(parseDtcg(done.json).tokens.map((t) => t.name)).toEqual(done.tokens.map((t) => t.name));
    expect(done.css).toContain(".control {");
    expect(done.css).toContain("--control-surface-hover: var(--color-neutral-200);");
    expect(done.css).toContain(".dark .control {");
    expect(done.css).toContain("--control-surface-hover: var(--color-neutral-600);");
  });
});

/** A set shaped like the real control, with every variant under 1 property (as in the sandbox file before states are named). */
function componentSetFromRows(fig: FakeFigma, name: string, rows: [string, string | null, string, string][], prop = "State"): ComponentSetLike {
  const children = rows.map(([state, fill, stroke, arrow]) => ({
    id: `N:${++n}`,
    name: `${prop}=${state}`,
    type: "COMPONENT",
    variantProperties: { [prop]: state },
    fills: fill ? [paint(fig, fill)] : [],
    strokes: [paint(fig, stroke)],
    children: [{ id: `N:${++n}`, name: "Icon", type: "INSTANCE", fills: [], children: [{ id: `N:${++n}`, name: "icon", type: "VECTOR", fills: [paint(fig, arrow)] }] }],
  })) as NodeLike[];
  return { id: `N:${++n}`, name, type: "COMPONENT_SET", children, componentPropertyDefinitions: { [prop]: { type: "VARIANT", variantOptions: [...new Set(rows.map((r) => r[0]))] } } } as ComponentSetLike;
}

/** The real control: state, frame fill, frame stroke, arrow. */
const LIGHT_ROWS: [string, string | null, string, string][] = [
  ["Default", P("transparent"), S("line-default"), S("content-default")],
  ["Hover", P("neutral-200"), S("line-default"), S("content-default")],
  ["Pressed", P("neutral-600"), S("line-default"), S("content-on-inverse")],
  ["Disabled", null, S("line-disabled"), P("neutral-400")],
];
/** Its dark duplicate (24 Nov): the same layers, with the dark primitives chosen in DARK. */
const DARK_ROWS: [string, string | null, string, string][] = [
  ["Default", P("transparent"), S("line-default"), S("content-default")],
  ["Hover", P("neutral-600"), S("line-default"), S("content-default")],
  ["Pressed", P("neutral-200"), S("line-default"), S("content-on-inverse")],
  ["Disabled", null, S("line-disabled"), P("neutral-400")],
];

describe("component scan: the structure of the real control (UAL UI Sandbox, 23 Nov)", () => {
  /** Fill and stroke on the variant frame; the arrow is a vector inside an icon instance, with a mask. Disabled has no fill. */
  function realControl(fig: FakeFigma, name = "Control", rows: [string, string | null, string, string][] = LIGHT_ROWS) {
    const variant = (state: string, fill: string | null, stroke: string, arrow: string): NodeLike => ({
      id: `N:${++n}`,
      name: `State=${state}`,
      type: "COMPONENT",
      variantProperties: { State: state },
      fills: fill ? [paint(fig, fill)] : [],
      strokes: [paint(fig, stroke)],
      children: [
        {
          id: `N:${++n}`,
          name: "Icon",
          type: "INSTANCE",
          fills: [],
          children: [
            { id: `N:${++n}`, name: "Bounding box", type: "RECTANGLE", isMask: true, fills: [paint(fig, "#D9D9D9")] },
            { id: `N:${++n}`, name: "icon", type: "VECTOR", fills: [paint(fig, arrow)] },
          ],
        },
      ],
    });
    const modes: Record<string, string> = {};
    return {
      id: `N:${++n}`,
      name,
      type: "COMPONENT_SET",
      componentPropertyDefinitions: { State: { type: "VARIANT", variantOptions: rows.map((r) => r[0]) } },
      children: rows.map((r) => variant(...r)),
      explicitVariableModes: modes,
      setExplicitVariableModeForCollection(c: { id: string }, modeId: string) {
        modes[c.id] = modeId;
      },
    } as ComponentSetLike;
  }

  it("reads the frame's fill as surface, its stroke as line, and the arrow as content, and skips the mask", async () => {
    const fig = await file();
    const input = await readComponentSet(fig, realControl(fig));
    const r = scanComponent(input);
    expect(r.unknown).toEqual([]);
    expect(r.layers.filter((l) => l.paint.state === "default").map((l) => [l.paint.layerName, l.paint.paint, l.category])).toEqual([
      ["variant frame", "fills", "surface"],
      ["variant frame", "strokes", "line"],
      ["icon in Icon", "fills", "content"],
    ]);
    expect(r.tokens.map((t) => t.name)).toEqual([
      "control-surface-default",
      "control-surface-hover",
      "control-surface-pressed",
      "control-surface-disabled",
      "control-line-default",
      "control-line-hover",
      "control-line-pressed",
      "control-line-disabled",
      "control-content-default",
      "control-content-hover",
      "control-content-pressed",
      "control-content-disabled",
    ]);
    // Disabled has no frame fill: drafted as missing, with transparent suggested.
    expect(r.tokens.find((t) => t.name === "control-surface-disabled")).toMatchObject({ missing: true, suggested: true, light: "transparent", dark: "transparent" });
    expect(summarise(r, input.variables).applySentence).toBe("This binds 11 layers across 4 variants to the new variables.");
  });

  it("binds the frame and the arrow inside the icon to the new variables", async () => {
    const fig = await file();
    const set = realControl(fig);
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    await applyScan(fig, set, r, withChoices(r.tokens, DARK), input.variables);
    const hover = set.children[1];
    expect((hover.fills as PaintLike[])[0].boundVariables!.color!.id).toBe(fig.byName("Interactive/Control/Surface/surface-hover")!.id);
    const arrow = hover.children![0].children![1];
    expect((arrow.fills as PaintLike[])[0].boundVariables!.color!.id).toBe(fig.byName("Interactive/Control/Content/content-hover")!.id);
    // The missing Disabled background is added, bound to its token.
    expect((set.children[3].fills as PaintLike[])[0].boundVariables!.color!.id).toBe(fig.byName("Interactive/Control/Surface/surface-disabled")!.id);
    const mask = hover.children![0].children![0];
    expect((mask.fills as PaintLike[])[0].boundVariables).toBeUndefined();
  });

  describe("with a dark copy (24 Nov)", () => {
    it("takes every dark value from the dark copy, so none is chosen by hand", async () => {
      const fig = await file();
      const input = await readComponentSet(fig, realControl(fig), { dark: realControl(fig, "Control dark", DARK_ROWS) });
      expect(input.issues).toEqual([]);
      const r = scanComponent(input);
      expect(r.status).toBe("draft");
      expect(r.tokens.filter((t) => !t.missing).every((t) => !t.needsDark && t.dark)).toBe(true);
      expect(r.tokens).toEqual(withChoices(r.tokens, DARK));
      expect(r.tokens.find((t) => t.name === "control-surface-hover")).toMatchObject({ light: "neutral-200", dark: "neutral-600", fromDarkCopy: true });
      expect(r.layers.some((l) => l.sameInBoth)).toBe(false);
      // Semantic parts still take the primitive behind the semantic in dark mode.
      expect(r.tokens.find((t) => t.name === "control-content-default")).toMatchObject({ light: "black", dark: "white", fromDarkCopy: false });
    });

    it("warns when the dark copy has the same primitive as the light component", async () => {
      const fig = await file();
      const input = await readComponentSet(fig, realControl(fig), { dark: realControl(fig, "Control dark", DARK_ROWS) });
      const checked = checkDrafts(scanComponent(input), input.variables);
      expect(checked.ok).toBe(true);
      expect(checked.issues.filter((i) => i.code === "scan.same-primitive").map((i) => i.token)).toEqual(["control-content-disabled"]);
    });

    it("binds the dark copy to the same variables and sets it to dark mode", async () => {
      const fig = await file();
      const set = realControl(fig);
      const dark = realControl(fig, "Control dark", DARK_ROWS);
      const input = await readComponentSet(fig, set, { dark });
      const r = scanComponent(input);
      const published = await publishScan(fig, r.tokens, input.variables);
      expect(published.created).toHaveLength(12);
      // Publishing changes no layer.
      expect((set.children[1].fills as PaintLike[])[0].boundVariables!.color!.id).toBe(fig.byName("neutral-200")!.id);
      const bound = await bindScan(fig, set, r, { dark });
      // 11 colours in each set, plus the Disabled background added to each.
      expect(bound).toEqual({ layers: 12, darkLayers: 12 });
      const hoverVar = fig.byName("Interactive/Control/Surface/surface-hover")!.id;
      expect((set.children[1].fills as PaintLike[])[0].boundVariables!.color!.id).toBe(hoverVar);
      expect((dark.children[1].fills as PaintLike[])[0].boundVariables!.color!.id).toBe(hoverVar);
      const tokensCollection = fig.collections.find((c) => c.name === "Colour tokens")!;
      const darkMode = tokensCollection.modes.find((m) => m.name.toLowerCase() === "dark")!.modeId;
      expect(dark.explicitVariableModes![tokensCollection.id]).toBe(darkMode);
      // The dark copy looks the same as before: hover is still neutral-600 in dark mode.
      expect(fig.resolve(hoverVar, "dark")).toEqual(fig.resolve(fig.byName("neutral-600")!.id, "value"));
      expect(scanComponent(await readComponentSet(fig, set, { dark })).status).toBe("own-tokens");
    });

    it("builds the token map: parts against states, with light and dark before and after", async () => {
      const fig = await file();
      const input = await readComponentSet(fig, realControl(fig), { dark: realControl(fig, "Control dark", DARK_ROWS) });
      const map = tokenMap(scanComponent(input), input.variables);
      expect(map.states).toEqual(["default", "hover", "pressed", "disabled"]);
      expect(map.rows.map((r) => r.label)).toEqual(["Surface", "Line", "Content"]);
      const hover = map.rows[0].cells[1]!;
      expect(hover).toMatchObject({ token: "control-surface-hover", reused: false, published: false });
      expect([hover.light?.label, hover.dark?.label, hover.beforeLight.label, hover.beforeDark.label]).toEqual(["neutral-200", "neutral-600", "neutral-200", "neutral-600"]);
      expect(map.rows[1].cells[1]).toMatchObject({ token: "control-line-hover", reused: false });
      // Disabled has no frame fill, so its surface box asks the designer to confirm transparent.
      expect(map.rows[0].cells[3]).toMatchObject({ token: "control-surface-disabled", missing: true, suggested: true, light: { label: "transparent" } });
      expect(map.rows[0].cells[1]!.layers[0].label).toBe("the component background");
    });

    it("refuses to apply before the variables are published", async () => {
      const fig = await file();
      const set = realControl(fig);
      const input = await readComponentSet(fig, set);
      await expect(bindScan(fig, set, scanComponent(input))).rejects.toThrow(/Save and publish first/);
    });

    it("flags a layer with no match in the dark copy, and asks for its dark value", async () => {
      const fig = await file();
      const dark = realControl(fig, "Control dark", DARK_ROWS);
      // The hover icon was deleted from the dark copy.
      (dark.children[1] as { children?: readonly NodeLike[] }).children = [];
      const input = await readComponentSet(fig, realControl(fig), { dark });
      const r = scanComponent(input);
      expect(r.issues.filter((i) => i.code === "scan.no-match")).toHaveLength(1);
      expect(r.layers.find((l) => l.noMatch)?.paint.layerName).toBe("icon in Icon");
    });

    it("is not needed when the dark copy uses the same semantic tokens", async () => {
      const fig = await file();
      const rows: [string, string | null, string, string][] = [
        ["Default", S("surface-default"), S("line-default"), S("content-default")],
        ["Hover", S("surface-elevated"), S("line-default"), S("content-default")],
      ];
      const r = scanComponent(await readComponentSet(fig, realControl(fig, "Control", rows), { dark: realControl(fig, "Control dark", rows) }));
      expect(r.status).toBe("fine");
    });

    it("tells the dark copy from the component by its name, or else by its mode", () => {
      const a = { id: "1", name: "Control", type: "COMPONENT_SET" };
      const b = { id: "2", name: "Control dark", type: "COMPONENT_SET" };
      expect(whichIsDark([a, b])).toBe(1);
      expect(whichIsDark([b, a])).toBe(0);
      const c = { id: "3", name: "Control copy", type: "COMPONENT_SET", explicitVariableModes: { C: "M-dark" } };
      expect(whichIsDark([c, a], ["M-dark"])).toBe(0);
      expect(whichIsDark([a, { ...a, id: "4" }])).toBeNull();
      // The Appearance set in Figma wins over the name.
      const named = { id: "5", name: "Control dark", type: "COMPONENT_SET", explicitVariableModes: { C: "M-light" } };
      expect(whichIsDark([named, c], ["M-dark"], { lightModeIds: ["M-light"] })).toBe(1);
    });

    it("handles the sandbox file's layout: a frame holding the set in light mode, and plain frames with a text note", async () => {
      // From the read-only scan of the UAL UI Sandbox file (24 Nov 2026).
      const light = { id: "L", name: "UI fine tune", type: "FRAME", explicitVariableModes: { C: "M-light" } };
      const dark = { id: "D", name: "Frame 5", type: "FRAME" };
      expect(whichIsDark([light, dark], ["M-dark"], { lightModeIds: ["M-light"] })).toBe(1);
      expect(whichIsDark([dark, light], [], { hasSet: [false, true] })).toBe(0);

      const fig = await file();
      const copy = realControl(fig, "Frame 5", DARK_ROWS);
      const frames = copy.children.map((c) => ({ ...c, type: "FRAME", name: "Icon button", variantProperties: undefined }));
      const note: NodeLike = { id: `N:${++n}`, name: "hover:bg: neutral-600", type: "TEXT", fills: [paint(fig, "#000000")] };
      const darkFrame: NodeLike = { id: `N:${++n}`, name: "Frame 5", type: "FRAME", children: [...frames, note] };
      const input = await readComponentSet(fig, realControl(fig), { dark: darkFrame });
      expect(input.issues).toEqual([]);
      const r = scanComponent(input);
      expect(r.layers.some((l) => l.noMatch)).toBe(false);
      expect(r.tokens).toEqual(withChoices(r.tokens, DARK));
    });
  });

  it("flags a state the naming rules do not know, and skips focus", async () => {
    const fig = await file();
    const rows: [string, string | null, string, string][] = [...LIGHT_ROWS, ["Active", P("neutral-600"), S("line-default"), S("content-default")], ["Focus", P("neutral-200"), S("line-default"), S("content-default")]];
    const r = scanComponent(await readComponentSet(fig, realControl(fig, "Control", rows)));
    expect(codes(r.issues)).toEqual(expect.arrayContaining(["scan.new-state", "scan.focus"]));
    expect(r.issues.find((i) => i.code === "scan.new-state")?.message).toContain("State=Active");
    expect(r.tokens.map((t) => t.state)).not.toContain("focus");
    expect(r.layers.some((l) => l.paint.state === "focus")).toBe(false);
  });

  it("stops when Colour tokens comes from a library", async () => {
    const fig = await file();
    // In a file that uses the library, Colour tokens and its variables are not local; they are read by id.
    const lib = fig.collections.find((c) => c.name === "Colour tokens")!;
    const localCollections = fig.collections.filter((c) => c !== lib);
    const localVariables = fig.variables.filter((v) => v.variableCollectionId !== lib.id);
    fig.getLocalVariableCollectionsAsync = async () => localCollections;
    fig.getLocalVariablesAsync = async () => localVariables;
    const r = scanComponent(await readComponentSet(fig, realControl(fig)));
    expect(r.status).toBe("blocked");
    expect(r.issues.find((i) => i.code === "scan.library")?.message).toMatch(/^Colour tokens is not a collection of this file/);
  });
});

describe("component scan: layers pasted from a file that uses the library", () => {
  /** The file plus a library copy of every variable (same names, other ids), and a control bound to the library copies. */
  async function pasted() {
    const fig = await file();
    const lib = await file();
    const id = (x: string) => `L${x}`;
    for (const c of lib.collections) c.id = id(c.id);
    for (const v of lib.variables) {
      v.id = id(v.id);
      v.variableCollectionId = id(v.variableCollectionId);
      v.remote = true;
      for (const [m, raw] of Object.entries(v.valuesByMode)) {
        delete v.valuesByMode[m];
        v.valuesByMode[id(m)] = typeof raw === "object" && raw && "type" in raw ? { type: "VARIABLE_ALIAS", id: id(raw.id) } : raw;
      }
    }
    for (const c of lib.collections) for (const m of c.modes) m.modeId = id(m.modeId);
    const localCollections = [...fig.collections];
    const localVariables = [...fig.variables];
    fig.collections.push(...lib.collections);
    fig.variables.push(...lib.variables);
    fig.getLocalVariableCollectionsAsync = async () => localCollections;
    fig.getLocalVariablesAsync = async () => fig.variables.filter((v) => !v.remote);
    const set = control(lib); // bound to the library copies
    return { fig, lib, set, localVariables };
  }

  it("points the new tokens at this file's primitives, and lists each primitive once", async () => {
    const { fig, set } = await pasted();
    const input = await readComponentSet(fig, set);
    const r = scanComponent(input);
    expect(r.status).toBe("draft");
    expect(r.layers.every((l) => l.source.kind !== "missing")).toBe(true);
    const v = scanView(r, input.variables);
    expect(v.primitives.filter((p) => p.label === "neutral-200")).toHaveLength(1);
    expect(checkDrafts(r, input.variables, DARK).ok).toBe(true);

    await applyScan(fig, set, r, withChoices(r.tokens, DARK), input.variables);
    const hover = fig.byName("Interactive/Control/Surface/surface-hover")!;
    expect(hover.remote).toBeFalsy();
    const targets = Object.values(hover.valuesByMode).map((raw) => fig.variables.find((x) => typeof raw === "object" && "id" in raw && x.id === raw.id)!);
    expect(targets.map((t) => [t.name, !!t.remote])).toEqual([
      ["neutral-200", false],
      ["neutral-600", false],
    ]);
  });
});
