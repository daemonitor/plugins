// Run: bun test/supabase.check.ts
import assert from "node:assert/strict"
import { collectProject, foldDatabase, foldTraffic, foldAdvisors, foldBackups, parseProm, pickMetrics } from "../plugins/monitoring/SupabasePlugin.ts"

const text = `# HELP node_filesystem_size_bytes Filesystem size in bytes.
# TYPE node_filesystem_size_bytes gauge
node_filesystem_size_bytes{device="/dev/nvme0n1p2",fstype="ext4",mountpoint="/"} 1e+10
node_filesystem_size_bytes{device="/dev/nvme1n1",fstype="ext4",mountpoint="/data"} 8e+09
node_filesystem_avail_bytes{device="/dev/nvme0n1p2",fstype="ext4",mountpoint="/"} 9e+09
node_filesystem_avail_bytes{device="/dev/nvme1n1",fstype="ext4",mountpoint="/data"} 2e+09
node_memory_MemTotal_bytes 4000
node_memory_MemAvailable_bytes 1000
pg_stat_database_num_backends{datname="postgres"} 12
pg_stat_database_num_backends{datname="template1"} 0
max_connections_connection_count{service_type="postgresql",server="localhost:5432"} 60
pg_up NaN
`
const samples = parseProm(text)
// Comments are skipped, labels are read, and a non-finite value is dropped.
assert.equal(samples.length, 9)
assert.equal(samples[1].labels.mountpoint, "/data")

const m = pickMetrics(samples)
// The data volume wins over root: that is the one Postgres fills.
assert.equal(m.diskTotalBytes, 8e9)
assert.equal(m.diskPct, 75)
assert.equal(m.memPct, 75)
assert.equal(m.connections, 12)
assert.equal(m.maxConnections, 60)
// An absent series is "not measured", never zero.
assert.equal(m.dbSizeBytes, null)
assert.equal(pickMetrics([]).diskPct, null)

const cpu = pickMetrics(parseProm('node_cpu_seconds_total{cpu="0",mode="idle"} 90.5\nnode_cpu_seconds_total{cpu="0",mode="iowait"} 1\nnode_cpu_seconds_total{cpu="0",mode="user"} 8.5\n'))
assert.deepEqual([cpu.cpuTotalSec, cpu.cpuIdleSec, m.cpuTotalSec], [100, 91.5, null])

const disk = pickMetrics(parseProm('node_disk_read_bytes_total{device="nvme1n1"} 5\nnode_disk_read_bytes_total{device="nvme1n1p1"} 5\nnode_network_receive_bytes_total{device="lo"} 9\nnode_network_receive_bytes_total{device="ens5"} 7\n'))
assert.deepEqual([disk.diskReadTotal, disk.netInTotal, disk.cpus], [5, 7, null])

const hour = foldTraffic([{ k: "slot", a: "rest", b: "3300", n: "4", bad: 1, took: 10 }, { k: "slot", a: "odd", b: "0", n: "1", bad: 0, took: null }, { k: "auth", a: "user_signedup", b: "", n: "2" }], 3600, 1)
assert.deepEqual([hour.services[0].slots[11], hour.services[0].bad, hour.services.at(-1)!.name, hour.auth.signups], [4, 1, "other", 2])
assert.deepEqual(foldDatabase([{ tables: '[{"schema":"cron","name":"runs","bytes":3}]', total: "9", cache_hit: "99.9" }], null, 1), { at: 1, totalBytes: 9, cacheHitPct: 99.9, tables: [{ name: "cron.runs", bytes: 3 }], queries: null })

const lint = (name: string, level: string, table: string) => ({ name, title: name, level, categories: ["SECURITY"], metadata: { type: "table", name: table } })
assert.deepEqual(foldAdvisors([lint("mutable", "WARN", "f"), lint("rls", "ERROR", "a"), lint("rls", "ERROR", "b"), lint("note", "INFO", "c")], 5).findings.map((f: any) => [f.name, f.count, f.items]), [["rls", 2, ["a", "b"]], ["mutable", 1, ["f"]]])
assert.equal(foldBackups({ backups: [{ status: "FAILED", inserted_at: "2026-12-27T00:00:00Z" }] }, 1).last, null)

// The access token alone reads the figures; a permission it lacks is not a fault.
let refuse = false
globalThis.fetch = (async (url: any) => {
  const u = String(url)
  if (u.endsWith("/analytics/metrics")) return new Response(refuse ? "" : text, { status: refuse ? 403 : 200 })
  if (u.includes("/health")) return Response.json([{ name: "db", status: "ACTIVE_HEALTHY" }])
  if (u.endsWith("/security") || u.endsWith("/backups") || u.endsWith("/read-only") || u.includes("/logs?")) return new Response("", { status: 403 })
  return Response.json({ status: "ACTIVE_HEALTHY", name: "shop" })
}) as any
const got = await collectProject({ ref: "abc", accessToken: "t" }, {}, true, true)
assert.deepEqual([got.traffic.gap, got.database.gap], ["permission", "permission"])
assert.deepEqual([got.metrics.diskPct, got.services[0].healthy, got.errors, got.advisors.gap, got.backup.gap], [75, true, [], "permission", "permission"])
refuse = true
const without = await collectProject({ ref: "abc", accessToken: "t" }, {})
assert.deepEqual([without.metrics, without.metricsGap, without.errors, without.advisors], [null, "permission", [], undefined])

console.log("supabase.check ok")
