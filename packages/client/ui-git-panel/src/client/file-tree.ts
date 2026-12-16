/** Build a nested directory tree from flat repository-relative paths. */

export interface FileTreeNode {
  readonly name: string
  readonly path: string
  readonly dir: boolean
  readonly children: FileTreeNode[]
  /** Leaf payload passthrough (status, staged flag, etc.). */
  readonly meta?: unknown
}

interface Leaf {
  readonly path: string
  readonly meta?: unknown
}

/**
 * Fold flat leaves into a directory tree, collapsing single-child chains.
 * @param leaves - repository-relative paths with their payloads.
 * @returns top-level nodes: directories before files, each name-compared, with single-directory chains joined into `a/b` names.
 */
export function buildFileTree(leaves: readonly Leaf[]): FileTreeNode[] {
  const root: FileTreeNode = { name: '', path: '', dir: true, children: [] }
  for (const leaf of leaves) {
    const segments = leaf.path.split('/').filter(s => s !== '')
    let node = root
    let acc = ''
    for (const [i, seg] of segments.entries()) {
      acc = acc === '' ? seg : `${acc}/${seg}`
      const isLeaf = i === segments.length - 1
      let child = node.children.find(c => c.name === seg && c.dir === !isLeaf)
      if (child === undefined) {
        child = { name: seg, path: acc, dir: !isLeaf, children: [], ...(isLeaf ? { meta: leaf.meta } : {}) }
        node.children.push(child)
      }
      node = child
    }
  }
  sortTree(root)
  return collapse(root.children)
}

function sortTree(node: FileTreeNode): void {
  node.children.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  for (const child of node.children) sortTree(child)
}

/** Collapse a directory with exactly one directory child into "a/b". */
function collapse(nodes: FileTreeNode[]): FileTreeNode[] {
  return nodes.map((node) => {
    if (!node.dir) return node
    let current = node
    for (;;) {
      const only = current.children.length === 1 ? current.children[0] : undefined
      if (only === undefined || !only.dir) break
      current = { name: `${current.name}/${only.name}`, path: only.path, dir: true, children: only.children }
    }
    return { ...current, children: collapse(current.children) }
  })
}
