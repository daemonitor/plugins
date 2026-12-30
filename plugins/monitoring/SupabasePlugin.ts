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
//                permission) and, hourly, the security advisor (Advisors) and
//                the newest backup (Backups). Read only is enough for all four.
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

/** What a refused optional call means: the token lacks the permission (403), or the project has no such data (400, 402, 404). */
const gapOf = (e: any) => (e?.status === 403 ? "permission" : [400, 402, 404].includes(e?.status) ? "unavailable" : null)

async function get(url: string, headers: Record<string, string>, timeout: number): Promise<Response> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) })
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} from ${new URL(url).host}${new URL(url).pathname}`), { status: res.status })
  return res
}

/** `slow`: also ask for the security advisor and backups. The server keeps the last answer in between. */
export async function collectProject(p: SupabaseProject, cfg: SupabaseConfig, slow = false): Promise<any> {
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
  ])
  const [project, health, prom, advisors, backups] = results

  // Metrics, advisors and backups each need their own permission. Going without
  // one is a choice the page explains, not a fault. The hourly two never warn:
  // the page says how old their last answer is.
  const gap = (r: PromiseSettledResult<any>) => (r.status === "rejected" ? gapOf(r.reason) : null)
  const metricsGap = gap(prom)
  const errors = results
    .slice(0, metricsGap ? 2 : 3)
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => String(r.reason?.message || r.reason).slice(0, 160))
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
  /** When each project was last asked for its advisor findings and backups. */
  const slowAt = new Map<string, number>()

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
        await plugin.send(await collectProject(p, cfg, slow), uid)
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
