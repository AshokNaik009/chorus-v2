/**
 * herdr's `pane.process_info`: the pane's shell, and the processes of the job in the
 * foreground of its terminal (`src/app/api/panes.rs` `handle_pane_process_info`,
 * `src/platform/*` `foreground_job`).
 *
 * herdr reads the kernel directly (`tcgetpgrp`, `proc_pidinfo`, procfs). This asks
 * `ps`, which reads the same tables on both macOS and Linux: `tpgid` of the shell is the
 * terminal's foreground process group, and the job is every process in that group.
 *
 * Divergence: `argv` is the `ps` command line split on spaces, so an argument that
 * itself contains a space is split too; herdr reads the real argv vector. `tty` is
 * omitted, as herdr omits it.
 */
import { execFile } from 'node:child_process'
import { liveCwd } from '../cwd.js'

const TIMEOUT_MS = 2_000

function ps(args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('ps', [...args], { encoding: 'utf8', timeout: TIMEOUT_MS }, (error, stdout) => {
      resolve(error !== null && stdout.length === 0 ? null : stdout)
    })
  })
}

export interface ProcessInfo {
  pane_id: string
  shell_pid?: number
  foreground_process_group_id?: number
  foreground_processes?: {
    pid: number
    name: string
    argv0?: string
    argv?: string[]
    cmdline?: string
    cwd?: string
  }[]
}

export async function processInfo(paneId: string, shellPid: number | null): Promise<ProcessInfo> {
  const info: ProcessInfo = { pane_id: paneId }
  if (shellPid === null) return info
  info.shell_pid = shellPid
  const tpgid = Number.parseInt((await ps(['-o', 'tpgid=', '-p', String(shellPid)]))?.trim() ?? '', 10)
  if (!Number.isSafeInteger(tpgid) || tpgid <= 0) return info
  info.foreground_process_group_id = tpgid

  // `comm` is the executable (a path on macOS, the name on Linux); `args` is last
  // because it is the column that may contain spaces.
  const table = await ps(['-axo', 'pid=,pgid=,comm='])
  const pids: { pid: number; name: string }[] = []
  for (const line of (table ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
    if (match === null || Number(match[2]) !== tpgid) continue
    const comm = (match[3] ?? '').trim()
    pids.push({ pid: Number(match[1]), name: comm.slice(comm.lastIndexOf('/') + 1) })
  }
  const processes = []
  for (const { pid, name } of pids.sort((a, b) => a.pid - b.pid)) {
    const cmdline = (await ps(['-o', 'args=', '-p', String(pid)]))?.trim()
    const argv = cmdline === undefined || cmdline.length === 0 ? undefined : cmdline.split(/\s+/u)
    const cwd = await liveCwd(pid)
    processes.push({
      pid,
      name,
      ...(argv === undefined ? {} : { argv0: argv[0] as string, argv, cmdline: cmdline as string }),
      ...(cwd === null ? {} : { cwd })
    })
  }
  if (processes.length > 0) info.foreground_processes = processes
  return info
}
