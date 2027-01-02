# Install Nimba

Use Node.js 22.18 or later and npm. Choose either the direct install below or [verify the checksum before installing](#install-with-checksum-verification).

## Direct install

```sh
npm install -g --ignore-scripts https://github.com/Nimba-Solutions/nimba/releases/download/v0.0.11/nimba-0.0.11.tgz
nimba --version
```

In an empty folder or a trusted Salesforce project, run `nimba init` and then `nimba doctor --mcp`. [Choose your agent and access level](setup.md).

## Install with checksum verification

For a checksum check before installation, use Git and GitHub CLI to run the release installer.

```sh
git clone https://github.com/Nimba-Solutions/nimba.git
cd nimba
```

### Check a release

```sh
gh auth status --hostname github.com
node scripts/install.mjs check
```

The installer compares your global npm version of Nimba with the highest stable or beta version among the first 100 releases. It skips drafts and releases without a matching package. To inspect one version, add `--version 0.0.11`.

Confirm the expected SHA-256 digest with the release maintainer before installing. A checksum from the same source as the archive cannot independently establish who published it.

### Install

Replace `DIGEST` with the verified 64-character SHA-256 from the [v0.0.11 release](https://github.com/Nimba-Solutions/nimba/releases/tag/v0.0.11). For another release, change both the version and digest.

```sh
node scripts/install.mjs install --version 0.0.11 --sha256 DIGEST --preview
```

Preview reads your global installation without downloading the package. Remove `--preview` to install. The installer downloads `nimba-<version>.tgz` into a temporary folder, checks its digest, package name and version, then runs npm with lifecycle scripts disabled. npm resolves dependencies separately. The archive checksum covers only the release package.

Check your installation with `nimba --version`. If your shell cannot find it, check that npm’s global executable directory is on your PATH. If you previously used `npm link`, unlink the development copy before installing the release.

## Update or remove

Run `node scripts/install.mjs check` to check releases without changing the installation. On releases that include the update command, use `nimba update --json` for the installed version, Node.js version, release and checksum. The command compares the CLI you invoked, which can differ from the global installation.

Stop active project daemons with `nimba daemon stop` in each checkout after work finishes. Preview the change from the trusted installer checkout. Replace `VERSION` and `DIGEST` with the verified pins.

```sh
node scripts/install.mjs update --version VERSION --sha256 DIGEST --preview
node scripts/install.mjs uninstall --preview
```

Remove `--preview` from the command you want to run. An update can also reinstall a pinned older release. Uninstall removes the global npm package and leaves settings, logins and project files in place.
