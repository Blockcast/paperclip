import path from "node:path";
import { extractReferencedSharedDocPaths, sharedDocSourceRoots } from "@paperclipai/adapter-opencode-local/server";

/**
 * PEN-3329 — carry the shared docs an agent's `AGENTS.md` tells it to read
 * (`docs/<name>.md`) into the pod's workspace.
 *
 * `collectSharedDocs` reads them on the server and the pod writes them, in every
 * isolation mode. The rest of this comment is about `run` isolation, where a workspace
 * that already had them would still not carry them across, and the gap is silent.
 *
 * A run-isolated pod bootstraps with `git clone --shared` from the execution workspace,
 * and **a clone carries tracked objects only**. The materialized docs are untracked by
 * construction — Paperclip even appends them to `info/exclude` so the workspace does not
 * read as dirty — so not one of them crosses. The fallback branch of that same bootstrap
 * (`rm -rf` + `mkdir -p`, taken when the source cwd is not a repository) is worse still:
 * the pod's cwd is an empty directory, so every `Read: docs/<name>.md` in the agent's
 * instructions resolves to nothing.
 *
 * Note the failure signature this leaves, because it is the reason the obvious check does
 * not work: Paperclip writes a `# Missing Shared Documentation: <path>` placeholder when a
 * doc cannot be resolved, so "assert no placeholder" **passes** against a directory where
 * the file is simply absent. Existence has to be asserted directly, which is what the
 * verdict lines emitted below do.
 *
 * The set is DECLARED rather than discovered. Copying `docs/` wholesale would overwrite
 * the clone's *tracked* docs with the base checkout's working-tree copies — a base that
 * may sit on an entirely different branch — so only the exact paths the server reports
 * are copied, and only where nothing already exists at the destination.
 */

/** What the server reports on `context.paperclipSharedDocs`. */
export type SharedDocOverlay = {
  /**
   * Execution workspace the docs were materialized into.
   *
   * Retained, but no longer the delivery mechanism for a run-isolated pod — see
   * `contents` below. Still used by the fallback copy, which is correct for any pod that
   * does mount this directory.
   */
  sourceCwd: string;
  /** Repo-relative POSIX paths under `docs/`. */
  paths: string[];
  /**
   * Document bodies, keyed by the same repo-relative path.
   *
   * THE SOURCE PATH CANNOT CROSS INTO A RUN-ISOLATED POD, AND THAT IS BY DESIGN.
   * Measured 2026-10-29 from a live `isolation-mode: run` pod carrying the first fix:
   * every one of the 14 declared docs was reported absent, because `sourceCwd`
   * (`/paperclip/instances/default/projects/...`) does not exist inside the pod at all.
   * `/paperclip/instances/default` is an `emptyDir`, and only named PVC subPaths
   * (`skills/`, `run-logs/`, `prompt-cache/`, `work/`, `wt/`) are re-mounted over it —
   * the projects tree is not among them. Not mounting the server's workspace is the
   * property `run` isolation exists to enforce, so the first fix was asking the pod for
   * something it must not have.
   *
   * So the content travels instead of a path to it: the server reads each body and the
   * adapter stages it as a per-Job Secret volume, the same way `mcp.json` is staged
   * "regardless of size" (BLO-17980/BLO-17973). A value delivered this way is
   * mount-shape-independent, which is exactly the dimension the path-based attempt was
   * fragile on.
   *
   * Optional, so an older server paired with a newer adapter degrades to the path copy
   * rather than failing: the two deploy on different cadences.
   */
  contents?: Record<string, string>;
};

/**
 * `extractReferencedSharedDocPaths` already constrains these server-side, so this is
 * defence in depth rather than the only gate — but the value arrives on the adapter
 * context and is turned into both shell and filesystem writes, so it is re-checked here
 * rather than trusted across the boundary.
 *
 * The accepted charset is deliberately narrower than "safe to quote". It excludes every
 * character `.git/info/exclude` treats as a pattern (`* ? [ ] \ ! #`), which is what lets
 * the generated script append `/<path>` as a literal exclude entry with no escaping.
 */
const SHARED_DOC_PATH_PATTERN = /^docs\/[A-Za-z0-9][A-Za-z0-9._/-]*\.md$/;

export function isSafeSharedDocPath(candidate: unknown): candidate is string {
  if (typeof candidate !== "string") return false;
  if (!SHARED_DOC_PATH_PATTERN.test(candidate)) return false;
  // `..` cannot be spelled with the charset above *except* as a path segment, which the
  // pattern does admit (`docs/../x.md`). Reject it explicitly rather than relying on the
  // pattern to have excluded it.
  return !candidate.split("/").includes("..");
}

/** Returns null when the context carries no usable overlay, so callers emit nothing. */
export function parseSharedDocOverlay(raw: unknown): SharedDocOverlay | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sourceCwd = typeof record.sourceCwd === "string" ? record.sourceCwd.trim() : "";
  // An absolute source is required: the copy runs with the pod's cwd already moved to the
  // run workspace, so a relative source would resolve against the destination.
  if (!sourceCwd.startsWith("/")) return null;
  const rawPaths = Array.isArray(record.paths) ? record.paths : [];
  // Bodies are keyed by the same repo-relative path, and both the key and the value are
  // re-checked here: the key against the same charset as `paths` (it becomes a Secret
  // projection path), the value as a string (it becomes a file). A body that is not a
  // string is dropped rather than coerced — "undefined" is not a document.
  const rawContents =
    record.contents && typeof record.contents === "object" && !Array.isArray(record.contents)
      ? (record.contents as Record<string, unknown>)
      : {};
  const contents: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawContents)) {
    if (!isSafeSharedDocPath(key)) continue;
    if (typeof value !== "string") continue;
    contents[key] = value;
  }
  // A doc the server sent a body for is deliverable even if it is absent from `paths`,
  // and vice versa, so the declared set is the union. Sorted for a stable pod command:
  // the command string feeds the prompt cache key, so an unstable order would miss.
  const paths = [...new Set([...rawPaths.filter(isSafeSharedDocPath), ...Object.keys(contents)])].sort(
    (left, right) => left.localeCompare(right),
  );
  if (paths.length === 0) return null;
  return { sourceCwd, paths, ...(Object.keys(contents).length > 0 ? { contents } : {}) };
}

const MAX_DOC_BYTES = 128 * 1024;
const MAX_TOTAL_DOC_BYTES = 512 * 1024;

/**
 * Read the docs the instructions name, for delivery in the Job's Secret. The
 * server does not write them into the workspace: the agent controls that tree,
 * so a link in it would decide where the write lands.
 *
 * Looked up beside the instructions and then upwards, as far as the company's
 * own directory. A doc that is missing, refused by `read`, or over budget stays
 * in `paths`, so the pod log names it as not delivered.
 */
export async function collectSharedDocs(input: {
  instructions: string;
  instructionsDir: string;
  companyDir: string;
  sourceCwd: string;
  read: (file: string) => Promise<string>;
}): Promise<SharedDocOverlay | null> {
  const paths = extractReferencedSharedDocPaths(input.instructions).filter(isSafeSharedDocPath);
  if (paths.length === 0) return null;
  const contents: Record<string, string> = {};
  let total = 0;
  for (const docPath of paths) {
    for (const root of sharedDocSourceRoots(input.instructionsDir, input.companyDir)) {
      const body = await input.read(path.join(root, docPath)).catch(() => null);
      if (body === null) continue;
      const size = Buffer.byteLength(body, "utf8");
      if (size <= MAX_DOC_BYTES && total + size <= MAX_TOTAL_DOC_BYTES) {
        contents[docPath] = body;
        total += size;
      }
      break;
    }
  }
  return { sourceCwd: input.sourceCwd, paths, contents };
}

/** Where the staged Secret is mounted in the pod. Not under any other mount path. */
export const SHARED_DOC_SECRET_MOUNT_PATH = "/tmp/paperclip-shared-docs";

/** The Secret volume name, shared by the volume and its mount. */
export const SHARED_DOC_SECRET_VOLUME_NAME = "shared-docs-secret";

export type SharedDocSecretProjection = {
  /** `stringData` for the Secret: one entry per carried document. */
  data: Record<string, string>;
  /** `items` for the Secret volume, projecting each key back to its repo-relative path. */
  items: Array<{ key: string; path: string }>;
};

/**
 * Turns the carried bodies into a Secret plus the projection that restores their layout.
 *
 * Keys are positional (`doc-0`, `doc-1`, …) rather than derived from the path. A Secret
 * key may only contain `[-._a-zA-Z0-9]`, so a path has to be transformed to be usable as
 * one — and the obvious transform (`/` → `__`) is NOT injective over the charset
 * `isSafeSharedDocPath` admits: `docs/a/b.md` and `docs/a__b.md` are both legal and would
 * collide on one key, silently delivering one document's body under the other's name.
 * A positional key cannot collide, and `items[].path` carries the real layout anyway, so
 * nothing is lost by not encoding it twice.
 *
 * Returns null when nothing is carried, so callers stage no Secret at all.
 */
export function buildSharedDocSecretProjection(overlay: SharedDocOverlay): SharedDocSecretProjection | null {
  const contents = overlay.contents;
  if (!contents) return null;
  const data: Record<string, string> = {};
  const items: Array<{ key: string; path: string }> = [];
  // Drive from `paths` (already sorted and safe) so key assignment is deterministic for a
  // given overlay rather than dependent on object insertion order.
  for (const docPath of overlay.paths) {
    const body = contents[docPath];
    if (typeof body !== "string") continue;
    const key = `doc-${items.length}`;
    data[key] = body;
    items.push({ key, path: docPath });
  }
  if (items.length === 0) return null;
  return { data, items };
}

/**
 * Shell functions both steps below use. `<dir>` is the workspace, `<doc>` a path in it.
 *
 *   * `__pcdoc_linked <dir> <doc>`: whether a directory on the way to the doc is a link.
 *   * `__pcdoc_tracked <dir> <doc>`: whether git tracks it.
 *   * `__pcdoc_exclude <dir> <doc>`: adds it to `info/exclude`, relative to the top of the
 *     repository and escaped. `--git-path` because in a linked worktree `.git` is a file
 *     and the exclude list is in the shared git directory. Does nothing outside a repository.
 */
const DOC_SHELL_FUNCTIONS = [
  `__pcdoc_linked() { __pcd_up="$(dirname "$2")"; while [ "$__pcd_up" != . ] && [ "$__pcd_up" != / ]; do [ -L "$1/$__pcd_up" ] && return 0; __pcd_up="$(dirname "$__pcd_up")"; done; return 1; };`,
  `__pcdoc_tracked() { [ -n "$(git -C "$1" ls-files -- "$2" 2>/dev/null)" ]; };`,
  `__pcdoc_exclude() { __pcd_ex="$(git -C "$1" rev-parse --path-format=absolute --git-path info/exclude 2>/dev/null)" || return 0;`,
  `__pcd_en="$(printf '/%s%s' "$(git -C "$1" rev-parse --show-prefix 2>/dev/null)" "$2" | sed 's/[][*?\\!# ]/\\\\&/g')";`,
  `grep -qxF -e "$__pcd_en" "$__pcd_ex" 2>/dev/null && return 0;`,
  `mkdir -p "$(dirname "$__pcd_ex")" 2>/dev/null; [ -z "$(tail -c 1 "$__pcd_ex" 2>/dev/null)" ] || echo >> "$__pcd_ex"; printf '%s\\n' "$__pcd_en" >> "$__pcd_ex"; } 2>/dev/null;`,
].join(" ");

/**
 * Builds the bootstrap step, or `""` when there is nothing to carry.
 *
 * Every property below is load-bearing:
 *
 *   * **Never overwrites**, except its own kind of placeholder. `[ -e ] || [ -L ]`
 *     short-circuits, so a doc the clone already carries as a tracked file keeps the
 *     cloned revision's content. `-L` is tested as well as `-e` because `-e` follows
 *     symlinks, so a tracked *dangling* symlink reads as absent. A regular file whose first
 *     line is the `# Missing Shared Documentation:` heading for this very path is what
 *     Paperclip leaves in a workspace when a doc cannot be found; it is replaced once the
 *     doc is delivered. So is an untracked, unchanged copy of the company's doc, which
 *     `buildCompanyDocsShell` added in an earlier run: the bundle's own doc comes first.
 *   * **Never writes through a symlinked directory.** `docs/` can be a link, for example
 *     to the company's shared docs, and a write into it would land outside this run's
 *     workspace. So each destination's ancestors are checked, and a symlinked one is
 *     reported and stepped over.
 *   * **Never fails the run.** A missing source, an unwritable destination and a
 *     read-only `.git` are each reported on stderr and stepped over. The whole step ends
 *     `true`, so a caller can splice it into a `&&`/`|| exit` chain without the pod's
 *     startup becoming contingent on documentation.
 *   * **Re-excludes what it copies.** The clone gets a fresh `.git`, so the base's
 *     `info/exclude` entries do not come with it. Without re-adding them the copied docs
 *     read as new untracked files in the run workspace, where a broad `git add -A` would
 *     commit all of them into the agent's PR (the BLO-22984 failure, re-created one layer
 *     down). Skipped when there is no `.git`, which is the fallback branch's empty
 *     cwd — nothing there can stage a file either.
 *   * **States its verdict.** Absence and placeholder content are both reported, so the
 *     pod log answers "did the docs arrive" without re-deriving it from the workspace.
 */
export function buildSharedDocOverlayShell(input: {
  overlay: SharedDocOverlay;
  workspaceRoot: string;
  quote: (value: string) => string;
  /**
   * Directory the documents are read from inside the POD.
   *
   * Pass the Secret mount when one is staged. Omitted, this falls back to
   * `overlay.sourceCwd` — the server-side path — which is only readable from a pod that
   * mounts the execution workspace. A run-isolated pod does not, which is the whole of
   * PEN-3329's second round; see the `contents` field above.
   */
  sourceDir?: string;
  /** The company's docs in the pod, where the workspace can have copies of them. */
  companyDocsDir?: string;
}): string {
  const { overlay, workspaceRoot, quote } = input;
  if (!workspaceRoot || overlay.paths.length === 0) return "";
  const sourceDir = input.sourceDir?.trim() || overlay.sourceCwd;
  if (!sourceDir.startsWith("/")) return "";
  const src = "$__pcdocs_src/$__pcdoc";
  const dst = "$__pcdocs_dst/$__pcdoc";
  return [
    DOC_SHELL_FUNCTIONS,
    `__pcdocs_src=${quote(sourceDir)};`,
    `__pcdocs_dst=${quote(workspaceRoot)};`,
    `__pcdocs_company=${quote(input.companyDocsDir ?? "")};`,
    `for __pcdoc in ${overlay.paths.map(quote).join(" ")}; do`,
    // `-L` as well as `-e`: `-e` follows symlinks, so a dangling one reads as absent.
    // Either shape means "something is already here" and must not be touched, unless it is
    // the placeholder for exactly this path.
    `if [ -f "${dst}" ] && [ ! -L "${dst}" ] && [ "$(head -n 1 "${dst}" 2>/dev/null)" = "# Missing Shared Documentation: $__pcdoc" ]; then :;`,
    `elif [ -n "$__pcdocs_company" ] && [ -f "${dst}" ] && [ ! -L "${dst}" ] && cmp -s "${dst}" "$__pcdocs_company/\${__pcdoc#docs/}" && ! __pcdoc_tracked "$__pcdocs_dst" "$__pcdoc"; then :;`,
    `elif [ -e "${dst}" ] || [ -L "${dst}" ]; then continue; fi;`,
    // Walk the destination's ancestors under the workspace root and refuse to write when
    // any of them is a symlink: the copy would land outside this run, in whatever shared
    // directory the link points at.
    `if __pcdoc_linked "$__pcdocs_dst" "$__pcdoc"; then echo "[paperclip] shared doc $__pcdoc is absent under a symlinked docs/ directory; not copying, because that would write into the shared directory the link points at" >&2; continue; fi;`,
    `if [ ! -f "${src}" ]; then echo "[paperclip] shared doc $__pcdoc was not delivered to this pod; the run workspace will not have it" >&2; continue; fi;`,
    `if mkdir -p "$(dirname "${dst}")" && cp -- "${src}" "${dst}"; then`,
    `__pcdoc_exclude "$__pcdocs_dst" "$__pcdoc";`,
    `case "$(head -n 1 "${dst}" 2>/dev/null)" in "# Missing Shared Documentation:"*) echo "[paperclip] shared doc $__pcdoc is a Paperclip placeholder, not the real document; its source did not resolve on the server" >&2 ;; "") echo "[paperclip] shared doc $__pcdoc arrived empty" >&2 ;; esac;`,
    `else echo "[paperclip] shared doc $__pcdoc could not be copied into the run workspace" >&2; fi;`,
    `done;`,
    // The loop's status is the last iteration's; a reported-and-stepped-over failure must
    // not become this step's exit code.
    `true`,
  ].join(" ");
}

/**
 * Adds the company's other docs to the workspace of an external bundle, as copies. They
 * are referenced only from inside another doc, so they are never declared.
 *
 * Two steps, because the overlay creates `docs/` in between. Run both in the workspace.
 *
 *   * `check`: whether the checkout has no docs of its own, so that the company's are not
 *     mixed with a project's. In a repository that means nothing in `docs/` but ignored
 *     files, such as the ones Paperclip added before. A `docs` that is a link is left alone.
 *   * `add`: per file, never through a link and never over something that is there. The
 *     exception is the company's own older copy: it is refreshed when the company's doc is
 *     newer. A copy is excluded from git status, and the exclude entry tells it apart.
 *
 * Copies and not links: a link whose doc is deleted later would make another writer create
 * the file in the company's directory. Neither step fails the run.
 */
export function buildCompanyDocsShell(input: {
  companyDocsDir: string;
  declared: string[];
  quote: (value: string) => string;
}): { check: string; add: string } {
  const { companyDocsDir, declared, quote } = input;
  const check = [
    `__pcdocs_add=0; if [ -L docs ]; then :;`,
    `elif git rev-parse --git-dir >/dev/null 2>&1; then [ -n "$(git ls-files -co --exclude-standard -- docs 2>/dev/null | head -n 1)" ] || __pcdocs_add=1;`,
    `elif [ ! -e docs ]; then __pcdocs_add=1; fi`,
  ].join(" ");
  const add = [
    `if [ "$__pcdocs_add" = 1 ] && [ -d ${quote(companyDocsDir)} ]; then ( ${DOC_SHELL_FUNCTIONS}`,
    `__pcd=${quote(companyDocsDir)};`,
    `( cd "$__pcd" && find . ! -type d ) | while IFS= read -r __pcf; do __pcf="docs/\${__pcf#./}"; __pcs="$__pcd/\${__pcf#docs/}";`,
    ...(declared.length > 0 ? [`case "$__pcf" in ${declared.map(quote).join("|")}) continue ;; esac;`] : []),
    `__pcdoc_linked . "$__pcf" && continue;`,
    `if [ -e "$__pcf" ] || [ -L "$__pcf" ]; then`,
    `[ -f "$__pcf" ] && [ ! -L "$__pcf" ] && [ "$__pcs" -nt "$__pcf" ] && git check-ignore -v -- "$__pcf" 2>/dev/null | grep -q "info/exclude:" || continue; fi;`,
    `mkdir -p "$(dirname "$__pcf")" && cp -- "$__pcs" "$__pcf" && __pcdoc_exclude . "$__pcf";`,
    `done ) || echo "[paperclip] could not add the company docs to the workspace" >&2; fi; true`,
  ].join(" ");
  return { check, add };
}
