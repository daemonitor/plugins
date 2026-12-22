// Run: bun test/forge.check.ts
import assert from "node:assert/strict"
import { item, serverReport } from "../plugins/monitoring/ForgePlugin.ts"

// Shapes from Forge's OpenAPI spec (forge.laravel.com/api/docs.openapi).
const server = item({ id: 7, type: "servers", attributes: { name: "app-1", ip_address: "192.0.2.10", provider: "vultr", is_ready: true, revoked: false, connection_status: "successful" } })
const sites = [
  item({ id: 1, type: "sites", attributes: { name: "example.test", status: "deployed", repository: { branch: "main" }, maintenance_mode: { enabled: false } } }),
  item({ id: 2, type: "sites", attributes: { name: "api.example.test", status: "failed", maintenance_mode: { enabled: true } } }),
]
const dep = (id: number, site: number, status: string, hash: string) =>
  item({ id, type: "deployments", attributes: { status, commit: { hash, message: "Fix it\n\nbody", author: "dev" }, started_at: "2026-12-22T10:00:00Z" }, relationships: { site: { data: { type: "sites", id: site } } } })
// Newest first, as asked for with sort=-created_at.
const deploys = [dep(30, 2, "failed-build", "abcdef1234567890"), dep(29, 1, "finished", "1111"), dep(28, 2, "finished", "2222")]
const r = serverReport(
  server, sites, deploys,
  [item({ id: 5, attributes: { command: "php artisan horizon", processes: 1, status: "fatal" } })],
  [item({ id: 9, attributes: { type: "disk", operator: "gte", threshold: 90, state: "ALERT" } })],
  new Map([["1", [item({ id: 3, attributes: { name: "schedule:run", status: "missing" } })]]]),
)

assert.equal(r.name, "app-1")
assert.equal(r.serverId, "7")
// The newest deployment wins for each site, not the first or a later one.
assert.equal(r.sites[1].lastDeploy?.status, "failed-build")
assert.equal(r.sites[1].lastDeploy?.commit, "abcdef123456")
assert.equal(r.sites[1].lastDeploy?.message, "Fix it")
assert.equal(r.sites[0].lastDeploy?.commit, "1111")
assert.equal(r.sites[0].branch, "main")
assert.equal(r.sites[1].maintenance, true)
assert.equal(r.sites[0].heartbeats[0].status, "missing")
assert.deepEqual(r.sites[1].heartbeats, [])
assert.equal(r.processes[0].status, "fatal")
assert.equal(r.monitors[0].state, "ALERT")
// A site no deployment names has no last deploy, never someone else's.
assert.equal(serverReport(server, sites, [], [], [], new Map()).sites[0].lastDeploy, null)

console.log("forge.check ok")
