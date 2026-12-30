# dotfiles
> There is no place like home 

![Enjoy](http://cdn.tinybuddha.com/wp-content/uploads/2015/01/Enjoy.jpg)

## Setup

```bash
./setup install
./setup uninstall

# Select links by their source paths in setup's LINKS list.
./setup install nvim pi/AGENTS.md pi/settings.json
./setup install git/config git/ignore
./setup uninstall nvim
```

`./setup` without arguments defaults to `install`. Without link arguments, all links are selected. Unknown link names fail before any changes are made.

Before creating a link, `install` renames each conflicting regular file in place
(e.g., `keys.json` becomes `keys.json.dotfiles-backup.A1b2C3`). Use
`--no-backup-existing` to stop instead of replacing existing files. Existing
directories must still be moved aside manually.

### Herdr Desktop

`./setup install` links the settings, layout, and custom mod folders in
`herdr-app/` into `~/.config/herdr-app/` (or the app's home selected by
`HERDR_APP_HOME` or `XDG_CONFIG_HOME`). Mod folders are linked as a unit so
relative imports work. Herdr's generated editor files inside those folders are
ignored by Git; runtime state stays in the app's home.

If switching an existing installation to links, quit Herdr Desktop first.
To back up and replace only the shortcut and settings files, run:

```bash
./setup install herdr-app/keys.json herdr-app/settings.json
```

After starting Herdr Desktop, select `main-branches` in Settings → Look, or run
`herdr-app do layout.switch --name main-branches`. Changes made in the app to
linked settings are written back to the checkout. If edits in the checkout are
not picked up automatically, restart the app.

## Sandbox

With Herdr Desktop open, run `misb up [id]` from a main Git checkout or one of
its subdirectories. It starts a Docker Sandbox, registers it with `hc`, and
opens a Space in the sandbox checkout. Run `pi`, `misb map`, `misb unmap`, or
`misb open` from there. See the [misb usage guide](sbx/misb/README.md).

## Tests

Install [Docker Sandboxes (`sbx`)](https://docs.docker.com/ai/sandboxes/install/)
and run `sbx login` once, then:

```bash
./test
```

This creates a fresh Linux shell sandbox, mounts the current working tree
(including uncommitted changes) read-only at `/workspace`, and denies outbound
network access. Its required writable primary workspace is an empty temporary
directory, not your working tree. No host home directory, SSH agent, or shared
skills are mounted, and no MCP servers are enabled. The sandbox and temporary
workspace are removed on exit, including when tests fail. Image downloads during
sandbox creation still require network access.

The shared runner (`tests/run`) checks Bash syntax, then runs each test with a
clean environment, a separate temporary home, and host Git configuration disabled.
Shell tests cover destructive-operation safeguards, credential handling, port
publication safety, and test isolation—not aliases, prompts, tool loading, or
ordinary command behavior. The Node.js (`.mjs`) tests cover the custom scripts.
Run `./test` locally rather than running configuration tests directly on your host.

CI uses the same runner on fresh GitHub-hosted Ubuntu and macOS VMs. It does not
use `sbx`: local sandboxes require Docker sign-in and nested virtualization, which
is unavailable on GitHub's arm64 macOS runners. CI's isolation boundary is the
throwaway VM; it does not enforce the local sandbox's read-only mount or network
deny rule. Keeping the native macOS job also checks behavior a Linux sandbox cannot.

## Notes

- `install` is effectively idempotent: it skips links that already point at this repo.
- `uninstall` is also effectively idempotent: it removes only links that point at this repo.
- Git configuration and global ignore patterns are linked to `${XDG_CONFIG_HOME:-$HOME/.config}/git/config` and `git/ignore`. `setup` leaves an existing `~/.gitconfig` untouched; its settings take precedence.
- Sandbox startup points sbx's global `core.excludesfile` at the XDG ignore file while preserving other settings and repository-specific overrides.

### SSH commit signing

The Git config enables SSH commit signing by default (Git 2.34 or later).
`setup` installs a wrapper that defaults to macOS's SSH key provider on macOS
and forwards arguments to `ssh-keygen` unchanged on Linux.
Git must be able to find `~/.local/bin/git-ssh-keygen` on `PATH`. The managed
Bash configuration and sandbox add `~/.local/bin`; other shells and GUI Git
clients may need it configured separately.

Put the public signing key at `~/.ssh/gitcommit.pub`. To reuse an existing key
pair without renaming it, replace `id_signing` below with its basename:

```sh
ln -s id_signing.pub ~/.ssh/gitcommit.pub
ln -s id_signing ~/.ssh/gitcommit
```

If the matching key is loaded in your SSH agent, only the public-key link is
needed. Otherwise, OpenSSH looks for `~/.ssh/gitcommit`; it does not look for
the private key next to the target of the public-key link. Commits will fail
if Git cannot sign, including in sandboxes without access to the key.

For GitHub verification, register the public key as a **Signing Key**, not just
an Authentication Key (`gh ssh-key add ~/.ssh/gitcommit.pub --type signing`).
