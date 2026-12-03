# Softwari Print Agent

A local print agent for Windows POS PCs. It prints Softwari POS receipts and kitchen tickets on receipt printers: USB, network, or any printer with a Windows driver. Each printer has its own queue, a broken printer never blocks the others, and the agent updates itself.

## For technicians

**Installation, POS connection, updates and troubleshooting: [docs/TECHNICIAN-GUIDE.md](docs/TECHNICIAN-GUIDE.md)**

Install the latest version on a new PC: press **Win+R**, paste this, press **Enter**, then click **Yes**:

```
powershell -NoExit -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=3072; irm https://github.com/MohamedMagdy90/print-agent/releases/latest/download/install.ps1 | iex"
```

- **Download:** [latest release](https://github.com/MohamedMagdy90/print-agent/releases/latest), file `SoftwariPrintAgentSetup.zip`.
- **Status page on the PC:** http://localhost:2182/

## Releasing a new version (development team)

1. Update `"version"` in `package.json` and commit. A version without `-rc` or `-staging` is stable, and installed PCs update to it automatically.
2. `git tag v<version> && git push origin v<version>`.
   GitHub Actions ([release.yml](.github/workflows/release.yml)) then:
   - builds the installer
   - signs `update.json` with the `UPDATE_SIGNING_KEY` repository secret
   - publishes the release with `install.ps1`

   Every installed PC updates within 6 hours. There is no gradual rollout, so test on Windows first.
3. The installer isn't code-signed yet. Submit `SoftwariPrintAgentSetup.exe` from each release to Microsoft at https://www.microsoft.com/wdsi/filesubmission ("Software developer"). The build summary on GitHub Actions shows this reminder.

**Download links never need changing.** The POS download button, the install command and the updater always use GitHub's "latest" release:
- A stable version becomes latest automatically, and the workflow checks that the links point to it.
- A test version (for example `v2.3.0-rc.3`) is published as a pre-release. It never becomes latest, so customers never get it by accident.

## Development

```
bun install
node src/main.js            # run the agent (supervisor + agent)
bun run lint
node --test test/direct-print.js
SPA_BROWSER=<path to Edge/Chrome> node test/smoke.js
SPA_BROWSER=<path to Edge/Chrome> node test/load-test.js all   # 50-printer rush test (2.3.0+)
```

| Folder | Contents |
|---|---|
| `src/` | the agent: HTTP API, per-printer queues, renderer, Windows printing, updater, status page |
| `build/` | Windows installer build, update manifest signing, `install.ps1` |
| `test/` | smoke, direct-print, renderer, update and load tests |
| `docs/` | technician guide and release checklists |
