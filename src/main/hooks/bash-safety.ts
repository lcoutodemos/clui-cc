/**
 * Bash auto-approval classifier.
 *
 * Decides which Bash commands run without a permission card. A command is
 * auto-approved only when every part of it can be parsed and every command in
 * it is on a short list of programs that cannot run other programs, write
 * files or reach the network. Anything else returns false and gets a card.
 *
 * The parser is deliberately strict. It rejects any shell syntax it does not
 * model (substitution, expansion, redirection, escapes, subshells, background
 * jobs, newlines), so a command can only be approved when its meaning is clear.
 */

// Programs with no option that runs another program, writes a file or uses the network.
// printf is left out because zsh's printf evaluates array subscripts, which can run $(...).
// lsof is left out because `lsof -i @host` makes a DNS lookup for a chosen name.
const READ_ONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'wc', 'stat',
  'ls', 'pwd', 'echo', 'date', 'whoami', 'uname',
  'which', 'type',
  'grep', 'egrep', 'fgrep',
  'basename', 'dirname', 'realpath',
  'df', 'du', 'ps', 'uptime',
  'sw_vers', 'mdls', 'mdfind',
  'diff', 'cmp', 'comm', 'cut', 'tr', 'jq',
])

// Programs approved only as `<name> --version`. They read no project config at that point.
const VERSION_ONLY_COMMANDS = new Set(['node', 'python', 'python3', 'ruby', 'java', 'javac'])

// find options that only select or print. Any other option gets a card, because the find
// that runs may be BSD find, GNU find or bfs, and each has its own options that run
// programs or delete files (-exec, -delete, bfs's -rm, ...).
const FIND_SAFE_OPTIONS = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex',
  '-type', '-maxdepth', '-mindepth', '-depth', '-prune',
  '-newer', '-size', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin',
  '-empty', '-perm', '-user', '-group', '-links', '-inum', '-samefile',
  '-print', '-print0', '-ls',
  '-not', '-a', '-o', '-and', '-or',
  '-L', '-H', '-P', '-follow', '-xdev', '-mount',
])
// Numeric values such as `-mtime -7` or `-size +10k`.
const FIND_NUMERIC_VALUE = /^[-+]?\d/

// git subcommands that only read the repository. Network subcommands are left out.
// grep is left out because `git grep -O<cmd>` runs a command, and git accepts -O inside
// option clusters and abbreviated long options. Claude Code has its own Grep tool.
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files',
  'blame', 'describe', 'shortlog',
  'branch', 'tag', 'remote',
])

// Options that make branch, tag and remote list instead of change something.
const GIT_LIST_OPTIONS: Record<string, Set<string>> = {
  branch: new Set(['-a', '-r', '-v', '-vv', '-l', '--all', '--remotes', '--list', '--show-current', '--verbose']),
  tag: new Set(['-l', '--list']),
  remote: new Set(['-v', '--verbose']),
}

// Characters allowed outside quotes. Everything else (`$`, backtick, `\`, `<`, `>`,
// `(`, `)`, `#`, `!`, newline and other control characters) makes the command unsafe.
const UNQUOTED_WORD_CHAR = /^[A-Za-z0-9_\-./:=,@%+~*?[\]{}^]$/
const GLOB_CHAR = /[*?[\]{}]/
// Characters not allowed inside double quotes, because bash expands them there.
const DOUBLE_QUOTE_UNSAFE = new Set(['$', '`', '\\', '!'])
// Redirections that only discard output. Allowed as whole words outside quotes.
const DISCARD_REDIRECTIONS = ['2>/dev/null', '>/dev/null', '2>&1']
const WORD_BOUNDARY = new Set([' ', '\t', '|', ';', '&'])

interface Word {
  /** The word with quotes removed. */
  value: string
  /** True when the word holds an unquoted glob or brace character the shell would expand. */
  expands: boolean
}

/**
 * Split a command into segments of words, separated by `|`, `||`, `&&` and `;`.
 * Returns null for anything outside the small subset of shell syntax it models.
 */
export function parseCommand(command: string): Word[][] | null {
  const segments: Word[][] = []
  let words: Word[] = []
  let value = ''
  let expands = false
  let inWord = false
  let quote: "'" | '"' | null = null

  const endWord = () => {
    if (inWord) words.push({ value, expands })
    value = ''
    expands = false
    inWord = false
  }
  const endSegment = (): boolean => {
    endWord()
    if (words.length === 0) return false
    segments.push(words)
    words = []
    return true
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    const code = ch.charCodeAt(0)
    // No newlines or control characters anywhere, quoted or not (tab is allowed as a separator).
    if ((code < 0x20 && ch !== '\t') || code === 0x7f) return null

    if (quote === "'") {
      if (ch === "'") quote = null
      else value += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (DOUBLE_QUOTE_UNSAFE.has(ch)) return null
      else value += ch
      continue
    }

    if (!inWord) {
      const discard = DISCARD_REDIRECTIONS.find((r) =>
        command.startsWith(r, i) && (i + r.length === command.length || WORD_BOUNDARY.has(command[i + r.length])))
      if (discard) {
        i += discard.length - 1
        continue
      }
    }

    if (ch === ' ' || ch === '\t') {
      endWord()
    } else if (ch === "'" || ch === '"') {
      quote = ch
      inWord = true
    } else if (ch === '|') {
      if (command[i + 1] === '|') i++
      if (!endSegment()) return null
    } else if (ch === '&') {
      // `&&` only. A single `&` starts a background job.
      if (command[i + 1] !== '&') return null
      i++
      if (!endSegment()) return null
    } else if (ch === ';') {
      if (!endSegment()) return null
    } else if (UNQUOTED_WORD_CHAR.test(ch)) {
      if (GLOB_CHAR.test(ch)) expands = true
      value += ch
      inWord = true
    } else {
      return null
    }
  }

  if (quote) return null
  if (!endSegment()) return null
  return segments
}

function isSafeGit(args: Word[]): boolean {
  if (args.length === 1 && args[0].value === '--version') return true
  // --no-pager is the one global option allowed before the subcommand.
  while (args[0]?.value === '--no-pager') args = args.slice(1)
  // The subcommand must come first. Global options such as -c, -C and -p change what git runs.
  const sub = args[0]?.value
  if (!sub || !GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return false

  const rest = args.slice(1)
  const listOptions = GIT_LIST_OPTIONS[sub]
  if (listOptions) return rest.every((w) => listOptions.has(w.value))

  // --output writes a file. --ext-diff runs a configured program. git rejects
  // abbreviations of these two for diff, log and show. --help can open a browser and
  // --show-signature runs gpg.
  return !rest.some(({ value }) =>
    value.startsWith('--output') || value === '--ext-diff' || value === '--help' || value === '--show-signature')
}

function isSafeSegment(words: Word[]): boolean {
  const [first, ...args] = words
  // Quoting a command name does not change what runs, but expansion and paths do.
  const cmd = first.value
  if (first.expands || cmd.includes('/') || cmd.includes('=')) return false

  // A glob in an argument can expand to a file named like an option (for example `-delete`).
  // That only matters for programs that have dangerous options.
  const hasExpansion = args.some((w) => w.expands)

  if (READ_ONLY_COMMANDS.has(cmd)) return true

  if (VERSION_ONLY_COMMANDS.has(cmd)) {
    return args.length === 1 && args[0].value === '--version'
  }

  if (cmd === 'find') {
    if (hasExpansion) return false
    return args.every(({ value }) =>
      !value.startsWith('-') || FIND_SAFE_OPTIONS.has(value) || FIND_NUMERIC_VALUE.test(value))
  }

  if (cmd === 'git') {
    if (hasExpansion) return false
    return isSafeGit(args)
  }

  if (cmd === 'defaults') {
    const sub = args[0]?.value
    return sub === 'read' || sub === 'read-type' || sub === 'domains'
  }

  return false
}

/** True when a Bash command can run without a permission card. */
export function isSafeBashCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false
  if (!command.trim()) return false
  const segments = parseCommand(command)
  if (!segments) return false
  return segments.every(isSafeSegment)
}
