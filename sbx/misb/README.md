# misb

`misb` manages Docker Sandboxes for Pi and Herdr App. The host controller starts a
port publisher as needed; the Sandbox client asks it to publish ports or open
URLs in the host browser. The Kit installs the shared CLI entry point and
client modules, not the host controller or publisher.

## Host setup (once)

Install Docker Sandboxes (`sbx`), Herdr App (`herdr-app`), herdr-core (`hc`),
Node.js, `peco`, `gh`, Git, and Pi. Open Herdr App before running `misb up`.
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

### Disable SSH agent forwarding

Docker Sandboxes forwards the host SSH agent by default. Keep forwarding off:
otherwise sandbox processes can authenticate with host keys even though the
private keys stay on the host. GitHub HTTPS does not need agent forwarding, and
Herdr can still connect to the sandbox over SSH.

On the host, run the following. This applies to all local sandboxes.
Save any work before restarting the daemon; the restart may interrupt connections.

```bash
sbx settings set ssh.agentForwardingEnabled false
sbx daemon restart
```

## Host commands

| Command | Purpose |
| --- | --- |
| `misb up [id]` | Create and initialize a private Sandbox clone, register it with `hc`, and open a Herdr App Space in the checkout. |
| `misb down` | Select a running Sandbox with `peco`, remove its `hc` Machine registrations, and stop it without deleting the Sandbox. The internal Kit builder is excluded. |
| `misb ls [args...]` | Pass arguments directly to `sbx ls`. |
| `misb prune [args...]` | Pass arguments directly to `sbx prune`; saved `hc` Machine registrations are not removed. |
| `misb service start` | Start the host service if it isn't already running, without starting or creating a Sandbox. |
| `misb service status` | Check whether the host service is running, stopped, or unreachable on an occupied port. Show the PID when verified; exit with status 0 only when verified running. |

Run `misb up` from a main Git checkout or one of its subdirectories. It does
not support linked worktrees and does not fall back to a read/write host mount.
Each invocation creates a separate Sandbox. Omit the ID to get a new six-digit
hex ID, or pass a task name, such as `misb up docs`. An existing Sandbox with
the same ID in this checkout, even a stopped one, is an error. The full name
printed at startup is `sbx-<repository>-<path hash>-<id>`; the new Space is
named `<repository>-<id>`.

On macOS, `misb up` also mounts the entire host `~/Pictures` directory read-only
at the same absolute path inside each new Sandbox (for example,
`/Users/<user>/Pictures`). This lets Pi use the path from a dragged-in screenshot
as-is. If a new file is missing from the directory listing, try its exact path.
The Sandbox can read everything there but cannot edit or delete host files.
The host directory must exist and must not be a symlink. Existing Sandbox mounts
are unchanged.

The Space opens a shell in the clone. Run `pi` there when ready. In the
`main-branches` layout, **Ports** at the right of the tab bar opens a dropdown
anchored to the button for the active misb Sandbox. The badge before **Ports**
counts its published ports. Choose one to open its HTTP URL in the host browser
and close the popup. Use `misb map` in the Sandbox to publish
a port first; the popup never publishes or removes mappings.

**Files** still opens the right pane, on host Spaces as well as Sandbox Spaces.
Its open/closed state is remembered per Space.

The Files button here reuses Herdr's built-in Files view. Herdr's original
Files and Changes buttons remain disabled via its app-wide preference.

If the Sandbox registers but the Space does not open, use `+` next to the Machine in
Herdr App's sidebar. `misb down` removes `hc` registrations targeting
`<sandbox-name>.sbx` before stopping, so `hc` does not reconnect. To resume the
same Sandbox and register it again:

```bash
sbx run -d --name <sandbox-name>
sbx exec --no-progress --user agent --env SHELL=/bin/bash <sandbox-name> \
  /home/agent/.local/bin/hc server start
hc machine add <sandbox-name>.sbx --name <machine-name>
herdr-app do space.new --machine <machine-name> --folder <sandbox-checkout-path>
```

`misb up` starts the shared host service as needed; `misb down` leaves it
running. After a host restart, use `misb service start` to start it without
creating another Sandbox. Before updating the publisher, stop the process
reported by `misb service status`; then run `misb service start` after the update.
Background logs stay in
`${XDG_STATE_HOME:-$HOME/.local/state}/misb/port-publisher.log`.

## Pi session history

`misb up` creates a private host directory for each new Sandbox under
`${XDG_STATE_HOME:-$HOME/.local/state}/misb/pi-sessions/` and prints its path.
New directories are named `<sandbox-name>-<random-suffix>`.
Only Pi's default session directory (`/home/agent/.pi/agent/sessions`) is mounted
read-write. Pi writes history there directly; its settings, credentials, and
custom session directories are not included.

`sbx rm` and `misb prune` leave these host directories in place. This is live
storage, not a backup: changes or deletions inside the mount also affect the
host files. Treat the files as sensitive; they can include conversation text
and command output.

Sandboxes created before this change still store sessions inside the Sandbox.
For those, quit Pi and use `sbx cp` to copy the session directory to a private
host location before deleting the Sandbox. Snapshots from the old `misb archive`
command remain untouched in their original UUID-named directories.

## Sandbox commands

| Command | Purpose |
| --- | --- |
| `misb map` | Select a reachable TCP listener, then enter a host port or leave it blank to reuse a mapping or let Docker assign one. |
| `misb unmap` | Automatically remove mappings whose sandbox port has no TCP listener, then select a remaining mapping to remove. |
| `misb open` | Select a mapping and open its HTTP URL in the host browser. With no mappings, type `y` to run `misb map` in place, or press Enter to skip. |
| `misb exit` | Ask the host to unregister and stop this Sandbox, without deleting it. |
| `misb loopback status` | Check the local relay: `0` if running, `1` if stopped, `2` if the check fails. |
| `misb loopback start` | Start the local relay in the background if stopped. Does not publish host ports. |

Port commands only handle IPv4 loopback TCP mappings and HTTP URLs. If a
localhost-only listener does not show up, run `misb loopback status`. If the
relay is stopped, run `misb loopback start` and retry `misb map`. The relay logs
to `~/loopback-proxy.log`. A running relay does not guarantee that a particular
port is available.

`misb exit` stops all processes in this Sandbox. Save your work first; the
command reports that the host accepted the request, not that stopping has
completed. Check `misb ls` and the publisher log on the host if it stays
running. See the [Kit README](../README.md) for the network and credential
boundaries.
