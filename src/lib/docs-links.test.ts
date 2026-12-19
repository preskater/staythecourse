import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Relative links and anchors in README and docs/ must resolve.
 *
 * The test is filesystem-only (no database, no network) and parses links outside
 * fenced and inline code blocks. Headings are slugged the way GitHub does (lowercase,
 * punctuation removed, spaces to hyphens, duplicate headings suffixed -1, -2).
 */
const ROOT = process.cwd();

function markdownFiles(): string[] {
  const files = [
    join(ROOT, "README.md"),
    join(ROOT, "AGENTS.md"),
    join(ROOT, "infra", "backups", "README.md"),
  ];

  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(full);
      }
    }
  };

  walk(join(ROOT, "docs"));
  return files.sort();
}

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

function slugify(heading: string): string {
  const plain = heading
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[``*~]/g, "")
    .trim()
    .toLowerCase();

  return plain
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, "")
    .replace(/ /g, "-");
}

function anchorsOf(file: string): Set<string> {
  const text = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
  const anchors = new Set<string>();
  const seen = new Map<string, number>();

  for (const line of text.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = slugify(match[1]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

type Link = { source: string; target: string };

function linksIn(file: string): Link[] {
  const text = stripCode(readFileSync(file, "utf8"));
  const links: Link[] = [];
  // [text](target) and ![alt](target); skip links whose target is an external URL.
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1];
    if (/^(https?:|mailto:|tel:|\/\/)/i.test(target) || target.startsWith("/")) continue;
    links.push({ source: file, target });
  }
  return links;
}

describe("documentation links", () => {
  const files = markdownFiles();

  it("every relative link and anchor in README, AGENTS and docs resolves", () => {
    const failures: string[] = [];
    const anchorCache = new Map<string, Set<string>>();

    for (const file of files) {
      for (const link of linksIn(file)) {
        const [rawPath, rawAnchor] = link.target.split("#", 2);
        const pathPart = decodeURIComponent(rawPath ?? "");
        const resolved = pathPart === "" ? file : resolve(dirname(file), pathPart);
        const shown = `${relative(ROOT, file)} -> ${link.target}`;

        if (!existsSync(resolved)) {
          failures.push(`${shown}: file does not exist`);
          continue;
        }

        if (statSync(resolved).isDirectory()) {
          failures.push(`${shown}: link points to a directory, not a file`);
          continue;
        }

        if (rawAnchor && resolved.endsWith(".md")) {
          const anchor = decodeURIComponent(rawAnchor);
          let anchors = anchorCache.get(resolved);
          if (!anchors) {
            anchors = anchorsOf(resolved);
            anchorCache.set(resolved, anchors);
          }
          if (!anchors.has(anchor)) {
            failures.push(`${shown}: anchor #${anchor} not found`);
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("the reference index links every reference page", () => {
    const index = join(ROOT, "docs", "reference", "README.md");
    const targets = new Set(
      linksIn(index).map((link) => {
        const pathPart = link.target.split("#", 1)[0];
        return pathPart === "" ? index : resolve(dirname(index), decodeURIComponent(pathPart));
      }),
    );

    const pages = readdirSync(join(ROOT, "docs", "reference"))
      .filter((name) => name.endsWith(".md") && name !== "README.md")
      .map((name) => join(ROOT, "docs", "reference", name));

    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(targets.has(page), `docs/reference/README.md does not link ${relative(ROOT, page)}`).toBe(true);
    }
  });
});
