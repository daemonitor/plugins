import { createMonitoringPlugin, MonitoringPluginBase } from "../../lib/MonitoringPlugin.js"

// Laravel Forge monitor. Runs on any agent: it only reads the Forge API
// (v2, https://forge.laravel.com/api, JSON:API, 60 requests a minute).
//
// One report per Forge server, keyed forge-<serverId>: the server's own state,
// every site with its latest deployment, background processes (Forge's name
// for daemons), Forge's own server monitors and each site's heartbeats.
// Severity is decided by the tenant (server/fleet/laravel.ts): this reports
// facts.
//
// Certificate expiry is not here: the API has no expiry field. The web checker
// reads the certificate a site actually serves, which is the better check.

interface ForgeConfig {
  /** API token from Forge > Account > API. Read scope is enough. */
  token?: string
  /** Organization slug, as in forge.laravel.com/<slug>/... */
  org?: string
  /** Server ids or names to watch. Default: every server the token can see. */
  servers?: Array<string | number>
  requestTimeout?: number
  refreshInterval?: number
}

const API = "https://forge.laravel.com/api"

type Item = { id: string; type?: string; attrs: any; siteId?: string }

/** One JSON:API resource, flattened to id + attributes + the site it belongs to. */
export function item(r: any): Item {
  return {
    id: String(r?.id ?? ""),
    type: r?.type,
    attrs: r?.attributes ?? {},
    siteId: r?.relationships?.site?.data?.id != null ? String(r.relationships.site.data.id) : undefined,
  }
}

/** Latest deployment per site, from a server's deployments newest first. */
export function latestBySite(deploys: Item[]): Map<string, Item> {
  const out = new Map<string, Item>()
  for (const d of deploys) if (d.siteId && !out.has(d.siteId)) out.set(d.siteId, d)
  return out
}

export function serverReport(server: Item, sites: Item[], deploys: Item[], processes: Item[], monitors: Item[], heartbeats: Map<string, Item[]>) {
  const s = server.attrs
  const latest = latestBySite(deploys)
  return {
    kind: "forge",
    serverId: server.id,
    name: s.name || `server ${server.id}`,
    ip: s.ip_address ?? null,
    provider: s.provider ?? null,
    region: s.region ?? null,
    serverType: s.type ?? null,
    phpVersion: s.php_version ?? null,
    ubuntuVersion: s.ubuntu_version ?? null,
    isReady: s.is_ready ?? null,
    revoked: s.revoked ?? null,
    connectionStatus: s.connection_status ?? null,
    dbStatus: s.db_status ?? null,
    redisStatus: s.redis_status ?? null,
    reachable: true,
    sites: sites.map((site) => {
      const a = site.attrs
      const d = latest.get(site.id)
      return {
        id: site.id,
        name: a.name,
        url: a.url ?? null,
        status: a.status ?? null,
        deploymentStatus: a.deployment_status ?? null,
        quickDeploy: a.quick_deploy ?? null,
        maintenance: a.maintenance_mode?.enabled === true,
        branch: a.repository?.branch ?? null,
        lastDeploy: d
          ? {
              id: d.id,
              status: d.attrs.status ?? null,
              startedAt: d.attrs.started_at ?? null,
              endedAt: d.attrs.ended_at ?? null,
              commit: d.attrs.commit?.hash ? String(d.attrs.commit.hash).slice(0, 12) : null,
              message: d.attrs.commit?.message ? String(d.attrs.commit.message).split("\n")[0].slice(0, 160) : null,
              author: d.attrs.commit?.author ?? null,
            }
          : null,
        heartbeats: (heartbeats.get(site.id) || []).map((h) => ({ name: h.attrs.name, status: h.attrs.status ?? null })),
      }
    }),
    processes: processes.map((p) => ({
      id: p.id,
      command: String(p.attrs.command || "").slice(0, 160),
      processes: p.attrs.processes ?? null,
      status: p.attrs.status ?? null,
    })),
    monitors: monitors.map((m) => ({
      type: m.attrs.type,
      operator: m.attrs.operator,
      threshold: m.attrs.threshold,
      state: m.attrs.state ?? null,
      since: m.attrs.state_changed_at ?? null,
    })),
  }
}

/** Every page of a JSON:API list. Forge pages by cursor, 30 a page by default. */
async function list(path: string, token: string, timeout: number, query = ""): Promise<Item[]> {
  const out: Item[] = []
  let url: string | null = `${API}${path}?page[size]=100${query}`
  for (let pages = 0; url && pages < 20; pages++) {
    const res: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeout),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} from Forge ${path}`)
    const body: any = await res.json()
    for (const r of body?.data || []) out.push(item(r))
    url = body?.links?.next || null
  }
  return out
}

export async function collectServer(server: Item, cfg: ForgeConfig) {
  const token = cfg.token!
  const timeout = cfg.requestTimeout ?? 15000
  const base = `/orgs/${cfg.org}/servers/${server.id}`
  const errors: string[] = []
  // A part that fails leaves the rest worth reporting; the tenant flags the gap.
  const part = (p: Promise<Item[]>) => p.catch((e) => (errors.push(String(e?.message || e).slice(0, 160)), [] as Item[]))
  const sites = await part(list(`${base}/sites`, token, timeout))
  const deploys = await part(list(`${base}/deployments`, token, timeout, "&sort=-created_at&include=site"))
  const processes = await part(list(`${base}/background-processes`, token, timeout))
  const monitors = await part(list(`${base}/monitors`, token, timeout))
  const heartbeats = new Map<string, Item[]>()
  for (const site of sites) heartbeats.set(site.id, await part(list(`${base}/sites/${site.id}/heartbeats`, token, timeout)))
  return { ...serverReport(server, sites, deploys, processes, monitors, heartbeats), org: cfg.org, errors, timestamp: Date.now() }
}

export function createForgePlugin() {
  let refreshTimer: any = null

  const refreshFn = async (plugin: MonitoringPluginBase): Promise<void> => {
    const cfg = (plugin.config || {}) as ForgeConfig
    if (!cfg.token || !cfg.org) {
      await plugin.send({ kind: "forge", reachable: false, error: "forge plugin needs token and org" }, "forge")
      return
    }
    let servers: Item[]
    try {
      servers = await list(`/orgs/${cfg.org}/servers`, cfg.token, cfg.requestTimeout ?? 15000)
    } catch (e: any) {
      await plugin.send({ kind: "forge", org: cfg.org, reachable: false, error: String(e?.message || e).slice(0, 200) }, "forge")
      return
    }
    const want = (cfg.servers || []).map(String)
    if (want.length) servers = servers.filter((s) => want.includes(s.id) || want.includes(String(s.attrs.name)))
    // Sequential: Forge allows 60 requests a minute per user.
    for (const server of servers) {
      const uid = `forge-${server.id}`
      try {
        await plugin.send(await collectServer(server, cfg), uid)
      } catch (e: any) {
        await plugin.send({ kind: "forge", serverId: server.id, name: server.attrs.name, reachable: false, error: String(e?.message || e).slice(0, 200) }, uid)
      }
    }
  }

  const monitorFn = async (plugin: MonitoringPluginBase): Promise<void> => {
    await refreshFn(plugin)
    refreshTimer = setInterval(() => refreshFn(plugin), (plugin.config as ForgeConfig)?.refreshInterval || 300000)
  }

  const teardownFn = async (): Promise<void> => {
    if (refreshTimer) clearInterval(refreshTimer)
    refreshTimer = null
  }

  return createMonitoringPlugin(
    "forge",
    "forge",
    "Laravel Forge monitor (servers, site deployments, background processes, monitors, heartbeats)",
    async () => {},
    monitorFn,
    refreshFn,
    teardownFn,
  )
}

export default createForgePlugin
