// Run: bun test/appactivity.check.ts
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectD1, d1Sql, maskEmail, sourceUid, summariseAudit, summariseUsers } from "../plugins/monitoring/AppActivityPlugin.ts"
import { registrationCounts } from "../plugins/monitoring/WordpressPlugin.ts"

const now = Date.parse("2026-11-01T12:00:00Z")
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString()

assert.equal(maskEmail("person@example.com"), "p***@example.com")
for (const bad of [null, undefined, "", "@example.com", "service_role"]) assert.equal(maskEmail(bad), "unknown")

// Each window includes the smaller ones, and no address survives.
const audit = summariseAudit(
  12,
  [
    { at: ago(0.5), action: "user_signedup", who: "a@x.io", provider: "google" },
    { at: ago(3), action: "login", who: "b@x.io" },
    { at: ago(20), action: "login", who: "c@x.io" },
  ],
  now,
)
assert.deepEqual(audit.signups, { d1: 1, d7: 1, d30: 1 })
assert.deepEqual(audit.logins, { d1: 0, d7: 1, d30: 2 })
assert.equal(audit.loginsArePeople, false)
assert.equal(audit.recent[0].who, "a***@x.io")
assert.equal(audit.recent[0].provider, "google")
assert.ok(!JSON.stringify(audit).includes("a@x.io"))

// Cloud: older users count as users only, and a never-signed-in user isn't a login.
const cloud = summariseUsers(
  [
    { email: "new@x.io", created_at: ago(2), last_sign_in_at: ago(2), app_metadata: { provider: "email" } },
    { email: "old@x.io", created_at: ago(400), last_sign_in_at: ago(10) },
    { email: "gone@x.io", created_at: ago(400), last_sign_in_at: ago(90) },
    { email: "invited@x.io", created_at: ago(40), last_sign_in_at: null },
  ],
  now,
)
assert.equal(cloud.users, 4)
assert.deepEqual(cloud.signups, { d1: 0, d7: 1, d30: 1 })
assert.deepEqual(cloud.logins, { d1: 0, d7: 1, d30: 2 })
assert.equal(cloud.loginsArePeople, true)
assert.ok(!JSON.stringify(cloud).includes("new@x.io"))

assert.equal(sourceUid({ name: "Summarized.bio" }), "activity-summarized-bio")
assert.equal(sourceUid({ name: "x", uniqueId: "y" }), "y")

assert.deepEqual(
  registrationCounts(["2026-11-01 06:00:00", "2026-10-20 00:00:00", "2019-01-01 00:00:00", "not a date"], now),
  { users: 4, signups: { d1: 1, d7: 1, d30: 2 } },
)

// D1: the SQL runs on SQLite with Better Auth's tables, and the anonymous filter holds.
const db = new Database(":memory:")
db.exec(`create table "user" (id text primary key, email text, "createdAt" date, "isAnonymous" integer);
create table session (id text primary key, "userId" text, "createdAt" date);
create table account (id text primary key, "userId" text, "providerId" text, "createdAt" date);`)
const iso = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
db.run(`insert into "user" values ('u1','new@x.io',?,0), ('u2','old@x.io',?,null), ('g','guest@x.io',?,1)`, [iso(0.5), iso(90), iso(0.5)])
db.run(`insert into account values ('a1','u1','google',?)`, [iso(0.5)])
db.run(`insert into session values ('s1','u1',?), ('s2','u2',?), ('s3','g',?), ('s4','u2',?)`, [iso(0.5), iso(2), iso(0.5), iso(40)])
const src = { name: "pt", kind: "d1" as const, accountId: "acc", databaseId: "db", userFilter: `coalesce(u."isAnonymous", 0) = 0` }
const [countSql, eventsSql] = d1Sql(src).split(";\n")
const d1Results = [{ results: db.query(countSql).all() }, { results: db.query(eventsSql).all() }]
assert.deepEqual(d1Results[0].results, [{ users: 2 }])
assert.equal(d1Results[1].results.length, 3, "1 signup + 2 logins in 30 days, guest left out")

// The whole fetch path: URL, bearer token from the file, both result sets read.
const tokenFile = join(mkdtempSync(join(tmpdir(), "aa-")), "t")
writeFileSync(tokenFile, "tok\n")
let seen: any
globalThis.fetch = (async (url: string, init: any) => {
  seen = { url, auth: init.headers.Authorization, sql: JSON.parse(init.body).sql }
  return new Response(JSON.stringify({ success: true, result: d1Results }))
}) as any
const d1 = await collectD1({ ...src, tokenFile }, 1000)
assert.equal(seen.url, "https://api.cloudflare.com/client/v4/accounts/acc/d1/database/db/query")
assert.equal(seen.auth, "Bearer tok")
assert.equal(d1.users, 2)
assert.deepEqual(d1.signups, { d1: 1, d7: 1, d30: 1 })
assert.deepEqual(d1.logins, { d1: 1, d7: 2, d30: 2 })
assert.equal(d1.recent.find((e) => e.action === "signup")?.provider, "google")
assert.ok(!JSON.stringify(d1).includes("new@x.io"))

// A D1 error surfaces as the reason, not as zero users.
globalThis.fetch = (async () => new Response(JSON.stringify({ success: false, errors: [{ message: "no such table: user" }] }), { status: 400 })) as any
await assert.rejects(collectD1({ ...src, tokenFile }, 1000), /no such table: user/)

console.log("appactivity ok")
