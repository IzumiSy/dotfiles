# misb

`misb` manages Docker Sandboxes for Pi and Herdr. The host controller starts a
port publisher as needed; the Sandbox client asks it to publish ports or open
URLs in the host browser. The Kit installs the shared CLI entry point and
client modules, not the host controller or publisher.

## Host setup (once)

Install Docker Sandboxes (`sbx`), Herdr, Node.js, `peco`, `gh`, Git, and Pi.
From the dotfiles checkout:

```bash
./setup install sbx/misb/cli.mjs
sbx login
sbx setup ssh
# If not already signed in:
gh auth login
pi auth login github-copilot
```

The installer links `~/.local/bin/misb`. The dotfiles Bash configuration
adds that directory to `PATH`; add it yourself if using another shell. If
upgrading from the Bash function, open a fresh shell so it no longer shadows
the executable. On the first interactive launch, `sbx` may ask you to approve
GitHub and Copilot credentials for their specified domains.

## Host commands

| Command | Purpose |
| --- | --- |
| `misb up [id]` | Create and initialize a private Sandbox clone, start it detached, and register it in Herdr. |
| `misb down` | Select a running Sandbox with `peco`, remove its Herdr Machine registrations, and stop it without deleting the Sandbox. The internal Kit builder is excluded. |
| `misb ls [args...]` | Pass arguments directly to `sbx ls`. |
| `misb prune [args...]` | Pass arguments directly to `sbx prune`; saved Herdr Machine profiles are not removed. |
| `misb archive [sandbox-name]` | Copy Pi sessions to a private host archive. With no name, archive all running Sandboxes except the internal Kit builder. |
| `misb service start` | Start the host service if it isn't already running, without starting or creating a Sandbox. |
| `misb service status` | Check whether the host service is running, stopped, or unreachable on an occupied port. Show the PID when verified; exit with status 0 only when verified running. |

Run `misb up` from a main Git checkout or one of its subdirectories. It does
not support linked worktrees and does not fall back to a read/write host mount.
Each invocation creates a separate Sandbox. Omit the ID to get a new six-digit
hex ID, or pass a task name, such as `misb up docs`. An existing Sandbox with
the same ID in this checkout, even a stopped one, is an error. The full name
printed at startup is `sbx-<repository>-<path hash>-<id>`; Herdr normally shows
`<repository>-<id>`.

On macOS, `misb up` also mounts the entire host `~/Pictures` directory read-only
at the same absolute path inside each new Sandbox (for example,
`/Users/<user>/Pictures`). This lets Pi use the path from a dragged-in screenshot
as-is. If a new file is missing from the directory listing, try its exact path.
The Sandbox can read everything there but cannot edit or delete host files.
The host directory must exist and must not be a symlink. Existing Sandbox mounts
are unchanged.

Open a Herdr workspace on that Machine and run `pi` in a pane. `misb down`
removes profiles targeting `<sandbox-name>.sbx` before stopping, so Herdr does
not wake the Sandbox by reconnecting. To resume the same Sandbox and register
it again:

```bash
sbx run -d --name <sandbox-name>
herdr machine add <sandbox-name>.sbx --remote-session default
```

`misb up` starts the shared host service as needed; `misb down` leaves it
running. After a host restart, use `misb service start` to start it without
creating another Sandbox. If an old publisher is still running, stop that
publisher process first; `misb service start` doesn't replace a running one.
Background publisher logs stay in
`${XDG_STATE_HOME:-$HOME/.local/state}/misb/port-publisher.log`.

## Archive Pi sessions before deleting a Sandbox

Quit Pi to finish writing its session, then run `misb archive <sandbox-name>`
on the host, or `misb archive` to archive all running Sandboxes. In bulk mode,
failures are reported per Sandbox without skipping the rest, and the command
exits nonzero if any archive fails. This copies `.jsonl` files from Pi's default
session directory (`/home/agent/.pi/agent/sessions`), not credentials or settings. Each invocation
writes a separate snapshot and prints its path under
`${XDG_STATE_HOME:-$HOME/.local/state}/misb/pi-sessions/<sandbox-uuid>/`.
Treat snapshots as sensitive: they can include conversation text and command
output. Custom Pi session directories are not included.

If you explicitly name a stopped Sandbox, Docker starts it to copy the files
and `misb` leaves it running. A running Sandbox that stops just as copying
begins may also be started by Docker. To prune it afterward, stop it again.
`misb prune` and `sbx rm` do not archive automatically; check that the archive
succeeded before deleting the Sandbox.

## Sandbox commands

| Command | Purpose |
| --- | --- |
| `misb map` | Select a reachable TCP listener, then enter a host port or leave it blank to reuse a mapping or let Docker assign one. |
| `misb unmap` | Select and remove an active loopback TCP mapping for this Sandbox. |
| `misb open` | Select a mapping and open its HTTP URL in the host browser. With no mappings, type `y` to run `misb map` in place, or press Enter to skip. |
| `misb exit` | Ask the host to unregister and stop this Sandbox, without deleting it. |

Port commands only handle IPv4 loopback TCP mappings and HTTP URLs. If a
localhost-only listener does not show up immediately, wait about a second for
the Kit's relay or bind the service to `0.0.0.0` inside the Sandbox.

`misb exit` stops all processes in this Sandbox. Save your work first; the
command reports that the host accepted the request, not that stopping has
completed. Check `misb ls` and the publisher log on the host if it stays
running. Existing enrollments and port commands remain compatible, but the
new command needs a new Kit build and the updated host publisher. See the
[Kit README](../README.md) for the network and credential boundaries.
