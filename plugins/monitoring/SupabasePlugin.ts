import { createMonitoringPlugin, MonitoringPluginBase } from "../../lib/MonitoringPlugin.js"

// Supabase cloud project monitor. Runs on any agent: it only makes HTTPS calls.
//
// Two sources, each optional and each behind its own credential, so a project
// can be watched with whichever one its owner is willing to hand over:
//
//   accessToken  Management API (api.supabase.com). Project status, which is
//                the only place "paused" shows up, and per-service health for
//                db, auth, rest, realtime, storage and the pooler. The same
//                token also reads CPU, memory, disk and connections (its Logs
//                permission), every five minutes the last hour of requests
//                and sign-ins (Logs too), and hourly the security advisor
//                (Advisors), the newest backup (Backups), and table sizes and
//                queries (Database). Read only is enough for all of them, but
//                Database, Read only lets the token read any row.
//   serviceKey   The project's secret key, for those figures without a token.
//                It bypasses row level security, so prefer the token.
//
// Projects are listed one by one and each may carry its own accessToken,
// because the projects one agent watches routinely sit in different Supabase
// accounts. The top-level accessToken is the default for those that don't.
//
// One report per project, keyed supabase-<ref>. Severity is decided
// server-side (server/utils/supabase.ts), as with every other plugin: this one
// reports facts and the thresholds it was configured with.

interface SupabaseProject {
  /** Project ref: the subdomain in https://<ref>.supabase.co */
  ref: string
  name?: string
  accessToken?: string
  serviceKey?: string
}

interface SupabaseConfig {
  projects?: SupabaseProject[]
  /** Default personal access token for projects without their own. */
  accessToken?: string
  /** Services asked of the health endpoint. Drop one a project doesn't use. */
  services?: string[]
  diskWarnPct?: number
  diskCritPct?: number
  connWarnPct?: number
  requestTimeout?: number
  refreshInterval?: number
}

const DEFAULTS = {
  services: ["auth", "db", "pooler", "realtime", "rest", "storage"],
  diskWarnPct: 80,
  diskCritPct: 90,
  connWarnPct: 85,
  requestTimeout: 10000,
}

const MGMT = "https://api.supabase.com/v1"

export interface PromSample { name: string; labels: Record<string, string>; value: number }

/** Prometheus text exposition format, samples only. Comments and blanks are skipped. */
export function parseProm(text: string): PromSample[] {
  const out: PromSample[] = []
  for (const line of String(text || "").split("\n")) {
    const m = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})?\s+(\S+)/.exec(line)
    if (!m) continue
    const value = Number(m[3])
    if (!Number.isFinite(value)) continue
    const labels: Record<string, string> = {}
    for (const l of (m[2] || "").matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]] = l[2]
    out.push({ name: m[1], labels, value })
  }
  return out
}

/**
 * The handful of figures worth a tile, from the ~200 series the endpoint
 * serves. Every one is null when its series is absent, never 0: a missing
 * series means "not measured", and 0% disk would read as healthy.
 */
export function pickMetrics(samples: PromSample[]) {
  const all = (name: string) => samples.filter((s) => s.name === name)
  const sum = (name: string) => {
    const rows = all(name)
    return rows.length ? rows.reduce((n, s) => n + s.value, 0) : null
  }
  // Supabase keeps Postgres on its own volume at /data. Root is the fallback
  // for an image that does not split them.
  const onMount = (name: string) => {
    const rows = all(name)
    return (rows.find((s) => s.labels.mountpoint === "/data") ?? rows.find((s) => s.labels.mountpoint === "/"))?.value ?? null
  }
  const pct = (used: number | null, total: number | null) =>
    used != null && total ? Math.round((used / total) * 1000) / 10 : null

  const diskTotal = onMount("node_filesystem_size_bytes")
  const diskAvail = onMount("node_filesystem_avail_bytes")
  const diskUsed = diskTotal != null && diskAvail != null ? diskTotal - diskAvail : null
  const memTotal = sum("node_memory_MemTotal_bytes")
  const memAvail = sum("node_memory_MemAvailable_bytes")

  const memory = (field: string) => sum(`node_memory_${field}_bytes`)
  const cached = memory('Cached')
  const swapTotal = memory('SwapTotal')
  const swapFree = memory('SwapFree')
  // Whole disks and real network cards: a partition or loopback would count twice.
  const total = (name: string, device: RegExp) => {
    const rows = all(name).filter((s) => device.test(s.labels.device || ''))
    return rows.length ? rows.reduce((n, s) => n + s.value, 0) : null
  }
  const DISK = /^(nvme\d+n\d+|[sv]d[a-z]+|xvd[a-z]+)$/
  const NIC = /^(?!lo$|docker|veth|br-)./
  const reads = total('node_disk_reads_completed_total', DISK)
  const writes = total('node_disk_writes_completed_total', DISK)
  const cpu = all("node_cpu_seconds_total")
  const seconds = (rows: PromSample[]) => Math.round(rows.reduce((n, s) => n + s.value, 0) * 100) / 100

  return {
    diskTotalBytes: diskTotal,
    diskUsedBytes: diskUsed,
    diskPct: pct(diskUsed, diskTotal),
    memPct: pct(memTotal != null && memAvail != null ? memTotal - memAvail : null, memTotal),
    load1: sum("node_load1"),
    // Running totals since boot. The server turns two reports into a percentage.
    cpuTotalSec: cpu.length ? seconds(cpu) : null,
    cpuIdleSec: cpu.length ? seconds(cpu.filter((s) => s.labels.mode === "idle" || s.labels.mode === "iowait")) : null,
    cpus: new Set(cpu.map((s) => s.labels.cpu)).size || null,
    cacheBytes: cached != null ? cached + (memory('Buffers') || 0) : null,
    swapBytes: swapTotal != null && swapFree != null ? swapTotal - swapFree : null,
    committedBytes: memory('Committed_AS'),
    netInTotal: total('node_network_receive_bytes_total', NIC),
    netOutTotal: total('node_network_transmit_bytes_total', NIC),
    diskReadTotal: total('node_disk_read_bytes_total', DISK),
    diskWriteTotal: total('node_disk_written_bytes_total', DISK),
    diskOpsTotal: reads != null && writes != null ? reads + writes : null,
    connections: sum("pg_stat_database_num_backends"),
    // Checked against a live project on 2026-12-18; pg_settings_max_connections is not served.
    maxConnections: sum("max_connections_connection_count"),
    dbSizeBytes: sum("pg_database_size_bytes"),
  }
}

/** Supabase's security findings, one row per check, errors first. INFO is left out. */
export function foldAdvisors(lints: any, at: number) {
  const groups = new Map<string, any>()
  for (const l of Array.isArray(lints) ? lints : []) {
    if (l?.level !== "ERROR" && l?.level !== "WARN") continue
    if (Array.isArray(l.categories) && !l.categories.includes("SECURITY")) continue
    const g = groups.get(l.name) || { name: String(l.name), title: String(l.title || l.name).slice(0, 120), level: l.level, count: 0, type: l.metadata?.type, items: [] }
    g.count++
    if (l.level === "ERROR") g.level = "ERROR"
    if (l.metadata?.name && g.items.length < 5) g.items.push(String(l.metadata.name).slice(0, 80))
    groups.set(l.name, g)
  }
  const findings = [...groups.values()].sort((a, b) => (a.level === b.level ? b.count - a.count : a.level === "ERROR" ? -1 : 1))
  return { at, findings: findings.slice(0, 40) }
}

/** The newest finished backup, daily or physical. `last` is null where the plan has none. */
export function foldBackups(r: any, at: number) {
  const times = (Array.isArray(r?.backups) ? r.backups : []).filter((b: any) => b.status === "COMPLETED").map((b: any) => Date.parse(b.inserted_at))
  times.push(Number(r?.physical_backup_data?.latest_physical_backup_date_unix) * 1000)
  const last = Math.max(0, ...times.filter(Number.isFinite))
  return { at, last: last || null, pitr: r?.pitr_enabled === true }
}

/**
 * An hour of requests from Supabase's logs, totalled there so no request comes
 * back. Paths lose their query string, ids and storage file names: those can
 * name a person. One grouped select, because Supabase's SQL rewriter refuses a
 * top-level union, `select *`, and a `limit` after `limit by`.
 */
const TRAFFIC_SQL = `select t.1 as k, t.2 as a, t.3 as b, count() as n, countIf(status >= 400) as bad, avg(ms) as took from (
select status, ms, arrayJoin([
(if(edge, 'slot', ''), parts[2], toString(toUnixTimestamp(toStartOfFiveMinutes(at)))),
(if(api, 'busy', ''), method, path),
(if(api and status != 101, 'slow', ''), method, path),
(if(edge and status >= 400, 'error', ''), toString(status), path),
(if(edge and country != '', 'country', ''), country, ''),
(if(path = '/auth/v1/token' and search like '%grant_type=password%', 'signin', ''), '', ''),
(if(action != '', 'auth', ''), action, '')]) as t
from (select timestamp as at, source = 'edge_logs' as edge, log_attributes['auth_event.action'] as action, log_attributes['request.method'] as method, toInt32OrZero(log_attributes['response.status_code']) as status, toFloat64OrNull(log_attributes['response.origin_time']) as ms, log_attributes['request.cf.country'] as country, log_attributes['request.search'] as search, splitByChar('/', log_attributes['request.path']) as parts, parts[2] in ('rest', 'auth', 'storage', 'realtime', 'functions', 'graphql') as api, substring(replaceRegexpAll(arrayStringConcat(arraySlice(parts, 1, if(parts[2] = 'storage', 5, 9)), '/'), '/([0-9]+|[0-9a-fA-F]{8}-[0-9a-fA-F-]{27})', '/:id'), 1, 120) as path from logs where source in ('edge_logs', 'auth_logs')))
where t.1 != '' group by k, a, b order by if(k = 'slow', took, toFloat64(n)) desc limit 12 by k, if(k = 'slot', b, '')`

const SLOT = 300
const SERVICES = ['rest', 'auth', 'realtime', 'storage', 'functions']

/** Rows of TRAFFIC_SQL for the hour before `end` (unix seconds), folded for the page. */
export function foldTraffic(rows: any, end: number, at: number) {
  const list: any[] = (Array.isArray(rows) ? rows : []).map((r: any) => ({ ...r, n: Number(r.n) || 0, bad: Number(r.bad) || 0, took: r.took == null ? null : Math.round(Number(r.took)) }))
  const of = (k: string) => list.filter((r) => r.k === k)
  const services = SERVICES.map((name) => ({ name, n: 0, bad: 0, ms: 0, slots: Array(12).fill(0) as number[] }))
  const other = { name: 'other', n: 0, bad: 0, ms: 0, slots: Array(12).fill(0) as number[] }
  for (const r of of('slot')) {
    const s = services.find((x) => x.name === r.a) || other
    const i = (Number(r.b) - (end - 12 * SLOT)) / SLOT
    s.n += r.n
    s.bad += r.bad
    s.ms += (r.took || 0) * r.n
    if (s.slots[i] != null) s.slots[i] += r.n
  }
  const top = (k: string, by: string) => of(k).sort((a, b) => b[by] - a[by]).slice(0, 5)
  const path = (r: any) => ({ a: String(r.a), path: String(r.b), n: r.n, ms: r.took })
  const events = of('auth')
  const event = (...names: string[]) => events.filter((r) => names.includes(r.a)).reduce((n, r) => n + r.n, 0)
  return {
    at,
    services: [...services, ...(other.n ? [other] : [])].map((s) => ({ ...s, ms: s.n ? Math.round(s.ms / s.n) : null })),
    busy: top('busy', 'n').map(path),
    slow: top('slow', 'took').map(path),
    errors: top('error', 'n').map(path),
    countries: top('country', 'n').map((r) => ({ code: String(r.a), n: r.n })),
    auth: { events: events.reduce((n, r) => n + r.n, 0), signups: event('user_signedup', 'user_confirmation_requested'), resets: event('user_recovery_requested'), signinMs: of('signin').find((r) => r.n)?.took ?? null },
  }
}

/** Sizes and cache hits: catalog figures, no row of anyone's table. */
const SIZES_SQL = `select
(select coalesce(json_agg(t), '[]') from (select n.nspname as schema, c.relname as name, pg_catalog.pg_total_relation_size(c.oid) as bytes from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'm') and n.nspname not in ('pg_catalog', 'information_schema') order by 3 desc limit 5) t) as tables,
(select sum(pg_catalog.pg_database_size(datname)) from pg_catalog.pg_database) as total,
(select round(100.0 * sum(heap_blks_hit) / nullif(sum(heap_blks_hit) + sum(heap_blks_read), 0), 2) from pg_catalog.pg_statio_user_tables) as cache_hit`

/** Postgres swaps the values for $1 in these; the rest (ALTER ROLE ...) can hold a password, so they are left out. */
const QUERIES_SQL = `select left(regexp_replace(s.query, '\\s+', ' ', 'g'), 300) as query, r.rolname as role, s.calls, round(s.mean_exec_time::numeric, 1) as mean, round(s.max_exec_time::numeric, 1) as max, round((100 * s.total_exec_time / nullif(s.total, 0))::numeric, 1) as share
from (select *, sum(total_exec_time) over () as total from extensions.pg_stat_statements) s join pg_catalog.pg_roles r on r.oid = s.userid
where s.query ~* '^\\s*(select|insert|update|delete|merge|with)\\y' order by s.total_exec_time desc limit 5`

export function foldDatabase(sizes: any, queries: any, at: number) {
  const s = sizes?.[0] || {}
  const tables = typeof s.tables === 'string' ? JSON.parse(s.tables) : s.tables
  return {
    at,
    totalBytes: Number(s.total) || null,
    cacheHitPct: s.cache_hit == null ? null : Number(s.cache_hit),
    tables: (Array.isArray(tables) ? tables : []).map((t: any) => ({ name: t.schema === 'public' ? String(t.name) : `${t.schema}.${t.name}`, bytes: Number(t.bytes) || 0 })),
    // Null when the project doesn't have pg_stat_statements.
    queries: Array.isArray(queries) ? queries.map((q: any) => ({ query: String(q.query), role: String(q.role), calls: Number(q.calls) || 0, mean: Number(q.mean) || 0, max: Number(q.max) || 0, share: Number(q.share) || 0 })) : null,
  }
}

/** What a refused optional call means: the token lacks the permission (403), or the project has no such data (400, 402, 404). */
const gapOf = (e: any) => (e?.status === 403 ? "permission" : [400, 402, 404].includes(e?.status) ? "unavailable" : null)

/** A `body` makes it a POST. */
async function get(url: string, headers: Record<string, string>, timeout: number, body?: any): Promise<Response> {
  const res = await fetch(url, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} from ${new URL(url).host}${new URL(url).pathname}`), { status: res.status })
  return res
}

/**
 * `slow`: also ask for the security advisor, backups and table sizes. `traffic`:
 * also ask the logs for requests. The server keeps the last answers in between.
 */
export async function collectProject(p: SupabaseProject, cfg: SupabaseConfig, slow = false, traffic = false): Promise<any> {
  const token = p.accessToken || cfg.accessToken
  const timeout = cfg.requestTimeout ?? DEFAULTS.requestTimeout
  const now = Date.now()
  const base = { kind: "supabase", ref: p.ref, name: p.name || p.ref, timestamp: now }
  if (!token && !p.serviceKey) {
    return { ...base, reachable: false, error: "supabase project needs an accessToken or a serviceKey" }
  }

  const bearer = { Authorization: `Bearer ${token}`, Accept: "application/json" }
  const services = (cfg.services?.length ? cfg.services : DEFAULTS.services).join(",")
  const skipped = Promise.resolve(null)
  // The hour up to the last five-minute mark, so every slot is a whole one.
  const end = Math.floor(now / 1000 / SLOT) * SLOT
  const iso = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`
  const logs = async () => {
    const q = new URLSearchParams({ sql: TRAFFIC_SQL, iso_timestamp_start: iso(end - 12 * SLOT), iso_timestamp_end: iso(end) })
    const r: any = await (await get(`${MGMT}/projects/${p.ref}/analytics/endpoints/logs?${q}`, bearer, timeout)).json()
    if (!Array.isArray(r?.result)) throw new Error(`Supabase logs: ${JSON.stringify(r?.error ?? "no result").slice(0, 200)}`)
    return r.result
  }
  const query = (sql: string) => get(`${MGMT}/projects/${p.ref}/database/query/read-only`, bearer, timeout, { query: sql }).then((r) => r.json())
  // Asked together, and one failing must not hide the others: a token that has
  // expired still leaves the disk figures worth reporting.
  const results = await Promise.allSettled([
    token ? get(`${MGMT}/projects/${p.ref}`, bearer, timeout).then((r) => r.json()) : skipped,
    token ? get(`${MGMT}/projects/${p.ref}/health?services=${services}`, bearer, timeout).then((r) => r.json()) : skipped,
    p.serviceKey
      ? get(
          `https://${p.ref}.supabase.co/customer/v1/privileged/metrics`,
          { Authorization: `Basic ${Buffer.from(`service_role:${p.serviceKey}`).toString("base64")}` },
          timeout,
        ).then((r) => r.text())
      : get(`${MGMT}/projects/${p.ref}/analytics/metrics`, { Authorization: bearer.Authorization }, timeout).then((r) => r.text()),
    slow && token ? get(`${MGMT}/projects/${p.ref}/advisors/security`, bearer, timeout).then((r) => r.json()) : skipped,
    slow && token ? get(`${MGMT}/projects/${p.ref}/database/backups`, bearer, timeout).then((r) => r.json()) : skipped,
    traffic && token ? logs() : skipped,
    slow && token ? query(SIZES_SQL) : skipped,
    slow && token ? query(QUERIES_SQL) : skipped,
  ])
  const [project, health, prom, advisors, backups, requests, sizes, queries] = results

  // Each of these needs its own permission. Going without one is a choice the
  // page explains, not a fault. All but the metrics never warn: the page says
  // how old their last answer is.
  const gap = (r: PromiseSettledResult<any>) => (r.status === "rejected" ? gapOf(r.reason) : null)
  const metricsGap = gap(prom)
  const errors = results
    .slice(0, metricsGap ? 2 : 3)
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => String(r.reason?.message || r.reason).slice(0, 160))
  for (const r of [requests, sizes, queries]) if (r.status === "rejected" && !gap(r)) console.error(`Supabase ${p.ref}:`, r.reason?.message || r.reason)
  const value = <T>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? r.value : null)
  const proj: any = value(project)
  const got = results.slice(0, 3).filter((r) => r.status === "fulfilled" && r.value != null).length
  if (!got) return { ...base, reachable: false, error: errors[0] || "no response" }

  const healthList: any[] = Array.isArray(value(health)) ? (value(health) as any[]) : []
  const promText = value(prom) as string | null
  return {
    ...base,
    name: p.name || proj?.name || p.ref,
    reachable: true,
    projectStatus: proj?.status ?? null,
    region: proj?.region ?? null,
    pgVersion: proj?.database?.version ?? null,
    services: healthList.map((s) => ({
      name: String(s?.name ?? "unknown"),
      // Supabase deprecated `healthy` in favour of `status`.
      healthy: s?.status ? s.status === "ACTIVE_HEALTHY" : s?.healthy === true,
      status: String(s?.status ?? "UNKNOWN"),
      error: s?.error ? String(s.error).slice(0, 160) : undefined,
    })),
    metrics: promText ? pickMetrics(parseProm(promText)) : null,
    metricsGap: metricsGap ?? undefined,
    advisors: value(advisors) ? foldAdvisors((value(advisors) as any).lints, now) : gap(advisors) ? { at: now, gap: gap(advisors) } : undefined,
    backup: value(backups) ? foldBackups(value(backups), now) : gap(backups) ? { at: now, gap: gap(backups) } : undefined,
    traffic: value(requests) ? foldTraffic(value(requests), end, now) : gap(requests) ? { at: now, gap: gap(requests) } : undefined,
    database: value(sizes) ? foldDatabase(value(sizes), value(queries), now) : gap(sizes) ? { at: now, gap: gap(sizes) } : undefined,
    // A source that was configured and failed. The report is partial, and the
    // server says so instead of showing a green tile with half its figures.
    errors,
    diskWarnPct: cfg.diskWarnPct ?? DEFAULTS.diskWarnPct,
    diskCritPct: cfg.diskCritPct ?? DEFAULTS.diskCritPct,
    connWarnPct: cfg.connWarnPct ?? DEFAULTS.connWarnPct,
  }
}

export function createSupabasePlugin() {
  let refreshTimer: any = null
  /** When each project was last asked for its advisor findings, backups and table sizes. */
  const slowAt = new Map<string, number>()
  /** The five minutes each project's requests were last read in. */
  const trafficSlot = new Map<string, number>()

  const refreshFn = async (plugin: MonitoringPluginBase): Promise<void> => {
    const cfg = (plugin.config || {}) as SupabaseConfig
    const projects = (cfg.projects || []).filter((p) => p?.ref)
    if (!projects.length) {
      await plugin.send({ kind: "supabase", reachable: false, error: "supabase plugin needs at least one project ref" })
      return
    }
    // Sequential: a handful of projects, and one slow account must not be able
    // to starve the rest of their timeout.
    for (const p of projects) {
      const uid = `supabase-${p.ref}`
      try {
        const slow = Date.now() - (slowAt.get(p.ref) ?? 0) >= 3600000
        if (slow) slowAt.set(p.ref, Date.now())
        // Two minutes past the mark, so Supabase's logs have caught up.
        const slot = Math.floor((Date.now() - 120000) / 300000)
        const traffic = trafficSlot.get(p.ref) !== slot
        trafficSlot.set(p.ref, slot)
        await plugin.send(await collectProject(p, cfg, slow, traffic), uid)
      } catch (e: any) {
        await plugin.send(
          { kind: "supabase", ref: p.ref, name: p.name || p.ref, reachable: false, error: String(e?.message || e).slice(0, 200), timestamp: Date.now() },
          uid,
        )
      }
    }
  }

  const monitorFn = async (plugin: MonitoringPluginBase): Promise<void> => {
    await refreshFn(plugin)
    refreshTimer = setInterval(() => refreshFn(plugin), (plugin.config as SupabaseConfig)?.refreshInterval || 60000)
  }

  const teardownFn = async (): Promise<void> => {
    if (refreshTimer) clearInterval(refreshTimer)
    refreshTimer = null
  }

  return createMonitoringPlugin(
    "supabase",
    "supabase",
    "Supabase cloud project monitor (project status, service health, disk, connections)",
    async () => {},
    monitorFn,
    refreshFn,
    teardownFn,
  )
}

export default createSupabasePlugin
