/**
 * Work-bucket planning: greedily pack native files under per-bucket file-size
 * limits, isolate convertible files, and group attachments into one bucket.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/bucket-planner
 */

/** Minimal manifest entry shape consumed by the planner. */
export interface PlannerEntry {
  path: string
  size: number
  kind: string
}

/** One cross-bucket reference attached to a bucket. */
export interface CrossBucketRef {
  to: string
  hint: string
  line: number
}

/** One planned work bucket. */
export interface Bucket {
  bucket_id: string | null
  kind: string
  partition: string
  files: string[]
  total_size: number
  skip_worker: boolean
  cross_bucket_refs?: CrossBucketRef[]
}

/** One reference edge between document paths. */
export interface PlannerRef {
  from: string
  to: string
  hint?: string
  line?: number
}

/** Return the partition grouping key for a relative path at the given depth. */
function topPartition(relPath: string, depth = 1): string {
  if (depth <= 0) return '*'
  const parts = relPath.split('/')
  return parts.length > depth ? parts.slice(0, depth).join('/') : relPath
}

/** Build one bucket object with a deferred id. */
function makeBucket(kind: string, partition: string, files: readonly PlannerEntry[]): Bucket {
  return {
    bucket_id: null,
    kind,
    partition,
    files: files.map(file => file.path),
    total_size: files.reduce((total, file) => total + file.size, 0),
    skip_worker: false,
  }
}

/**
 * Plan native-file buckets with the volume-greedy strategy.
 * @param entries - native entries to pack.
 * @param maxFiles - maximum files per bucket.
 * @param maxKb - maximum kilobytes per bucket.
 * @param components - optional reference-component mapping `{path: root}`.
 * @param partitionDepth - partition grouping depth (0 groups the whole tree).
 * @returns native buckets with deferred ids.
 */
export function planNative(
  entries: readonly PlannerEntry[],
  maxFiles = 15,
  maxKb = 300,
  components?: Record<string, string> | null,
  partitionDepth = 1,
): Bucket[] {
  const maxBytes = maxKb * 1024
  const buckets: Bucket[] = []
  const byPartition = new Map<string, PlannerEntry[]>()
  for (const entry of entries) {
    const partition = topPartition(entry.path, partitionDepth)
    let list = byPartition.get(partition)
    if (list === undefined) {
      list = []
      byPartition.set(partition, list)
    }
    list.push(entry)
  }

  const componentMap = components ?? {}
  const hasComponents = Object.keys(componentMap).length > 0
  for (const partition of [...byPartition.keys()].sort()) {
    const partEntries = byPartition.get(partition) ?? []
    let units: PlannerEntry[][]
    if (hasComponents) {
      const compOrder: string[] = []
      const byComp = new Map<string, PlannerEntry[]>()
      for (const entry of partEntries) {
        const root = componentMap[entry.path] !== undefined ? componentMap[entry.path] : entry.path
        const rootKey = root ?? entry.path
        let list = byComp.get(rootKey)
        if (list === undefined) {
          list = []
          byComp.set(rootKey, list)
          compOrder.push(rootKey)
        }
        list.push(entry)
      }
      units = compOrder.map(key => byComp.get(key) ?? [])
    } else {
      units = partEntries.map(entry => [entry])
    }

    let current: PlannerEntry[] = []
    let currentSize = 0
    for (const unit of units) {
      const unitSize = unit.reduce((total, entry) => total + entry.size, 0)
      if (current.length > 0 && (current.length + unit.length > maxFiles || currentSize + unitSize > maxBytes)) {
        buckets.push(makeBucket('native', partition, current))
        current = []
        currentSize = 0
      }
      if (unit.length > maxFiles || unitSize > maxBytes) {
        for (const entry of unit) {
          if (current.length > 0 && (current.length >= maxFiles || currentSize + entry.size > maxBytes)) {
            buckets.push(makeBucket('native', partition, current))
            current = []
            currentSize = 0
          }
          current.push(entry)
          currentSize += entry.size
        }
      } else {
        current.push(...unit)
        currentSize += unitSize
      }
    }
    if (current.length > 0) buckets.push(makeBucket('native', partition, current))
  }
  return buckets
}

/**
 * Plan one bucket per convertible file.
 * @param entries - convertible entries.
 * @returns convert buckets with deferred ids.
 */
export function planConvert(entries: readonly PlannerEntry[]): Bucket[] {
  return entries.map(entry => makeBucket('convert', topPartition(entry.path), [entry]))
}

/**
 * Plan the single attachment bucket when attachments exist.
 * @param entries - attachment entries.
 * @returns one attachment bucket, or an empty list.
 */
export function planAttachment(entries: readonly PlannerEntry[]): Bucket[] {
  if (entries.length === 0) return []
  return [{
    bucket_id: 'INIT-ATT',
    kind: 'attachment',
    partition: '*',
    files: entries.map(entry => entry.path),
    total_size: entries.reduce((total, entry) => total + entry.size, 0),
    skip_worker: true,
  }]
}

/**
 * Plan and number every bucket for a manifest, annotating cross-bucket refs.
 * @param manifestEntries - manifest entries across all kinds.
 * @param maxFiles - maximum files per native bucket.
 * @param maxKb - maximum kilobytes per native bucket.
 * @param refs - optional cross-document references for split-pair annotations.
 * @param components - optional reference-component mapping.
 * @param partitionDepth - partition grouping depth.
 * @returns numbered buckets in native, convert, attachment order.
 */
export function planAll(
  manifestEntries: readonly PlannerEntry[],
  maxFiles = 15,
  maxKb = 300,
  refs?: readonly PlannerRef[] | null,
  components?: Record<string, string> | null,
  partitionDepth = 1,
): Bucket[] {
  const native = manifestEntries.filter(entry => entry.kind === 'native')
  const convert = manifestEntries.filter(entry => entry.kind === 'convert')
  const attach = manifestEntries.filter(entry => entry.kind === 'attachment')

  const buckets: Bucket[] = []
  buckets.push(...planNative(native, maxFiles, maxKb, components, partitionDepth))
  buckets.push(...planConvert(convert))
  buckets.push(...planAttachment(attach))

  let nativeSeq = 1
  let convertSeq = 1
  for (const bucket of buckets) {
    if (bucket.kind === 'native') {
      bucket.bucket_id = `INIT-W${String(nativeSeq).padStart(2, '0')}`
      nativeSeq += 1
    } else if (bucket.kind === 'convert') {
      bucket.bucket_id = `INIT-WC${String(convertSeq).padStart(2, '0')}`
      convertSeq += 1
    }
  }

  if (refs !== undefined && refs !== null && refs.length > 0) {
    const pathToBucket = new Map<string, string>()
    for (const bucket of buckets) {
      if (bucket.bucket_id === null) continue
      for (const file of bucket.files) pathToBucket.set(file, bucket.bucket_id)
    }
    for (const ref of refs) {
      const fromBucket = pathToBucket.get(ref.from)
      const toBucket = pathToBucket.get(ref.to)
      if (fromBucket === undefined || toBucket === undefined || fromBucket === toBucket) continue
      for (const bucket of buckets) {
        if (bucket.bucket_id !== fromBucket) continue
        const hint = Object.hasOwn(ref, 'hint') ? (ref.hint ?? '') : ''
        const line = Object.hasOwn(ref, 'line') ? (ref.line ?? 0) : 0
        const existing = bucket.cross_bucket_refs
        if (existing === undefined) bucket.cross_bucket_refs = [{ to: ref.to, hint, line }]
        else existing.push({ to: ref.to, hint, line })
      }
    }
  }
  return buckets
}

/**
 * Summarize bucket counts and total files.
 * @param buckets - planned buckets.
 * @returns summary counts.
 */
export function summarize(buckets: Iterable<Bucket>): {
  total_buckets: number
  native_buckets: number
  convert_buckets: number
  attachment_buckets: number
  worker_buckets: number
  total_files: number
} {
  const list = [...buckets]
  return {
    total_buckets: list.length,
    native_buckets: list.filter(bucket => bucket.kind === 'native').length,
    convert_buckets: list.filter(bucket => bucket.kind === 'convert').length,
    attachment_buckets: list.filter(bucket => bucket.kind === 'attachment').length,
    worker_buckets: list.filter(bucket => !bucket.skip_worker).length,
    total_files: list.reduce((total, bucket) => total + bucket.files.length, 0),
  }
}
