// Build a portable snapshot of the live bookmark tree.
//
// Format: { roots: { "<index>": node } }. Roots are keyed by their position
// in the tree (Chrome always returns permanent folders in the order bookmark
// bar → other bookmarks → mobile bookmarks), so keys are identical on every
// device and comparable in content hashes regardless of guid availability.
// Node shape: { guid, title, url?, children? } — guid may be absent on
// Chromium builds that do not expose it; alignment falls back to matching
// by content in that case.
//
// The structure is deterministic (children in tree order, keys always created
// in the same order), so hashing the serialized JSON yields a stable content
// signature for change detection.

export async function buildSnapshot() {
  const [tree] = await chrome.bookmarks.getTree();
  const roots = {};
  (tree.children ?? []).forEach((rootChild, index) => {
    roots[String(index)] = serializeNode(rootChild);
  });
  return { roots };
}

function serializeNode(node) {
  const out = {
    guid: node.guid,
    title: node.title ?? '',
  };
  if (node.url !== undefined) out.url = node.url;
  if (node.children) out.children = node.children.map(serializeNode);
  return out;
}

export function isUrlNode(node) {
  return typeof node.url === 'string' && node.url.length > 0;
}

/**
 * Content signature form: same structure as the snapshot but without guids.
 *
 * Chrome assigns fresh guids on create and there is no API to set them, so
 * two devices holding identical bookmark content will carry different guid
 * sets. Hashing the full snapshot would therefore never converge across
 * devices (each side would keep re-uploading its own guid set). Stripping
 * guids makes the hash a pure content signature; the guid-bearing snapshot
 * is still uploaded and used for restore alignment.
 */
export function stripGuids(snapshot) {
  const stripNode = (node) => {
    const out = { title: node.title ?? '' };
    if (node.url !== undefined) out.url = node.url;
    if (node.children) out.children = node.children.map(stripNode);
    return out;
  };
  const roots = {};
  for (const [rootId, node] of Object.entries(snapshot.roots)) {
    roots[rootId] = stripNode(node);
  }
  return { roots };
}
