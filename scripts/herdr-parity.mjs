#!/usr/bin/env node
// Generate phases/HERDR-PARITY.md: herdr-ts measured against herdr itself.
//
//   node scripts/herdr-parity.mjs [path-to-herdr-checkout]   (default ../herdr)
//
// herdr's side is read from its own machine-readable docs, so the denominators are
// herdr's, not ours: docs/next/api/herdr-api.schema.json (socket methods, events),
// docs/next/website/src/data/config-reference.json (config keys) and the bash blocks of
// docs/next/website/src/content/docs/cli-reference.mdx (CLI leaf commands).
//
// herdr-ts's side, read from the code that answers herdr: socket methods from the
// METHODS table of the herdr socket (packages/daemon/src/herdr-api/methods.ts), CLI
// commands from HERDR_COMMANDS (packages/client/src/herdr-cli.ts), and config keys from
// the SCHEMA table in packages/core/src/config.ts. Our own protocol's methods
// (packages/protocol/src/messages.ts) are listed as herdr-ts only: a method counts as
// done when herdr's socket answers it in herdr's shape, not when ours has one by name.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)))
const herdr = resolve(process.argv[2] ?? join(repo, '..', 'herdr'))
const docs = join(herdr, 'docs', 'next')
const read = (path) => readFileSync(path, 'utf8')

// Commands the CLI doc lists once per value or with an example argument.
const CLI_VARIANTS = ['integration install', 'integration uninstall', 'completion', 'completions', 'channel set', 'machine add']

// Named exclusions (PLAN.md decisions, and the 2026-12-03 scope: no remote, no mobile).
const EXCLUDED = [
  { test: (s) => /^server\.live_handoff$|live.handoff/.test(s), why: 'live handoff (fd passing)' },
  { test: (s) => /ssh|machine|remote/.test(s), why: 'remote (phase 6, out of target)' },
  { test: (s) => /mobile/.test(s), why: 'mobile layout (out of target)' },
  { test: (s) => /^windows only|elevated/i.test(s), why: 'Windows' },
  { test: (s) => /kitty_graphics|graphics/.test(s), why: 'kitty graphics' }
]
const exclusion = (...texts) => EXCLUDED.find((rule) => texts.some((t) => rule.test(t)))?.why ?? null

// ---- herdr side -------------------------------------------------------------------
const schema = JSON.parse(read(join(docs, 'api', 'herdr-api.schema.json'))).schemas
const consts = (node) => {
  const text = JSON.stringify(node)
  return (key) => [...new Set([...text.matchAll(new RegExp(`"${key}":\\s*\\{"const":\\s*"([^"]+)"`, 'g'))].map((m) => m[1]))].sort()
}
const herdrMethods = consts(schema.request)('method')
const herdrEvents = consts(schema.event)('type')

const configRef = JSON.parse(read(join(docs, 'website', 'src', 'data', 'config-reference.json')))
const herdrKeys = configRef.sections.flatMap((section) =>
  section.keys.map((key) => ({ ...key, section: section.title }))
)

const cliDoc = read(join(docs, 'website', 'src', 'content', 'docs', 'cli-reference.mdx'))
const herdrCli = []
{
  let section = ''
  let inBash = false
  for (const line of cliDoc.split('\n')) {
    if (line.startsWith('## ')) section = line.slice(3).trim()
    if (line.startsWith('```')) { inBash = !inBash && line.startsWith('```bash'); continue }
    if (!inBash || !line.startsWith('herdr ')) continue
    const words = []
    for (const token of line.slice(6).trim().split(/\s+/)) {
      if (!/^[a-z][a-z-]*$/.test(token)) break
      words.push(token)
    }
    let leaf = words.join(' ')
    // The doc spells some commands once per value (`integration install claude`, …,
    // `completion zsh`, …) or with an example literal (`machine add workbox`). Count
    // each as one command.
    const variant = CLI_VARIANTS.find((prefix) => leaf.startsWith(`${prefix} `))
    if (variant) leaf = variant
    if (leaf && !herdrCli.some((c) => c.leaf === leaf)) herdrCli.push({ leaf, section })
  }
}

// ---- herdr-ts side ----------------------------------------------------------------
const herdrApi = read(join(repo, 'packages', 'daemon', 'src', 'herdr-api', 'methods.ts'))
const tableBody = herdrApi.slice(herdrApi.indexOf('export const METHODS'))
const tsMethods = new Set([...tableBody.matchAll(/^\s{2}(?:'([a-z_.]+)'|([a-z_]+)):\s/gm)].map((m) => m[1] ?? m[2]))
// Long-lived methods live in the server: the STREAMING table and events.subscribe.
const herdrServer = read(join(repo, 'packages', 'daemon', 'src', 'herdr-api', 'server.ts'))
const streamingBody = herdrServer.slice(herdrServer.indexOf('const STREAMING'))
for (const m of streamingBody.matchAll(/^\s{2}'([a-z_.]+)':\s/gm)) tsMethods.add(m[1])
if (herdrServer.includes("request.method === 'events.subscribe'")) tsMethods.add('events.subscribe')
// An event counts when the hub emits it.
const eventsSource = read(join(repo, 'packages', 'daemon', 'src', 'herdr-api', 'events.ts'))
const tsEvents = new Set([...eventsSource.matchAll(/envelope\('([a-z_]+)'/g)].map((m) => m[1]))
const messages = read(join(repo, 'packages', 'protocol', 'src', 'messages.ts'))
const ownMethods = new Set([...messages.matchAll(/'([a-z_]+(?:\.[a-z_]+)+)'/g)].map((m) => m[1]))
const cliSource = read(join(repo, 'packages', 'client', 'src', 'herdr-cli.ts'))
const CLI_HAVE = new Set([...cliSource.matchAll(/path: \[([^\]]+)\]/g)].map((m) => [...m[1].matchAll(/'([^']+)'/g)].map((w) => w[1]).join(' ')))

const configSource = read(join(repo, 'packages', 'core', 'src', 'config.ts'))
// The schema is `FIELDS`, one `f('<key>', <type>, <path>, { aliases, parsed, apply })`
// per line. A key with `parsed: '<reason>'` is read and validated but has no effect
// yet; it is reported as parsed and not counted as done.
const tsKeys = new Set()
const parsedKeys = new Map()
const aliasKeys = new Map()
{
  const fieldsBlock = configSource.slice(configSource.indexOf('const FIELDS'))
  const soundAgents = [...(/export const SOUND_AGENT_KEYS = \[([^\]]+)\]/.exec(configSource)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
  for (const line of fieldsBlock.split('\n')) {
    if (/^\]/.test(line)) break
    // `...SOUND_AGENT_KEYS.map((agent) => f(`ui.sound.agents.${agent}`, …))`
    const templated = /^\s*\.\.\.SOUND_AGENT_KEYS\.map\(\(agent\) => f\(`([a-z_.]+)\$\{agent\}`/.exec(line)
    const names = templated ? soundAgents.map((agent) => `${templated[1]}${agent}`) : [/^\s*f\('([^']+)'/.exec(line)?.[1]].filter(Boolean)
    if (names.length === 0) continue
    const parsed = /parsed: (?:'([^']+)'|([A-Z_]+))/.exec(line)
    const reason = parsed === null ? null : parsed[1] ?? (new RegExp(`const ${parsed[2]} = '([^']+)'`).exec(configSource)?.[1] ?? parsed[2])
    const aliases = [.../aliases: \[([^\]]*)\]/.exec(line)?.[1].matchAll(/'([^']+)'/g) ?? []].map((m) => m[1])
    for (const name of names) {
      tsKeys.add(name)
      if (reason !== null) parsedKeys.set(name, reason)
      if (aliases.length > 0) aliasKeys.set(name, aliases)
    }
  }
}

// A keybinding row is done only when its key reaches a handler: the action's command in
// HERDR_KEY_ACTIONS (packages/core/src/keymap.ts) must have a \`case\` in the client's
// runCommand / runIndexedCommand (packages/client/src/app.ts). An action with no command
// (a phase 17 surface) must be marked parsed in FIELDS.
const keymapSource = read(join(repo, 'packages', 'core', 'src', 'keymap.ts'))
const appSource = read(join(repo, 'packages', 'client', 'src', 'app.ts'))
const handled = new Set([...appSource.matchAll(/^\s+case '([a-z.-]+)':/gm)].map((m) => m[1]))
const keyCommand = new Map()
for (const m of keymapSource.matchAll(/^\s{2}([a-z_]+): \{ defaults: \[[^\]]*\], command: (?:null|'([^']+)')/gm)) keyCommand.set(`keys.${m[1]}`, m[2] ?? null)
keyCommand.set('keys.indexed.tabs', 'tab.switch')
keyCommand.set('keys.indexed.workspaces', 'workspace.switch')
keyCommand.set('keys.indexed.agents', 'agent.focus')
keyCommand.set('keys.command', 'custom.command')
const keyUnhandled = (key) => {
  if (!keyCommand.has(key)) return null
  const command = keyCommand.get(key)
  if (command === null) return parsedKeys.has(key) ? null : 'no herdr-ts surface, and not marked parsed'
  return handled.has(command) ? null : `\`${command}\` has no handler in the client`
}

// ---- compare ----------------------------------------------------------------------
const tally = (rows) => {
  const inScope = rows.filter((r) => r.status !== 'excluded')
  const done = inScope.filter((r) => r.status === 'done').length
  const parsed = inScope.filter((r) => r.status === 'parsed').length
  return { done, parsed, total: inScope.length, excluded: rows.length - inScope.length, pct: inScope.length ? Math.round((100 * done) / inScope.length) : 0 }
}
const status = (have, ...texts) => {
  const why = exclusion(...texts)
  return why !== null ? { status: 'excluded', note: why } : { status: have ? 'done' : 'missing', note: '' }
}

const methodRows = herdrMethods.map((name) => ({ name, ...status(tsMethods.has(name), name) }))
const eventRows = herdrEvents.map((name) => ({ name, ...status(tsEvents.has(name), name) }))
const keyRows = herdrKeys.map((k) => {
  const row = { name: k.key, section: k.section, ...status(tsKeys.has(k.key), k.key, k.section, /^windows only/i.test(k.description ?? '') ? 'Windows only' : '') }
  if (row.status === 'done' && parsedKeys.has(k.key)) return { ...row, status: 'parsed', note: parsedKeys.get(k.key) }
  const unhandled = row.status === 'done' ? keyUnhandled(k.key) : null
  if (unhandled !== null) return { ...row, status: 'missing', note: unhandled }
  if (row.status === 'done' && keyCommand.get(k.key)) {
    const alias = aliasKeys.has(k.key) ? `; alias: ${aliasKeys.get(k.key).map((a) => `\`${a}\``).join(', ')}` : ''
    return { ...row, note: `\`${keyCommand.get(k.key)}\`${alias}` }
  }
  if (row.status === 'done' && aliasKeys.has(k.key)) return { ...row, note: `alias: ${aliasKeys.get(k.key).map((a) => `\`${a}\``).join(', ')}` }
  return row
})
const cliRows = herdrCli.map((c) => ({ name: c.leaf, section: c.section, ...status(CLI_HAVE.has(c.leaf), c.leaf, c.section) }))

// `herdr api schema` prints the schema bundled in assets/herdr/; it must be herdr's
// file as it is, and every method it lists must be one our socket answers.
const bundledSchemaText = read(join(repo, 'assets', 'herdr', 'herdr-api.schema.json'))
const bundledSchemaCurrent = bundledSchemaText === read(join(docs, 'api', 'herdr-api.schema.json'))
const bundledUnanswered = herdrMethods.filter((m) => !tsMethods.has(m) && exclusion(m) === null)

const herdrKeySet = new Set(herdrKeys.map((k) => k.key))
const tsOnlyKeys = [...tsKeys].filter((k) => !herdrKeySet.has(k)).sort()
const tsOnlyMethods = [...ownMethods].filter((m) => !herdrMethods.includes(m)).sort()

let commit = 'unknown'
try { commit = execFileSync('git', ['-C', herdr, 'log', '-1', '--format=%h %cs'], { encoding: 'utf8' }).trim() } catch {}

const surfaces = [
  ['Socket API methods', tally(methodRows)],
  ['Subscription events', tally(eventRows)],
  ['CLI leaf commands', tally(cliRows)],
  ['Config keys', tally(keyRows)]
]
const all = surfaces.reduce((acc, [, t]) => ({ done: acc.done + t.done, total: acc.total + t.total }), { done: 0, total: 0 })

const mark = { done: '**done**', missing: '—', excluded: 'excluded', parsed: 'parsed' }
const table = (rows, withSection) => {
  const head = withSection ? '| Section | Item | Status | Note |\n|---|---|---|---|' : '| Item | Status | Note |\n|---|---|---|'
  const body = rows.map((r) => withSection
    ? `| ${r.section} | \`${r.name}\` | ${mark[r.status]} | ${r.note} |`
    : `| \`${r.name}\` | ${mark[r.status]} | ${r.note} |`)
  return [head, ...body].join('\n')
}

const out = `# herdr parity scoreboard

**Generated by \`scripts/herdr-parity.mjs\`. Do not edit by hand; rerun it.**

Measured against herdr \`${commit}\`, from herdr's own API schema, config reference and
CLI reference. \`PARITY.md\` measures against the herdr-sidebar plugin and stays as the
record of phases 7–12; this file is the measure for phases 14–22.

Excluded from the denominators: Windows, kitty graphics, live handoff, wire format,
remote (phase 6) and the mobile layout.

## Summary

| Surface | Done | In scope | % | Excluded | Parsed only |
|---|---|---|---|---|---|
${surfaces.map(([name, t]) => `| ${name} | ${t.done} | ${t.total} | ${t.pct}% | ${t.excluded} | ${t.parsed} |`).join('\n')}
| **All** | **${all.done}** | **${all.total}** | **${Math.round((100 * all.done) / all.total)}%** | | |

*Parsed only* counts herdr keys herdr-ts reads and validates but that have no effect
yet (the note says why, or which phase brings it). They are in the denominator and not
in *Done*.

Not yet measured here: agent manifests and integrations, modes and overlays. Those
land with phases 17–18. Keybinding entries are the \`keys.*\` rows below: one is done only
when its key reaches a client handler (the note names the herdr-ts command it runs).

## Socket API methods

Bundled schema (\`assets/herdr/herdr-api.schema.json\`, printed by \`herdr api schema\`):
${bundledSchemaCurrent ? "identical to herdr's" : "**differs from herdr's; copy it again**"}${bundledUnanswered.length === 0 ? ', and every in-scope method in it is answered.' : `; unanswered: ${bundledUnanswered.join(', ')}.`}

${table(methodRows, false)}

## Subscription events

Lifecycle events are derived by diffing successive session snapshots
(\`packages/daemon/src/herdr-api/events.ts\`); an event counts when the hub emits it.

${table(eventRows, false)}

## CLI leaf commands

${table(cliRows, true)}

## Config keys

Read from \`FIELDS\` in \`packages/core/src/config.ts\`. A key is **done** when it has a
real effect; **parsed** when it is read and validated only. Our older kebab-case keys
load as aliases of the herdr key they match (noted on its row).

${table(keyRows, true)}

## herdr-ts only

Kept, not counted. Config keys here are not in herdr's config reference (three are herdr's own: two legacy keys it still reads, and \`[[keys.command]]\`, which its reference documents elsewhere); aliases of herdr keys are
noted on the herdr key's row instead.

- Methods: ${tsOnlyMethods.map((m) => `\`${m}\``).join(', ')}
- Config keys: ${tsOnlyKeys.map((k) => `\`${k}\``).join(', ')}
`

writeFileSync(join(repo, 'phases', 'HERDR-PARITY.md'), out)
console.log(surfaces.map(([n, t]) => `${n}: ${t.done}/${t.total} (${t.pct}%), ${t.excluded} excluded`).join('\n'))
console.log(`All: ${all.done}/${all.total}`)
