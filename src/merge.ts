import { diff3Merge } from "node-diff3";

export type MergeResult =
  /** Both edits combined without overlap. */
  | { clean: true; text: string }
  /** The edits overlap. `withMarkers` holds both sides between conflict markers. */
  | { clean: false; withMarkers: string };

/**
 * Three-way merge of a Markdown note, line by line. Line endings follow the
 * local file. Lines that both sides inserted at the same place are kept, the
 * local lines first, so two appends to a journal do not conflict.
 *
 * YAML frontmatter is merged key by key. Lists (`[a, b]` or one `- item` per
 * line) merge item by item. When both sides changed the same single-line
 * value, the local value wins, so a plugin that stamps a "modified:" key on
 * every save does not cause a conflict.
 */
export function mergeNote(base: string, local: string, remote: string): MergeResult {
  const eol = local.includes("\r\n") ? "\r\n" : "\n";
  const [b, l, r] = [base, local, remote].map(normaliseEol);

  if (l === r) return { clean: true, text: restoreEol(l, eol) };
  if (b === l) return { clean: true, text: restoreEol(r, eol) };
  if (b === r) return { clean: true, text: restoreEol(l, eol) };

  const parts = [b, l, r].map(splitFrontmatter);
  const [bp, lp, rp] = parts;
  if (bp && lp && rp) {
    const frontmatter = mergeFrontmatter(bp.frontmatter, lp.frontmatter, rp.frontmatter);
    if (frontmatter !== undefined) {
      const body = mergeLines(bp.body, lp.body, rp.body);
      if (body.clean) return { clean: true, text: restoreEol(frontmatter + body.text, eol) };
      return { clean: false, withMarkers: restoreEol(frontmatter + body.withMarkers, eol) };
    }
  }

  const whole = mergeLines(b, l, r);
  return whole.clean
    ? { clean: true, text: restoreEol(whole.text, eol) }
    : { clean: false, withMarkers: restoreEol(whole.withMarkers, eol) };
}

function normaliseEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function restoreEol(text: string, eol: string): string {
  return eol === "\n" ? text : text.replace(/\n/g, eol);
}

function mergeLines(base: string, local: string, remote: string): MergeResult {
  const regions = diff3Merge(local.split("\n"), base.split("\n"), remote.split("\n"), { excludeFalseConflicts: true });
  const merged: string[] = [];
  const marked: string[] = [];
  let clean = true;
  for (const region of regions) {
    if (region.ok) {
      merged.push(...region.ok);
      marked.push(...region.ok);
    } else if (region.conflict.o.length === 0) {
      // Both sides inserted lines at the same place and removed nothing: keep both.
      merged.push(...region.conflict.a, ...region.conflict.b);
      marked.push(...region.conflict.a, ...region.conflict.b);
    } else {
      clean = false;
      marked.push("<<<<<<< this device", ...region.conflict.a, "=======", ...region.conflict.b, ">>>>>>> other device");
    }
  }
  return clean ? { clean: true, text: merged.join("\n") } : { clean: false, withMarkers: marked.join("\n") };
}

interface FrontmatterSplit {
  /** The frontmatter block including both "---" lines and the newline after the closing one. */
  frontmatter: string;
  body: string;
}

function splitFrontmatter(text: string): FrontmatterSplit | undefined {
  if (!text.startsWith("---\n")) return undefined;
  const close = text.indexOf("\n---", 3);
  if (close < 0) return undefined;
  let end = close + 4;
  if (text[end] === "\n") end += 1;
  else if (end !== text.length) return undefined;
  return { frontmatter: text.slice(0, end), body: text.slice(end) };
}

interface FrontmatterEntry {
  key: string;
  lines: string[];
}

/** Top-level keys with their continuation lines. Undefined when the block is not simple YAML. */
function parseFrontmatter(block: string): FrontmatterEntry[] | undefined {
  const inner = block.replace(/^---\n/, "").replace(/\n?---\n?$/, "");
  if (inner === "") return [];
  const entries: FrontmatterEntry[] = [];
  const seen = new Set<string>();
  for (const line of inner.split("\n")) {
    const match = /^([^\s#'"-][^:]*):(\s|$)/.exec(line);
    if (match) {
      const key = match[1].trim();
      if (seen.has(key)) return undefined;
      seen.add(key);
      entries.push({ key, lines: [line] });
    } else if (entries.length > 0 && (line === "" || /^\s/.test(line) || line.startsWith("- "))) {
      entries[entries.length - 1].lines.push(line);
    } else {
      return undefined;
    }
  }
  return entries;
}

function mergeFrontmatter(base: string, local: string, remote: string): string | undefined {
  if (local === remote) return local;
  if (base === local) return remote;
  if (base === remote) return local;
  const [b, l, r] = [base, local, remote].map(parseFrontmatter);
  if (!b || !l || !r) return undefined;
  const value = (entries: FrontmatterEntry[], key: string) => entries.find((entry) => entry.key === key)?.lines.join("\n");

  const out: string[] = [];
  const keys = [...l.map((entry) => entry.key), ...r.map((entry) => entry.key).filter((key) => !l.some((entry) => entry.key === key))];
  for (const key of keys) {
    const bv = value(b, key);
    const lv = value(l, key);
    const rv = value(r, key);
    let chosen: string | undefined;
    if (lv === rv) chosen = lv;
    else if (lv === bv) chosen = rv;
    else if (rv === bv) chosen = lv;
    else {
      const both = mergeValue(key, bv, lv, rv);
      if (both === null) return undefined;
      chosen = both;
    }
    if (chosen !== undefined) out.push(chosen);
  }
  return out.length === 0 ? "---\n---\n" : `---\n${out.join("\n")}\n---\n`;
}

/**
 * One key that both sides changed in different ways. Lists merge item by item.
 * A single-line value takes the local value. Other multi-line values merge
 * line by line. Null means the change overlaps, and the caller merges the
 * whole note instead (which gives a conflict copy).
 */
function mergeValue(key: string, base: string | undefined, local: string | undefined, remote: string | undefined): string | undefined | null {
  // A key deleted on one side and changed on the other.
  if (local === undefined || remote === undefined) return null;
  const [b, l, r] = [base, local, remote].map((value) => (value === undefined ? undefined : flowList(value)));
  if (l && r && (b || base === undefined)) {
    return `${key}: [${mergeItems(b ?? [], l, r).join(", ")}]`;
  }
  if (!local.includes("\n") && !remote.includes("\n")) return local;
  const lines = mergeLines(base ?? `${key}:`, local, remote);
  return lines.clean ? lines.text : null;
}

/** The items of a one-line flow list such as `tags: [a, "b c"]`. Undefined for any other value. */
function flowList(value: string): string[] | undefined {
  const match = /^[^:]*:\s*\[(.*)\]\s*$/.exec(value);
  if (!match || value.includes("\n")) return undefined;
  const inner = match[1].trim();
  if (inner === "") return [];
  // Commas or brackets inside quotes or nested lists need a real YAML parser.
  if (/[[\]{}]/.test(inner) || (/["']/.test(inner) && /["'][^"']*,[^"']*["']/.test(inner))) return undefined;
  return inner.split(",").map((item) => item.trim());
}

/** Local order first, then the remote additions; an item removed on either side is removed. */
function mergeItems(base: string[], local: string[], remote: string[]): string[] {
  const removedRemotely = new Set(base.filter((item) => !remote.includes(item)));
  const out = local.filter((item) => !removedRemotely.has(item));
  for (const item of remote) if (!base.includes(item) && !out.includes(item)) out.push(item);
  return out;
}

const CONFLICT_SUFFIX = / \(conflict, [^()]*, \d{4}-\d{2}-\d{2} \d{4}\)( \d+)?\.md$/;

export function isConflictCopyPath(path: string): boolean {
  return CONFLICT_SUFFIX.test(path);
}

/**
 * The path of the conflict copy for one remote version. The name depends only
 * on the note, the writer and the remote version's time, so the same conflict
 * always maps to the same file and is not copied twice.
 */
export function conflictCopyPath(path: string, device: string, remoteMtime: number, attempt = 0): string {
  const stem = path.replace(/\.md$/, "");
  const when = new Date(remoteMtime);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}${pad(when.getMinutes())}`;
  const safeDevice = (device || "other device").replace(/[\\/:*?"<>|()#^[\]]/g, "-").trim() || "other device";
  return `${stem} (conflict, ${safeDevice}, ${stamp})${attempt > 0 ? ` ${attempt + 1}` : ""}.md`;
}
