# Milkup Outline

An independently packaged, read-only Worker plugin. The host knows only its normal
manifest contributions and the public `@milkup/plugin-sdk` contract; it contains no
outline registration or outline-specific document access.

## Features and limits

- H1–H6 hierarchy, per-heading collapse/expand, and collapse/expand all controls.
- Click a heading to navigate to its source offset in the indexed document version.
  Changing documents, editing or disabling the plugin cancels outstanding navigation.
- On hosts with controlled-tree keyboard support, use one tree Tab stop, arrow
  keys for visible-row navigation and folding, and Home/End to request the first
  or last visible heading across virtual ranges. The host retains focus only
  while the document/version and latest keyboard intent remain current.
- Current-heading highlighting and a visible collapsed ancestor when appropriate.
- Document identity/version, active line and source/live mode come from public UI
  lifecycle snapshots. Edits and document switches invalidate stale scans.
- Explicit empty, loading and failure states.
- Builds a complete heading index in the background for each document/version,
  scanning consecutive 4,096-line ranges, including ATX and Setext headings.
- Persists compact metadata in 128-record pages, titles in byte-packed pages
  (at most 256 titles), and a 32-way visibility tree through the public temporary-store
  API. A shared cache holds at most 24 pages, each at most 64 KiB. Global folds
  reset a lazy epoch without rewriting the tree; individual folds update only
  bounded tree paths and their own metadata. Visible-row lookup batches at most
  16 ranks and prefetches at most four pages per storage call, including sparse
  roots after collapsing the whole tree. At most two read calls overlap; both
  finish before cache updates proceed in their original order. The 24-page cache
  is unchanged; at most eight response pages hold 512 KiB of serialized UTF-8
  payload transiently (this is not a bound on JavaScript heap or process RSS).
  The 500-row limit applies only to DOM rendering; there is no
  16,384-line index limit and no all-heading array in memory.
- Collapse state and ancestors work across page boundaries; collapse all also
  applies to headings indexed later. A cancelled scan leaves the indexed portion
  navigable with an incomplete status. Retry starts a new indexing session.
- Rapid edits debounce indexing startup; an obsolete store is disposed before a
  new one is created. Actions from earlier document versions/sessions are rejected.
- Passive scan progress refreshes share a fixed 100 ms window, without restarting
  the window for each event. First headings, terminal states and user interactions
  refresh immediately; document/version changes and disposal cancel stale timers.
- Indexing progress and incomplete/cancelled/failed states remain explicit. A
  storage quota failure never masquerades as a complete outline. The host enforces
  a 256 MiB charged limit per temporary store and a shared 512 MiB limit. Pages are
  temporary indexes, not recovery copies; interrupted-session pages still count
  against the shared quota, without deleting another possibly active owner.
- Requires only `document:read`. No private host imports, internal store access,
  DOM access, filesystem permission or network permission.

## Host compatibility and bundled updates

After a full scan, the Worker can reuse the root headings across global
collapse operations. It retains only a complete list that fits in a single
rendered window with up to 32,768 UTF-16 title units. Individual folds still
use the paged hierarchy. Each session owns its own list and computes the
active ancestor from the current caret.

Outline combines the Worker row cache with batched index reads. If every
heading is visible, its visible rank is its ordinal. Folded ranges with hidden
headings still use the visibility tree. Adjacent rows on one page share a lookup
within a batch. Obsolete range requests finish their current batch before
stopping. An incomplete range is discarded, and storage failures still surface.

Outline 1.3.11 resolves a click from the committed window when the document,
index generation and heading identity match. A successful jump can update the
active rank without fetching the same rows again. A hidden heading still needs
its ancestors checked before navigation. Sidebar focus and blur notifications
leave the pending scroll destination for the next visible render.

Outline 1.3.8 introduced one immutable set of row descriptions in the Worker.
During a pending range change it can return the current rows again when the
document, session, selection, view, active heading and displayed range are
unchanged. Focused or hidden panels and incomplete snapshots rebuild rows.
The host still receives the full panel and owns focus and command dispatch.
The new range is prepared and published on the existing schedule.

Outline 1.3.6 introduced the optional `plugin-tree-retain-rows-v1` class only to
complete virtual trees. Command IDs, payloads, permissions and the SDK range stay
the same. A compatible older host accepts the ordinary class attribute and
rebuilds the rows on a window change. On a newer host, Outline 1.3.5 and earlier
omit the hint and use that same path. An unversioned hint also uses the full
render path.

The paired desktop host can offer the 1.3.11 archive to installations with
reviewed bundled receipts for 1.3.4, 1.3.5 or 1.3.6. The existing user enable
flow stages the update. Restarting alone does not opt the user into an outline
upgrade. Local installs and removed copies retain existing catalog protections.

## Independent build

Copy this entire directory to any location outside the Milkup checkout. Keep
`package.json`, `tsconfig.json`, `plugin.json`, `src/*.ts` and `scripts/build.mjs`.
Tests are development-only and are not needed to build the package.

Outline 1.3.11 uses the public SDK 0.3.8. Its manifest requires
`>=0.3.8 <0.4.0` for version-bound source navigation. The v2 checkout
provides the SDK as a local archive.

```sh
# Run once in the host checkout to produce the public SDK distribution.
cd packages/plugin-sdk
npm pack --ignore-scripts --pack-destination /absolute/sdk-output

# Run in the copied standalone plugin directory. This installs the public SDK
# archive and the declared TypeScript/esbuild tools; no workspace links are needed.
# Replace the development SDK dependency in this external copy and retain its lock.
npm install --save-dev --save-exact /absolute/sdk-output/milkup-plugin-sdk-0.3.8.tgz
npm run check
npm run build

# Optional: run the copied source tests using an independently installed test tool.
npm install --save-dev --save-exact vitest@3.2.6
npx --no-install vitest run src/plugin.test.ts src/outline-index.test.ts
```

The plugin owns its TypeScript configuration; it does not extend the host's config.
The build requires matching versions in `plugin.json` and `package.json`.
It checks that imports come only from local plugin source or the public SDK,
then rejects any residual imports in the ESM output. Outputs:

- `dist/plugin.js`: one self-contained ESM module with its default plugin export.
- `dist/milkup.outline-1.3.11.milkup-plugin`: JSON archive containing the manifest and
  UTF-8 module, using the host's standard `milkup-plugin` version 1 archive format.
- `dist/build-meta.json`: esbuild input/output inventory for auditing dependencies.

No new repository, registry publication or host source modification is needed.
Keep the SDK archive hash, copied sources, external package manifest and lock,
tool versions, build/test logs, metafile and archive hash with a build proof.
The repository's common external-build script also includes outline, but labels
its current dependency policy `legacy-non-frozen`: it replaces development
dependencies in the copied manifest. A successful independent build is not a
claim that the original source package supplies a frozen dependency lock.

## Install, enable, disable, uninstall

1. In Milkup choose `菜单 > 插件 > 安装本地插件`.
2. Select `dist/milkup.outline-1.3.11.milkup-plugin`.
3. Review the manifest and enable `Milkup Outline`.
4. Open a Markdown document and use the sidebar panel.
5. Disable the plugin in the same manager to remove its UI and stop its Worker.
6. Uninstall it through the manager to remove the installed copy. Documents and
   ordinary host editing remain usable without the plugin.

The package can be installed under a different manifest identity without changing
host code. The host resolves the declared UI and commands through its generic
plugin registry. Keep command IDs local to the package; the manager provides the
plugin namespace.

## Public API and trust

The source imports only `@milkup/plugin-sdk`. See that package's README for lifecycle,
controlled rendering, virtual list attributes, bounded scan events and capability
contracts. `definePlugin` performs typing without registration; activation receives
only the brokered host APIs. Pending work is cancelled during lifecycle cleanup.

Install only locally reviewed, trusted code. Worker separation and controlled UI do
not provide a complete malicious-code sandbox. This plugin does not require
additional credentials, security exceptions or persistent permissions.
