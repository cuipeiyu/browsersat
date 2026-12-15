// Align the live bookmark tree to a wanted snapshot, node by node, keyed by
// GUID. Nodes whose GUID matches and whose content/position already match are
// never touched, so bookmark identities stay stable across restores.
//
// Semantics per folder (roots themselves are fixed containers and are never
// moved or deleted):
//   1. remove children whose GUID does not exist ANYWHERE in the wanted tree
//      (the global check is what makes cross-folder moves safe: a node that is
//      temporarily in the wrong folder survives until its target folder pulls
//      it over)
//   2. walk the wanted children in order and make the local list match:
//      update title/url when different, move when out of place, create when
//      missing — after each step the children up to that index are correct
//
// `dateAdded` is intentionally not restored: the bookmarks API cannot set it.

import { isUrlNode } from './snapshot.js';

/**
 * @param {object} wantRoots map of rootId → wanted root node (from a snapshot)
 * @param {object} [opts] `{ prune: true }` (default) also removes local nodes
 *   that are absent from the wanted tree. With `prune: false` nothing is
 *   deleted: missing wanted nodes are created and matched nodes are updated,
 *   which merges the wanted tree into the existing one (first-sync merge).
 * @returns {Promise<{created:number, updated:number, moved:number, removed:number}>}
 */
export async function alignTree(wantRoots, opts = {}) {
  const prune = opts.prune !== false;
  const ops = { created: 0, updated: 0, moved: 0, removed: 0 };
  const [tree] = await chrome.bookmarks.getTree();
  const localRoots = tree.children ?? [];
  const claimed = new Set();

  const wantGuids = collectGuids(wantRoots);

  for (const wantRoot of Object.values(wantRoots)) {
    // Permanent roots are matched by GUID first (Chrome assigns stable,
    // well-known GUIDs to them). Some Chromium builds omit guid entirely,
    // so fall back to matching by title, then by unclaimed tree order
    // (permanent roots always come in bar → other → mobile order).
    let localRoot = (wantRoot.guid && localRoots.find((c) => c.guid === wantRoot.guid))
      || localRoots.find((c) => !claimed.has(c.id) && (c.title ?? '') === (wantRoot.title ?? ''))
      || localRoots.find((c) => !claimed.has(c.id));
    if (!localRoot) {
      console.warn('[browsersat] no local root to pair with snapshot root:', wantRoot.title);
      continue;
    }
    claimed.add(localRoot.id);
    await alignChildren(localRoot.id, wantRoot, wantGuids, ops, prune);
  }
  return ops;
}

function collectGuids(wantRoots) {
  const guids = new Set();
  const walk = (node) => {
    if (node.guid) guids.add(node.guid);
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of Object.values(wantRoots)) walk(root);
  return guids;
}

/**
 * Node identity: GUID equality when both sides carry one; otherwise content
 * equality (URL for url nodes, title for folders). The content fallback keeps
 * alignment working with snapshots from browsers that do not expose guid.
 */
function sameNode(child, want) {
  if (child.guid && want.guid) return child.guid === want.guid;
  if (isUrlNode(want)) return isUrlNode(child) && child.url === want.url;
  return !isUrlNode(child) && (child.title ?? '') === (want.title ?? '');
}

function hasHome(child, wantChildren, wantGuids) {
  if (child.guid && wantGuids.has(child.guid)) return true;
  return wantChildren.some((w) => sameNode(child, w));
}

async function getChildren(parentId) {
  const [subtree] = await chrome.bookmarks.getSubTree(parentId);
  return subtree.children ?? [];
}

async function removeNode(child, ops) {
  try {
    if (child.url !== undefined) {
      await chrome.bookmarks.remove(child.id);
    } else {
      await chrome.bookmarks.removeTree(child.id);
    }
    ops.removed++;
  } catch (e) {
    console.warn('[browsersat] remove failed', child.id, e);
  }
}

async function alignChildren(parentId, wantNode, wantGuids, ops, prune = true) {
  const wantChildren = wantNode.children ?? [];

  // 1. prune children that have no home anywhere in the wanted tree.
  if (prune) {
    for (const child of await getChildren(parentId)) {
      if (!hasHome(child, wantChildren, wantGuids)) await removeNode(child, ops);
    }
  }

  // 2. place wanted children in order. Re-fetch the child list each step so
  //    index decisions are always based on the live state. `claimed` binds
  //    each local instance to at most one wanted entry, so duplicate-content
  //    siblings pair one-to-one instead of all matching the first instance.
  let position = 0;
  const claimed = new Set();
  for (const want of wantChildren) {
    const children = await getChildren(parentId);
    const at = children.findIndex((c) => !claimed.has(c.id) && sameNode(c, want));

    if (at === -1) {
      const props = { parentId, title: want.title ?? '', index: position };
      if (isUrlNode(want)) props.url = want.url;
      const created = await chrome.bookmarks.create(props);
      claimed.add(created.id);
      ops.created++;
      if (!isUrlNode(want)) {
        await alignChildren(created.id, want, wantGuids, ops, prune);
      }
      position++;
      continue;
    }

    const live = children[at];
    claimed.add(live.id);

    // exists: update content first, then position
    if (live.title !== (want.title ?? '') || (isUrlNode(want) && live.url !== want.url)) {
      const changes = { title: want.title ?? '' };
      if (isUrlNode(want) && live.url !== want.url) changes.url = want.url;
      await chrome.bookmarks.update(live.id, changes);
      ops.updated++;
    }

    const placed = children[position];
    if (!placed || !sameNode(placed, want)) {
      await chrome.bookmarks.move(live.id, { parentId, index: position });
      ops.moved++;
    }

    if (!isUrlNode(want)) {
      await alignChildren(live.id, want, wantGuids, ops, prune);
    }
    position++;
  }
}
