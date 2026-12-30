# Sandbox Kit

[`spec.yaml`](spec.yaml) packages the sandbox-side code in [`scripts/`](scripts/).
For installation and everyday commands, see the [misb README](misb/README.md).

## Image and startup

The Kit extends `docker.io/sbx/shell-docker-image:latest` with Pi, GitHub
Copilot CLI, pnpm, agent-browser, Chromium, nvm, Neovim, git-delta, tig, peco,
fd, eza, bat, Starship, and Cymbal, plus a pinned herdr-core (`hc`) release.
`misb up` starts that core through `sbx exec` before registering it over SSH and
opening a Herdr App Space in the sandbox checkout. An explicit `hc server start` keeps
the sbx runtime proxy environment; an automatic start on connection does not.

[`entrypoint.sh`](scripts/entrypoint.sh) clones or updates `~/dotfiles` and links
the shared configuration. It backs up conflicting regular files before linking
and stops on directory conflicts. `misb up` runs the entrypoint via `sbx exec`
without allocating a TTY, then starts the sandbox detached only after
initialization succeeds.
Changes to the image, packaged scripts, or network policy require a **new**
sandbox; restarting an existing one does not apply them.

## GitHub and Copilot authentication

`misb up` registers sandbox-scoped secret sources using `gh auth token` and
host Pi. It derives the exact `copilot_host` from the host Pi token and passes
the matching `PI_COPILOT_BASE_URL` to the guest initializer.

On the first interactive launch, `sbx` can ask you to approve `github` for
`api.github.com` and `github.com`, and `pi-copilot` for the detected Copilot
host. The host proxy injects real credentials only for approved destinations.
[`configure-copilot.mjs`](scripts/configure-copilot.mjs) configures Pi with the
`proxy-managed` placeholder and preserves other providers and settings. Keep
host credential helpers and their configuration outside writable sandbox
mounts. Run `copilot` in a new `misb up` sandbox to use GitHub Copilot CLI with
these same proxy-managed credentials; no separate login is needed.

Direct Kit launches require `--kit-arg copilot_host=...`. Without
`PI_COPILOT_BASE_URL`, they skip Pi's proxy initialization; without enrollment
via `misb up`, the port commands do not have publisher credentials.

## Client requests to the host

```mermaid
flowchart LR
  G["Sandbox: misb map / unmap / open / exit"] -->|"HTTP RPC via host.docker.internal:37641"| H["Host: misb publisher on 127.0.0.1"]
  H -->|"Only the enrolled sandbox"| S["sbx port"]
  H -->|"Only the selected loopback HTTP URL"| B["Host browser"]
```

[`loopback-proxy.mjs`](scripts/loopback-proxy.mjs) runs independently of shell
sessions. It relays loopback-only TCP listeners onto the sandbox's default-route
IPv4 interface at the same port. This makes them visible to
[`port-listeners.mjs`](misb/port-listeners.mjs) and reachable from `sbx port
publish`; the relay does **not** publish a host port by itself. Relay logs are
in `~/loopback-proxy.log` inside the sandbox.

The Kit installs the [`misb` entry point](misb/cli.mjs), its
[client modules](misb/client.mjs), and a [credential writer](misb/save-credential.mjs)
that `misb up` calls over stdin. It allows RPC to `localhost:37641`, which
`sbx` reaches from the sandbox via `host.docker.internal`. The
[host server](misb/server.mjs) verifies each bearer token's HMAC, which binds it
to the sandbox name and immutable ID, then checks the running sandbox before
acting. The host uses one private `publisher.key` for sandbox credentials and
service status proofs, with distinct signed messages for each. Port requests can
act only on that sandbox's IPv4 loopback TCP
mappings; they cannot supply arbitrary host addresses or URLs. `misb exit`
can only request that the host unregister and stop the enrolled sandbox.
Processes that can read the sandbox's publisher token can request that stop.
An enrolled sandbox can also request host browser windows, so only open apps
you trust.

Host state stays outside the sandbox workspace, and `misb up` refuses a
workspace that would expose it. If a sandbox is removed and later recreated
under the same name, `misb up` signs a token for the new UUID; the old token
cannot control the replacement. Restart the publisher after replacing its
signing key; all previously issued tokens then become invalid.
