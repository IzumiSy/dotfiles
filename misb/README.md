# Docker Sandboxes with Pi and Herdr

`misb up [id]` creates a new sandbox for the current checkout and registers it as a
Herdr Machine. Open a workspace on that Machine and run `pi` in a pane.

## Host setup (once)

Install Docker Sandboxes (`sbx`), Herdr, Node.js, `jq`, `peco`, `gh`, Git, Pi,
and `shasum`. Then run the following as your host user:

```bash
sbx login
sbx setup ssh
# Sign in to the services this Kit uses, if you haven't already:
gh auth login
pi auth login github-copilot
```

On the first interactive launch, `sbx` may ask you to approve the Kit's use of
GitHub and Copilot credentials for their specified domains.

## Start and stop sandboxes

The host Bash configuration loads `misb`. To load it manually, source
[`bash/sandbox.sh`](../bash/sandbox.sh) from this checkout.

| Host command | Purpose |
| --- | --- |
| `misb up [id]` | Create a sandbox, initialize it, start it detached, and add its `.sbx` target to Herdr. |
| `misb down` | Select a running sandbox with `peco` and stop it. The internal Kit builder is excluded. |
| `misb ls [args...]` | Pass arguments directly to `sbx ls`. |
| `misb prune [args...]` | Pass arguments directly to `sbx prune`. This removes stopped sandboxes, not their saved Herdr Machine profiles. |

`misb up` always creates a separate sandbox. Omit the ID to get a new six-digit
hex ID, or pass a task name, such as `misb up docs`. An existing sandbox with the
same ID in this checkout, even a stopped one, is an error.

The full sandbox name is `sbx-<repository>-<path hash>-<id>` and is printed before
creation. Herdr normally shows the shorter `<repository>-<id>` label. To resume
a stopped sandbox, use `sbx run -d --name <sandbox-name>` and its existing Herdr
profile. To forget a profile, use `herdr machine list` and
`herdr machine remove <profile-id>`.

`misb up` uses a private sandbox clone for a main Git checkout, including when
called from a project subdirectory. It rejects non-Git directories and linked
worktrees instead of mounting them read/write. The command does not open a
shell, rename the caller's workspace, or register a Machine after a failed
initialization. An existing profile for the same SSH target and `default`
session is reused.

## Port commands (inside the sandbox)

| Sandbox command | Purpose |
| --- | --- |
| `misb map` | Select a reachable TCP listener with `peco`, then enter a host port or leave it blank to reuse a mapping or let Docker assign one. |
| `misb unmap` | Select and remove an active loopback TCP mapping for this sandbox. |
| `misb open` | Select an active loopback TCP mapping and open its HTTP URL in the host's default browser. |

Port commands only handle IPv4 loopback TCP mappings and open HTTP URLs. If a
localhost-only listener does not show up immediately, wait about a second for
the Kit's relay or bind the service to `0.0.0.0` inside the sandbox.

`misb up` starts the shared host port publisher as needed; `misb down` leaves
it running. If you resume a sandbox after a host restart, run
`node misb/port-publisher.mjs ensure` from this checkout to restart the publisher
without creating another sandbox. Host logs are in
`${XDG_STATE_HOME:-$HOME/.local/state}/misb/port-publisher.log`.

See the [sandbox Kit README](../sbx/README.md) for what the image includes and
how startup, authentication, and port forwarding work.
