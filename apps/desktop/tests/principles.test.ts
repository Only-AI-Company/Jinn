import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync, Visitor } from "vite";
import { describe, expect, it } from "vitest";
import { HOST_FACETS } from "@shared/hostBridge";
import { declaredScopeOf } from "../src/main/pi/extensionGrants";

/**
 * The constitution's structural rules, checked the way anything else is: by running. Dependency boundaries and cycles are tested as structural invariants, not arbitrary file size.
 */

const desktop = resolve(import.meta.dirname, "..");
const repo = resolve(desktop, "../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name as string))
    .filter((full) => statSync(full).isFile() && /\.tsx?$/.test(full));
}

// Read module edges, not words in comments, prompts or fixtures.
function importsOf(file: string): string[] {
  const parsed = parseSync(file, readFileSync(file, "utf8"));
  const imports = parsed.module.staticImports.map((entry) => entry.moduleRequest.value);
  for (const group of parsed.module.staticExports) {
    for (const entry of group.entries) if (entry.moduleRequest) imports.push(entry.moduleRequest.value);
  }
  if (parsed.module.dynamicImports.length) {
    new Visitor({
      ImportExpression({ source }) {
        if (source.type === "Literal" && typeof source.value === "string") imports.push(source.value);
      },
    }).visit(parsed.program);
  }
  return [...new Set(imports)];
}

describe("Structure the constitution asks for", () => {
  it("an extension package depends on the engine, the schema library and the host's contract — nothing else", () => {
    const allowed = (name: string): boolean => name.startsWith("@earendil-works/") || name === "typebox" || name === "@jinn/host-sdk";
    const offenders = readdirSync(join(repo, "packages"))
      .filter((name) => name.startsWith("pi-ext-"))
      .flatMap((name) => {
        const manifest = JSON.parse(readFileSync(join(repo, "packages", name, "package.json"), "utf8")) as Record<string, unknown>;
        const dependencies = Object.keys({ ...(manifest.dependencies as Record<string, unknown> | undefined), ...(manifest.peerDependencies as Record<string, unknown> | undefined) });
        return dependencies.filter((dependency) => !allowed(dependency)).map((dependency) => `${name} → ${dependency}`);
      });
    expect(offenders).toEqual([]);
  });

  it("an extension package reaches the host only through the contract, and never the app itself", () => {
    const packages = join(repo, "packages");
    const contract = join(packages, "host-sdk", "src");
    const strangers: string[] = [];
    for (const name of readdirSync(packages).filter((entry) => entry.startsWith("pi-ext-"))) {
      const root = join(packages, name, "src");
      for (const file of sourceFiles(root)) {
        for (const specifier of importsOf(file)) {
          if (specifier.startsWith("node:") || specifier.startsWith("@earendil-works/") ||
              specifier === "typebox" || specifier === "@jinn/host-sdk") continue;
          const target = resolve(dirname(file), specifier);
          if (specifier.startsWith(".") && (target.startsWith(root + sep) || target.startsWith(contract + sep))) continue;
          strangers.push(`${relative(repo, file)} → ${specifier}`);
        }
      }
    }
    expect(strangers).toEqual([]);
  });

  it("every built-in package is granted only facets that exist, under an id of its own", () => {
    const packages = readdirSync(join(repo, "packages")).filter((name) => name.startsWith("pi-ext-"));
    const manifests = packages.map((name) => {
      const root = join(repo, "packages", name);
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        name?: string;
        jinn?: { hostFacets?: unknown };
      };
      return { name, root, pkg, scope: declaredScopeOf(root) };
    });
    const scopes = manifests.map((item) => item.scope);
    const ids = manifests.map((item) => item.pkg.name);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { pkg, scope } of manifests) {
      expect(Array.isArray(pkg.jinn?.hostFacets)).toBe(true);
      const declared = pkg.jinn?.hostFacets as readonly unknown[];
      if (declared.length === 0) {
        // Zero-privilege built-in packages explicitly request no host facets and must receive null scope.
        expect(scope).toBeNull();
      } else {
        expect(scope).not.toBeNull();
        expect(scope!.facets.length).toBe(declared.length);
        for (const facet of scope!.facets) expect(HOST_FACETS).toContain(facet);
      }
    }
    // Only what it uses: a facet granted and never called is a grant waiting to be needed by the wrong code.
    const unused = packages.flatMap((name) => {
      const properties = new Set<string>();
      const visitor = new Visitor({
        MemberExpression({ property, computed }) {
          if (!computed && property.type === "Identifier") properties.add(property.name);
          if (property.type === "Literal" && typeof property.value === "string") properties.add(property.value);
        },
      });
      for (const file of sourceFiles(join(repo, "packages", name, "src"))) {
        visitor.visit(parseSync(file, readFileSync(file, "utf8")).program);
      }
      const scope = declaredScopeOf(join(repo, "packages", name));
      return (scope?.facets ?? []).filter((facet) => !properties.has(facet)).map((facet) => `${name} → ${facet}`);
    });
    expect(unused).toEqual([]);
    // Nothing a package contributes decides what else may be loaded: that is the host's own.
    expect(scopes.flatMap((scope) => scope?.facets ?? [])).not.toContain("extensions");
  });

  it("the IPC layer holds no domain logic: it reaches the app through its services, never the tables", () => {
    const ipc = join(desktop, "src", "main", "ipc");
    // The tables. Paths, the keychain vault and the small config files are plumbing it may use.
    const tables = ["repositories", "opsRepositories"].map((name) => join(desktop, "src", "main", "storage", name));
    const direct = sourceFiles(ipc)
      .flatMap((file) =>
        importsOf(file)
          .filter((specifier) => specifier.startsWith(".") && tables.includes(resolve(dirname(file), specifier.replace(/\.[jt]s$/, ""))))
          .map((specifier) => `${relative(desktop, file)} → ${specifier}`),
      )
      .sort();
    expect(direct).toEqual([]);
  });

  it("the host does not depend on a mail adapter or its client libraries", () => {
    const providers = ["pi-ext-gmail", "nodemailer", "imap", "imapflow", "googleapis", "@microsoft/microsoft-graph-client"];
    const direct = sourceFiles(join(desktop, "src", "main")).flatMap((file) =>
      importsOf(file).filter((id) => providers.some((name) => id === name || id.startsWith(name + "/") || id.split("/").includes(name)))
        .map((id) => `${relative(repo, file)} → ${id}`),
    );
    expect(direct).toEqual([]);
  });

  it("the host contract has no dependency cycles", () => {
    const dir = join(repo, "packages", "host-sdk", "src");
    const graph = new Map(sourceFiles(dir).map((file) => [
      file,
      importsOf(file).filter((id) => id.startsWith(".")).map((id) => resolve(dirname(file), id.replace(/\.[jt]s$/, "") + ".ts")),
    ]));
    const cycleFrom = (start: string, seen: string[]): string[] | null => {
      for (const next of graph.get(start) ?? []) {
        if (next === seen[0]) return [...seen, next];
        if (seen.includes(next)) continue;
        const found = cycleFrom(next, [...seen, next]);
        if (found) return found;
      }
      return null;
    };
    const cycles = sourceFiles(dir)
      .map((file) => cycleFrom(file, [file]))
      .filter((cycle): cycle is string[] => cycle !== null)
      .map((cycle) => cycle.map((file) => relative(dir, file)).join(" → "));
    expect(cycles).toEqual([]);
  });
});
