/**
 * `herdr completion <shell>`: shell completion scripts in the shape herdr generates them.
 *
 * herdr builds its scripts with `clap_complete` from its clap command tree
 * (`src/cli/completion.rs`). We have no clap, so this file is a port of what
 * `clap_complete` emits for bash, zsh, fish, elvish and powershell, driven by our own
 * command tree: `HERDR_COMMANDS` (every command this CLI answers, with its flags and
 * positionals) plus herdr's help strings for each command (`ABOUT`, from herdr's
 * `.about(...)` calls). The function names, conditions and layout are clap's, so a
 * setup written for herdr's script (`source <(herdr completion zsh)`, `_herdr` on
 * `fpath`) works unchanged; the commands offered are the ones implemented here.
 */
import { HERDR_COMMANDS, type HerdrCommand } from '../herdr-cli.js'
import { err, isHelp, out } from './common.js'

export const SUPPORTED_SHELLS = ['bash', 'elvish', 'fish', 'powershell', 'zsh'] as const
type Shell = (typeof SUPPORTED_SHELLS)[number]

interface Option {
  readonly long: string
  readonly short?: string
  readonly help?: string
  /** The value's name, when the option takes one. */
  readonly value?: string
  readonly choices?: readonly string[]
  readonly path?: boolean
  readonly repeat?: boolean
}
interface Positional {
  readonly name: string
  readonly value: string
  readonly required: boolean
  readonly multiple: boolean
  readonly choices?: readonly string[]
}
interface Node {
  readonly name: string
  readonly about: string
  readonly aliases: string[]
  options: Option[]
  positionals: Positional[]
  readonly children: Node[]
}

/** herdr's `.about(...)` for each command, by path. */
const ABOUT: Readonly<Record<string, string>> = {
  completion: 'Generate shell completion scripts',
  update: 'Download and install the latest version',
  status: 'Show local client and running server status',
  'status server': 'Show running server status',
  'status client': 'Show local client status',
  channel: 'Manage stable and preview update channels',
  'channel show': 'Print the configured update channel',
  'channel set': 'Choose the update channel',
  server: 'Run or control the headless server',
  'server stop': 'Stop the running server',
  'server reload-config': 'Reload config in the running server',
  'server agent-manifests': 'Show active agent detection manifests',
  'server update-agent-manifests': 'Fetch and reload agent detection manifests',
  'server reload-agent-manifests': 'Reload local agent detection manifest overrides',
  api: 'Inspect socket API metadata and live runtime state',
  'api snapshot': 'Print the live session snapshot',
  'api schema': 'Print or write the bundled API schema',
  workspace: 'Manage workspaces over the socket API',
  'workspace list': 'List workspaces',
  'workspace create': 'Create a workspace',
  'workspace get': 'Show a workspace',
  'workspace focus': 'Focus a workspace',
  'workspace rename': 'Rename a workspace',
  'workspace report-metadata': 'Report display-only workspace metadata',
  'workspace close': 'Close a workspace',
  worktree: 'Manage Git worktree-backed workspaces',
  'worktree list': 'List worktree workspaces',
  'worktree create': 'Create and open a Git worktree',
  'worktree open': 'Open an existing Git worktree',
  'worktree remove': 'Remove a worktree checkout',
  tab: 'Manage tabs over the socket API',
  'tab list': 'List tabs',
  'tab create': 'Create a tab',
  'tab get': 'Show a tab',
  'tab focus': 'Focus a tab',
  'tab rename': 'Rename a tab',
  'tab close': 'Close a tab',
  notification: 'Show Herdr notifications',
  'notification show': 'Show a notification',
  agent: 'Control and inspect agent panes',
  'agent list': 'List agents',
  'agent get': 'Show an agent',
  'agent read': 'Read agent terminal output',
  'agent send-keys': 'Send key presses to an agent',
  'agent prompt': 'Submit a prompt to an agent',
  'agent rename': 'Rename an agent',
  'agent focus': 'Focus an agent',
  'agent wait': 'Wait until an agent reaches one of the requested states',
  'agent attach': 'Attach directly to an agent terminal',
  'agent start': 'Start a supported interactive agent in an existing pane',
  'agent explain': 'Explain agent detection state',
  pane: 'Control terminal panes',
  'pane list': 'List panes',
  'pane current': 'Show the current pane',
  'pane get': 'Show a pane',
  'pane layout': 'Show pane layout information',
  'pane process-info': 'Show pane process information',
  'pane neighbor': 'Find a pane neighbor',
  'pane edges': 'Show pane edge information',
  'pane focus': 'Focus a neighboring pane',
  'pane resize': 'Resize a pane split',
  'pane zoom': 'Toggle or set pane zoom',
  'pane read': 'Read pane terminal output',
  'pane rename': 'Rename a pane',
  'pane input': 'Set pane input routing',
  'pane split': 'Split a pane',
  'pane swap': 'Swap panes',
  'pane move': 'Move a pane',
  'pane close': 'Close a pane',
  'pane send-text': 'Send literal text to a pane',
  'pane send-keys': 'Send key presses to a pane',
  'pane wait-output': 'Wait for matching pane output',
  'pane run': 'Run a command in a pane',
  'pane report-agent': 'Report pane agent lifecycle state',
  'pane report-agent-session': 'Report pane agent session identity',
  'pane release-agent': 'Release pane agent lifecycle authority',
  'pane report-metadata': 'Report display-only pane metadata',
  terminal: 'Attach to or observe raw terminal streams',
  'terminal attach': 'Attach directly to a terminal stream',
  'terminal session': 'Work with terminal sessions',
  'terminal session control': 'Control a terminal stream',
  'terminal session observe': 'Observe a terminal stream',
  'terminal title': 'Manage the outer terminal title',
  'terminal title set': 'Set the outer terminal title',
  'terminal title clear': 'Clear the outer terminal title',
  session: 'Manage named persistent sessions',
  'session list': 'List sessions',
  'session attach': 'Attach to a session',
  'session stop': 'Stop a session',
  'session delete': 'Delete a stopped session',
  integration: 'Manage built-in agent integrations',
  'integration install': 'Install an integration',
  'integration uninstall': 'Uninstall an integration',
  'integration status': 'Show integration status',
  plugin: 'Install and run workflow plugins',
  'plugin install': 'Install a plugin from GitHub',
  'plugin uninstall': 'Uninstall a plugin',
  'plugin update': 'Update GitHub-installed plugins',
  'plugin link': 'Link a local plugin',
  'plugin unlink': 'Unlink a local plugin',
  'plugin enable': 'Enable a plugin',
  'plugin disable': 'Disable a plugin',
  'plugin list': 'List installed plugins',
  'plugin config-dir': 'Print a plugin config directory',
  'plugin action': 'List or invoke plugin actions',
  'plugin action list': 'List plugin actions',
  'plugin action invoke': 'Invoke a plugin action',
  'plugin log': 'Inspect plugin command logs',
  'plugin log list': 'List plugin command logs',
  'plugin pane': 'Manage plugin-owned panes',
  'plugin pane open': 'Open a plugin pane',
  'plugin pane focus': 'Focus a plugin pane',
  'plugin pane close': 'Close a plugin pane'
}

/** herdr's top-level order (`src/cli/spec.rs`). */
const ROOT_ORDER = ['completion', 'update', 'status', 'channel', 'server', 'api', 'workspace', 'worktree', 'tab', 'notification', 'agent', 'pane', 'terminal', 'session', 'integration', 'plugin']
const FLAG_HELP: Readonly<Record<string, string>> = { '--env': 'Set an environment variable for the launched process' }
/** Flags that take a path (`ValueHint::AnyPath`). */
const PATH_FLAGS = new Set(['--cwd', '--path', '--output'])

const node = (name: string, about: string): Node => ({ name, about, aliases: [], options: [], positionals: [], children: [] })

function optionsOf(command: HerdrCommand): Option[] {
  const options: Option[] = []
  if (command.paneTarget !== undefined) options.push({ long: 'pane', value: 'PANE_ID' })
  for (const [flag, spec] of Object.entries(command.flags ?? {})) {
    if (!flag.startsWith('--')) continue
    const long = flag.slice(2)
    const help = FLAG_HELP[flag]
    if (spec.kind === 'bool') options.push({ long, ...(help === undefined ? {} : { help }) })
    else {
      options.push({
        long,
        value: long.toUpperCase().replace(/-/gu, '_'),
        ...(help === undefined ? {} : { help }),
        ...(spec.choices === undefined ? {} : { choices: spec.choices.map((choice) => choice) }),
        ...(PATH_FLAGS.has(flag) ? { path: true } : {}),
        ...(spec.kind === 'list' || spec.kind === 'map' || spec.kind === 'env' ? { repeat: true } : {})
      })
    }
  }
  if (command.paneTarget !== undefined) options.push({ long: 'current' })
  // clap lists options that take a value before plain flags.
  return [...options.filter((option) => option.value !== undefined), ...options.filter((option) => option.value === undefined)]
}

function positionalsOf(command: HerdrCommand): Positional[] {
  const choices: Readonly<Record<string, readonly string[]>> = { shell: SUPPORTED_SHELLS, channel: ['stable', 'preview'] }
  return (command.positionals ?? []).map((spec) => {
    const multiple = spec.kind === 'keys'
    const name = spec.kind === 'keys' ? 'key' : spec.param
    const required = spec.optional !== true && !(spec.kind === 'pane' && command.paneTarget !== undefined)
    return { name, value: name.toUpperCase(), required, multiple, ...(choices[spec.param] === undefined ? {} : { choices: choices[spec.param] }) }
  })
}

/** The command tree this CLI answers, in herdr's order where herdr has one. */
export function completionTree(): Node {
  const root = node('herdr', 'terminal workspace manager for AI coding agents')
  root.options = [
    { long: 'session', value: 'NAME', help: 'Use or create a named persistent session' },
    { long: 'help', short: 'h', help: 'Show help' },
    { long: 'version', short: 'V', help: 'Print version and exit' }
  ]
  for (const command of HERDR_COMMANDS) {
    if (command.path[0] === 'completions') continue
    let parent = root
    command.path.forEach((word, depth) => {
      const key = command.path.slice(0, depth + 1).join(' ')
      let child = parent.children.find((entry) => entry.name === word)
      if (child === undefined) {
        child = node(word, ABOUT[key] ?? '')
        parent.children.push(child)
      }
      parent = child
    })
    parent.options = optionsOf(command)
    parent.positionals = positionalsOf(command)
  }
  const completion = root.children.find((entry) => entry.name === 'completion')
  completion?.aliases.push('completions')
  const rank = (name: string): number => (ROOT_ORDER.includes(name) ? ROOT_ORDER.indexOf(name) : ROOT_ORDER.length)
  root.children.sort((a, b) => rank(a.name) - rank(b.name))
  return root
}

// ---- bash --------------------------------------------------------------------------

function walk(start: Node, visit: (node: Node, path: string[]) => void, path: string[] = [start.name]): void {
  visit(start, path)
  for (const child of start.children) walk(child, visit, [...path, child.name])
}

const bashName = (path: readonly string[]): string => path.join('__subcmd__')

function bash(root: Node): string {
  const lines: string[] = []
  const transitions: string[] = []
  const bodies: [string, string][] = []
  walk(root, (current, path) => {
    for (const child of current.children) {
      for (const name of [child.name, ...child.aliases]) {
        transitions.push(`            ${bashName(path)},${name})\n                cmd="${bashName([...path, child.name])}"\n                ;;`)
      }
    }
    const opts = [
      ...current.options.filter((option) => option.short !== undefined).map((option) => `-${option.short}`),
      ...current.options.map((option) => `--${option.long}`),
      ...current.positionals.flatMap((positional) =>
        positional.choices !== undefined ? [...positional.choices] : [positional.multiple ? `[${positional.value}]...` : positional.required ? `<${positional.value}>` : `[${positional.value}]`]
      ),
      ...current.children.flatMap((child) => [child.name, ...child.aliases])
    ]
    let body = `        ${bashName(path)})\n            opts="${opts.join(' ')}"\n`
    body += `            if [[ \${cur} == -* || \${COMP_CWORD} -eq ${path.length} ]] ; then\n                COMPREPLY=( $(compgen -W "\${opts}" -- "\${cur}") )\n                return 0\n            fi\n`
    body += '            case "${prev}" in\n'
    for (const option of current.options.filter((entry) => entry.value !== undefined)) {
      const reply = option.choices !== undefined ? `COMPREPLY=($(compgen -W "${option.choices.join(' ')}" -- "\${cur}"))` : 'COMPREPLY=($(compgen -f "${cur}"))'
      for (const name of [`--${option.long}`, ...(option.short === undefined ? [] : [`-${option.short}`])]) {
        body += `                ${name})\n                    ${reply}\n                    return 0\n                    ;;\n`
      }
    }
    body += '                *)\n                    COMPREPLY=()\n                    ;;\n            esac\n'
    body += '            COMPREPLY=( $(compgen -W "${opts}" -- "${cur}") )\n            return 0\n            ;;'
    bodies.push([bashName(path), body])
  })
  transitions.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  bodies.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  lines.push('_herdr() {')
  lines.push('    local i cur prev opts cmd')
  lines.push('    COMPREPLY=()')
  lines.push('    if [[ "${BASH_VERSINFO[0]}" -ge 4 ]]; then')
  lines.push('        cur="$2"')
  lines.push('    else')
  lines.push('        cur="${COMP_WORDS[COMP_CWORD]}"')
  lines.push('    fi')
  lines.push('    prev="$3"')
  lines.push('    cmd=""')
  lines.push('    opts=""')
  lines.push('')
  lines.push('    for i in "${COMP_WORDS[@]:0:COMP_CWORD}"')
  lines.push('    do')
  lines.push('        case "${cmd},${i}" in')
  lines.push('            ",$1")\n                cmd="herdr"\n                ;;')
  lines.push(...transitions)
  lines.push('            *)\n                ;;')
  lines.push('        esac')
  lines.push('    done')
  lines.push('')
  lines.push('    case "${cmd}" in')
  lines.push(...bodies.map(([, body]) => body))
  lines.push('    esac')
  lines.push('}')
  lines.push('')
  lines.push('if [[ "${BASH_VERSINFO[0]}" -eq 4 && "${BASH_VERSINFO[1]}" -ge 4 || "${BASH_VERSINFO[0]}" -gt 4 ]]; then')
  lines.push('    complete -F _herdr -o nosort -o bashdefault -o default herdr')
  lines.push('else')
  lines.push('    complete -F _herdr -o bashdefault -o default herdr')
  lines.push('fi')
  return `${lines.join('\n')}\n`
}

// ---- zsh ---------------------------------------------------------------------------

const zshEscape = (text: string): string => text.replace(/\\/gu, '\\\\').replace(/'/gu, "'\\''").replace(/\[/gu, '\\[').replace(/\]/gu, '\\]').replace(/:/gu, '\\:')

function zshArgs(current: Node): string[] {
  const specs: string[] = []
  for (const option of current.options) {
    const help = `[${zshEscape(option.help ?? '')}]`
    const value = option.value === undefined ? '' : `:${option.value}:${option.choices !== undefined ? `(${option.choices.join(' ')})` : option.path === true ? '_files' : '_default'}`
    const star = option.repeat === true ? '*' : ''
    if (option.short !== undefined) specs.push(`'${star}-${option.short}${help}${value}'`)
    specs.push(`'${star}--${option.long}${help}${value}'`)
  }
  for (const positional of current.positionals) {
    const action = positional.choices !== undefined ? `(${positional.choices.join(' ')})` : '_default'
    specs.push(positional.multiple ? `'*::${positional.name}:${action}'` : `'${positional.required ? ':' : '::'}${positional.name}:${action}'`)
  }
  return specs
}

function zshCase(current: Node, path: string[], indent: string): string {
  let text = `_arguments "\${_arguments_options[@]}" : \\\n`
  for (const spec of zshArgs(current)) text += `${spec} \\\n`
  if (current.children.length > 0) {
    const fn = `_${bashName(path)}_commands`
    text += `":: :${fn}" \\\n"*::: :->${current.name}" \\\n`
  }
  text += '&& ret=0\n'
  if (current.children.length === 0) return text
  const context = path.length === 1 ? 'herdr-command' : `${path.slice(1).join('-')}-command`
  text += `${indent === '' ? '' : '\n'}    case $state in\n    (${current.name})\n        words=($line[1] "\${words[@]}")\n        (( CURRENT += 1 ))\n`
  text += `        curcontext="\${curcontext%:*:*}:${path.length === 1 ? context : `herdr-${context}`}-$line[1]:"\n        case $line[1] in\n`
  current.children.forEach((child, index) => {
    for (const name of [child.name, ...child.aliases]) {
      text += `${index === 0 && name === child.name ? '            ' : ''}(${name})\n${zshCase(child, [...path, child.name], `${indent}    `)};;\n`
    }
  })
  text += '        esac\n    ;;\nesac\n'
  return text
}

function zsh(root: Node): string {
  let text = '#compdef herdr\n\nautoload -U is-at-least\n\n_herdr() {\n    typeset -A opt_args\n    typeset -a _arguments_options\n    local ret=1\n\n'
  text += '    if is-at-least 5.2; then\n        _arguments_options=(-s -S -C)\n    else\n        _arguments_options=(-s -C)\n    fi\n\n'
  text += '    local context curcontext="$curcontext" state line\n    '
  text += zshCase(root, ['herdr'], '')
  text += '}\n\n'
  walk(root, (current, path) => {
    const fn = `_${bashName(path)}_commands`
    const commands = current.children.flatMap((child) => [child.name, ...child.aliases].map((name) => `'${name}:${zshEscape(child.about)}' \\`))
    text += `(( $+functions[${fn}] )) ||\n${fn}() {\n`
    text += commands.length === 0 ? '    local commands; commands=()\n' : `    local commands; commands=(\n${commands.join('\n')}\n    )\n`
    text += `    _describe -t commands '${path.join(' ')} commands' commands "$@"\n}\n`
  })
  text += '\nif [ "$funcstack[1]" = "_herdr" ]; then\n    _herdr "$@"\nelse\n    compdef _herdr herdr\nfi\n'
  return text
}

// ---- fish --------------------------------------------------------------------------

const fishQuote = (text: string): string => `'${text.replace(/\\/gu, '\\\\').replace(/'/gu, "\\'")}'`

function fishOptions(current: Node, condition: string): string[] {
  return current.options.map((option) => {
    let line = `complete -c herdr -n "${condition}"`
    if (option.short !== undefined) line += ` -s ${option.short}`
    line += ` -l ${option.long}`
    if (option.help !== undefined) line += ` -d ${fishQuote(option.help)}`
    if (option.value !== undefined) {
      line += ' -r'
      if (option.choices !== undefined) line += ` -f -a "${option.choices.map((choice) => `${choice}\\t''`).join('\n')}"`
      else if (option.path === true) line += ' -F'
    }
    return line
  })
}

function fishChildren(current: Node, condition: string): string[] {
  return current.children.flatMap((child) => [child.name, ...child.aliases].map((name) => `complete -c herdr -n "${condition}" -f -a "${name}" -d ${fishQuote(child.about)}`))
}

function fish(root: Node): string {
  const specs = root.options.map((option) => `${option.short === undefined ? '' : `${option.short}/`}${option.long}${option.value === undefined ? '' : '='}`)
  let text = "# Print an optspec for argparse to handle cmd's options that are independent of any subcommand.\n"
  text += `function __fish_herdr_global_optspecs\n\tstring join \\n ${specs.join(' ')}\nend\n\n`
  text += 'function __fish_herdr_needs_command\n\t# Figure out if the current invocation already has a command.\n\tset -l cmd (commandline -opc)\n\tset -e cmd[1]\n'
  text += '\targparse -s (__fish_herdr_global_optspecs) -- $cmd 2>/dev/null\n\tor return\n\tif set -q argv[1]\n'
  text += '\t\t# Also print the command, so this can be used to figure out what it is.\n\t\techo $argv[1]\n\t\treturn 1\n\tend\n\treturn 0\nend\n\n'
  text += 'function __fish_herdr_using_subcommand\n\tset -l cmd (__fish_herdr_needs_command)\n\ttest -z "$cmd"\n\tand return 1\n\tcontains -- $cmd[1] $argv\nend\n\n'
  const lines: string[] = [...fishOptions(root, '__fish_herdr_needs_command'), ...fishChildren(root, '__fish_herdr_needs_command')]
  for (const first of root.children) {
    for (const name of [first.name, ...first.aliases]) {
      const using = `__fish_herdr_using_subcommand ${name}`
      const names = first.children.flatMap((child) => [child.name, ...child.aliases]).join(' ')
      const condition = first.children.length === 0 ? using : `${using}; and not __fish_seen_subcommand_from ${names}`
      lines.push(...fishOptions(first, condition), ...fishChildren(first, condition))
      for (const second of first.children) {
        for (const secondName of [second.name, ...second.aliases]) {
          const nested = `${using}; and __fish_seen_subcommand_from ${secondName}`
          lines.push(...fishOptions(second, nested), ...fishChildren(second, nested))
        }
      }
    }
  }
  return `${text}${lines.join('\n')}\n`
}

// ---- elvish and powershell -------------------------------------------------------------

const describe = (option: Option): string => option.help ?? option.long

function elvish(root: Node): string {
  let text = "\nuse builtin;\nuse str;\n\nset edit:completion:arg-completer[herdr] = {|@words|\n    fn spaces {|n|\n        builtin:repeat $n ' ' | str:join ''\n    }\n"
  text += "    fn cand {|text desc|\n        edit:complex-candidate $text &display=$text' '(spaces (- 14 (wcswidth $text)))$desc\n    }\n"
  text += "    var command = 'herdr'\n    for word $words[1..-1] {\n        if (str:has-prefix $word '-') {\n            break\n        }\n        set command = $command';'$word\n    }\n    var completions = [\n"
  const quote = (value: string): string => `'${value.replace(/'/gu, "''")}'`
  const emit = (current: Node, path: string[]): void => {
    text += `        &${quote(path.join(';'))}= {\n`
    for (const option of current.options) {
      if (option.short !== undefined) text += `            cand -${option.short} ${quote(describe(option))}\n`
      text += `            cand --${option.long} ${quote(describe(option))}\n`
    }
    for (const child of current.children) for (const name of [child.name, ...child.aliases]) text += `            cand ${name} ${quote(child.about)}\n`
    text += '        }\n'
    for (const child of current.children) for (const name of [child.name, ...child.aliases]) emit(child, [...path, name])
  }
  emit(root, ['herdr'])
  text += '    ]\n    $completions[$command]\n}\n'
  return text.slice(1)
}

function powershell(root: Node): string {
  const quote = (value: string): string => `'${value.replace(/'/gu, "''")}'`
  let text = 'using namespace System.Management.Automation\nusing namespace System.Management.Automation.Language\n\n'
  text += "Register-ArgumentCompleter -Native -CommandName 'herdr' -ScriptBlock {\n    param($wordToComplete, $commandAst, $cursorPosition)\n\n"
  text += "    $commandElements = $commandAst.CommandElements\n    $command = @(\n        'herdr'\n        for ($i = 1; $i -lt $commandElements.Count; $i++) {\n"
  text += '            $element = $commandElements[$i]\n            if ($element -isnot [StringConstantExpressionAst] -or\n'
  text += '                $element.StringConstantType -ne [StringConstantType]::BareWord -or\n'
  text += "                $element.Value.StartsWith('-') -or\n                $element.Value -eq $wordToComplete) {\n                break\n        }\n        $element.Value\n    }) -join ';'\n\n"
  text += '    $completions = @(switch ($command) {\n'
  const emit = (current: Node, path: string[]): void => {
    text += `        ${quote(path.join(';'))} {\n`
    for (const option of current.options) {
      // clap pads a short option's list text with a space, and so do we.
      if (option.short !== undefined) text += `            [CompletionResult]::new('-${option.short}', '-${option.short} ', [CompletionResultType]::ParameterName, ${quote(describe(option))})\n`
      text += `            [CompletionResult]::new('--${option.long}', '--${option.long}', [CompletionResultType]::ParameterName, ${quote(describe(option))})\n`
    }
    for (const child of current.children) {
      for (const name of [child.name, ...child.aliases]) text += `            [CompletionResult]::new('${name}', '${name}', [CompletionResultType]::ParameterValue, ${quote(child.about)})\n`
    }
    text += '            break\n        }\n'
    for (const child of current.children) for (const name of [child.name, ...child.aliases]) emit(child, [...path, name])
  }
  emit(root, ['herdr'])
  text += '    })\n\n    $completions.Where{ $_.CompletionText -like "$wordToComplete*" } |\n        Sort-Object -Property ListItemText\n}\n'
  return text
}

export function completionScript(shell: Shell): string {
  const root = completionTree()
  switch (shell) {
    case 'bash':
      return bash(root)
    case 'zsh':
      return zsh(root)
    case 'fish':
      return fish(root)
    case 'elvish':
      return elvish(root)
    case 'powershell':
      return powershell(root)
  }
}

/** herdr's `run_completion_command`. */
export async function completion(args: readonly string[]): Promise<number> {
  const usage = `usage: herdr completion <${SUPPORTED_SHELLS.join('|')}>\n`
  const shell = args[0]
  if (shell === undefined) {
    err(usage)
    return 2
  }
  if (isHelp(shell)) {
    err(usage)
    return 0
  }
  if (args.length !== 1) {
    err(usage)
    return 2
  }
  if (!(SUPPORTED_SHELLS as readonly string[]).includes(shell)) {
    err(`unknown shell: ${shell}\n${usage}`)
    return 2
  }
  out(completionScript(shell as Shell))
  return 0
}
