# Softwari Print Agent 2.3.0: production release and POS/API deployment checklist

Status key: [x] done and verified in the dev environment, [ ] must be done (on site or on a server).

## 1. What changes in 2.3.0

Agent
- A slow or dead logo/font host no longer causes a chain of renderer restarts. Before, 24 of 30 tickets failed. Now each ticket has its own limit inside the browser, the host is skipped for 60 s, and a stuck page is replaced.
- The render deadline counts from when the ticket starts rendering, not from when it was queued. A ticket waiting in the queue gives up only when its own 2-minute lifetime runs out, so nothing gets killed.
- Slow tickets are no longer retried; only a real renderer crash gets one retry.
- Screenshots use faster PNG encoding (same pixels, about 27% less time per ticket).
- Windows status checks are capped at 3 s waiting in the queue, so 50 driver printers can't pile up behind the single discovery worker.
- Direct print: printer list sent with POST /inventory (up to 500, was 50), 10 jobs per poll, 32 tickets in flight (was 4), and automatic renewal of the device key (no 90-day lockout).
- A failed printer-list upload no longer stops printing.

API (`api/src/modules/print-agent/routes.js`, `api/src/app.js`)
- The cap is now 500 waiting tickets per till (was 1,000 including history). Finished history is kept at the newest 1,000 and never blocks printing.
- Up to 100 tickets per order (was 30).
- New endpoints: `POST /inventory`, `POST /jobs/results` (phone follow-up), `GET /jobs/next?max=` (batch).
- Device keys renew from day 45. The old key stays valid until the new one is used, then for 10 more minutes.
- `POST /jobs` returns `online` so the phone can warn about an offline print PC.

POS (`src/helpers/DirectPrinting.jsx`)
- If the print PC is offline when a ticket is sent, the cashier is warned.
- Each sent ticket is followed for 160 s. If it ends as failed, expired or uncertain, the cashier sees which ticket, which printer and why.

## 2. Verified in this round

- [x] 50-printer load test (`test/load-test.js all`, headless Chromium, 2 render pages): 4/4 phases pass.

  | Phase | Before (rc.2) | After (2.3.0) |
  |---|---|---|
  | Spike: 50 tickets at once | all printed, 4.1 s | all printed, 3.6 s |
  | Rush: 291 tickets in 20 s (~15/s) | p90 0.9 s | p90 0.27 s, p99 0.33 s |
  | Dead logo host, 30 tickets | **24 failed, 24 renderer restarts** | 30 printed in 6.6 s, 0 restarts |
  | Rush + 3 unplugged printers + dead logo | not run | 274/274 healthy printed, 17/17 unplugged fail fast (503) |

  Memory of the agent process tree: about 660 MB idle, 880 MB peak. 4 render pages were slower (p90 7–8 s), so 2 stays the default.
- [x] Agent tests: direct-print 30/30, renderer-launch 6/6, smoke 17/17, lint clean.
- [x] API tests (`staging-integration/test-api.js`): 44/44, including 60-printer inventory, batch leasing, 500-ticket cap, history trim, offline flag, follow-up, key renewal and grace window.
- [x] `UPDATE_SIGNING_KEY` repository secret set. The key matches the public key built into the agents.
- [x] Release dry run without publishing: Windows installer built from this source (84.3 MB). The manifest was signed the same way CI does it and passes the agent's own signature, size and SHA-256 checks.
- [x] Version in package.json: 2.3.0 (stable channel, so installed PCs update automatically).
- [x] API test count is now 45/45: the download button defaults to the latest stable release.
- [x] Technician install script (`build/install.ps1`, published with every release). Tested in PowerShell 7 with dry runs only (the installer is not started):
  - the real latest installer downloads and verifies
  - a wrong checksum is refused
  - an installer address outside the official release page is refused
  - a release file for another product is refused
  - a clear message when the server can't be reached
  - the PowerShell window stays open, and no temp files are left
- [x] Release workflow: publishes `install.ps1`, puts the install command in the release notes, and adds a reminder to the build summary to submit the installer to Microsoft.

## 2b. Verified on Windows (automated, GitHub Windows machines)

`.github/workflows/windows-e2e.yml` runs `test/windows-e2e.js` on fresh Windows Server 2022 (Windows 10 base) and 2025 (Windows 11 base) with real Edge, Task Scheduler and the Windows print spooler, on every push. Run 47401718985 (commit 72648a0): **128/128 checks on both**. Source tests with Edge (direct-print, renderer-launch, smoke, 50-printer load test) also pass on both.

| Stage | Result (2022 / 2025) |
|---|---|
| Technician install command (`install.ps1`, Windows PowerShell 5.1) installs the live 2.2.3 | pass, 13 s / 15 s |
| 20 Windows spooler printers + 30 network printers + Microsoft Print to PDF | all detected in the right mode; spooler tickets arrive byte-intact (576 dots, cut) |
| Automatic update 2.2.3 -> 2.3.0 via the SYSTEM task, POS tickets sent during it | 12 s, agent down at most 1 s, 0 accepted tickets lost, settings kept |
| Rush: 240 tickets in 20 s over 50 printers | all printed, p90 267 ms / 339 ms |
| Memory at rush peak (agent + renderer + Edge + spool workers, 20 driver printers busy) | 1.6 GB / 1.7 GB, about 35 processes |
| Dead logo host / unplugged network printer | prints without logo in 5 s / 503 in under 100 ms, others keep printing |
| Kill agent, kill Edge, kill spool workers, stop the spooler, corrupt settings file | recovers on its own; spooler stopped gives a 500 in 0.2 s, never a hang |
| Broken 2.3.1 update | rolled back to 2.3.0 in about 100 s, failed copy removed, 2.3.1 skipped from then on |
| Damaged install (library deleted) | keeps printing from the fallback copy, updater repairs it |
| Reinstall over a running agent | settings kept; a killed supervisor comes back by itself in 26–60 s |
| Silent uninstall | program folder, tasks, Apps entry, shortcuts, processes and port 2182 all gone; ProgramData kept |
| Install over an old print agent on port 2182 | old agent stopped, its autostart removed and backed up |

Bugs these tests found and fixed in 2.3.0:
- Edge (new headless mode) only paints the front tab, so the second render page hung until timeout. Under rush, p90 was 99 s. Each render page now gets its own window.
- Uninstall left the whole program folder behind (cmd.exe got a mangled `rmdir` path).
- A supervisor killed before the next sign-in stayed down. The auto-start task now also re-checks every minute from install time (applies to new installs and reinstalls).
- A rolled-back failed version stayed on disk and could later be picked as the fallback copy; repair could retry a known-bad version.
- Apps & features kept showing the original install version after automatic updates.
- `install.ps1` failed with "Get-FileHash is not recognized" when PowerShell's module path was polluted (for example, started from PowerShell 7). The checksum now uses .NET directly.
- Leftover Edge profiles in TEMP after renderer restarts are now swept on Windows.

Releases are gated: `release.yml` only publishes after this workflow passes. Pushing a `soak/...` branch runs the same suite plus a 2-hour soak.

Not covered by these machines (still needs section 3): real USB/driver receipt printers, paper output, cash drawer, low-end CPU speed, real reboots and power cuts, SmartScreen/UAC/antivirus on consumer Windows 10/11.

## 3. Blocking: must pass on real Windows before tagging v2.3.0

Section 2 numbers come from a fast Linux machine and section 2b from GitHub's Windows servers. Real POS PCs are slower.

- [ ] **Hardware print test** on a typical customer PC (Windows 10/11, Edge): one USB/driver receipt printer and one network ESC/POS printer. Check an Arabic ticket with logo, the cut, the cash drawer, and pulling the network cable mid-rush.
- [ ] **Load test on a low-end POS PC** (Celeron/i3, 8 GB):
  `set SPA_BROWSER=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` then `node test\load-test.js all`.
  Pass: 4/4 phases, rush p90 under 2 s. If the rush fails, retry with `LOAD_ORDERS=30` (a realistic peak) and record both results.
- [x] **Many Windows driver printers**: every printer in use runs its own small worker process, which stops after 30 idle minutes. Covered by 2b: 20 spooler printers busy in the rush, 1.6–1.7 GB for the whole tree. Recheck memory on the low-end PC.
- [x] **Update path**: covered by 2b (real 2.2.3 release -> 2.3.0 through the SYSTEM task, signed manifest, printing and settings kept). PCs on 2.3.0-rc.x never update automatically and need a one-time manual install.
- [ ] **Technician install command** on Windows 10 (Windows PowerShell 5.1) and Windows 11. The script itself passes in 2b; what's left is the consumer-Windows part (SmartScreen, the UAC prompt). Paste the command from section 9 into Win+R, click Yes, and confirm:
  - no "Windows protected your PC" screen
  - the installer window runs
  - the PowerShell window ends with "Installed: Softwari Print Agent x.y.z is running"
  - clicking No ends with a clear message
  Until 2.3.0 is published, the command installs 2.2.3.

## 4. Production API deployment

- [ ] **One API process only.** The direct-print queue is a file with synchronous read-modify-write. It is safe in one Node process, but PM2 cluster mode or several instances could deliver a ticket twice. Check with `pm2 list` before enabling.
- [ ] Back up the files below plus the direct-print data folder (`var/direct-print` or `DIRECT_PRINT_DATA_DIR`).
- [ ] Copy the new `api/src/modules/print-agent/routes.js`, `api/src/app.js` and `api/socket.js` (check each against the staging copy first).
  `.same/apply-staging.py` checks the old reviewed hashes, so it needs new hashes before reuse.
- [ ] Environment:
  - `DIRECT_PRINT_ENABLED=true`
  - `DIRECT_PRINT_ORIGIN=https://<production POS domain>` (must be exactly the host the PCs use)
  - `DIRECT_PRINT_ALLOWED_DATABASES=<pilot tenant databases, comma separated>`. Start with one restaurant.
  - `DIRECT_PRINT_DOWNLOAD_URL`: **no longer used.** The Print Settings download button always uses the latest stable release (`releases/latest/download/SoftwariPrintAgentSetup.zip`). An old value is ignored, and the API logs a warning. You can remove it.
  - `DIRECT_PRINT_ACCEPT_LEGACY_TOKENS=false`
  - `DIRECT_PRINT_DATA_DIR=<persistent folder that is backed up>`
  - Keep `JWT_SECRET` unchanged. Changing it unpairs every print PC.
- [ ] Reverse proxy: allow 25 s or more for long polls (`proxy_read_timeout`; nginx's default of 60 s is fine).
- [ ] On the server: `SPA_API_DEPS=<api folder> node test-api.js` should report 44/44.
- [ ] Restart the API. `GET /api/v1/print-agent/status` should return 404 on any other host and 200 for a pilot till.

## 5. Production POS frontend

- [ ] Copy `src/helpers/DirectPrinting.jsx`, `src/components/DirectPrintCard.jsx`, `src/helpers/PrintStation.js`, `src/helpers/KotPrint.jsx`, `src/controllers/settings.controller.js` and `src/components/PrintStationCard.jsx`.
- [ ] Build with `VITE_DIRECT_PRINT_ENABLED=true` and deploy. Tills that aren't paired keep the old socket printing path.
- [ ] Pilot till: Print Settings → pair the PC with the 8-digit code, then print one order from a phone.
- [ ] Turn the print PC off and send an order. The phone should show the offline warning, then "Not printed" after about 2 minutes.

## 6. Publishing 2.3.0 (only after sections 3–5)

**Released 2026-12-05 by owner decision before the section 3 hardware checks.** Reason: the download button, Setup Center and install command gave 2.2.3, which has no direct printing, so a staging till lost phone printing after a reinstall. Tag `v2.3.0` on 7b6f50e (agent code identical to the soak-tested a9a8763). The section 3 hardware items stay open as checks to do after the release.


Publishing reaches every installed PC within 6 hours, and there is no staged rollout. For a pilot, tag `v2.3.0-rc.3` first. The workflow publishes any version containing `-` as a pre-release that never becomes "latest", so the download button, the install command and installed PCs ignore it. Install it on pilot PCs by hand.

The download links never need editing. After each stable release the workflow checks that `latest/download/SoftwariPrintAgentSetup.zip`, `install.ps1` and `update.json` point to the new version, and the build fails visibly if they don't.

1. [x] Commit, then `git tag v2.3.0 && git push origin v2.3.0`. The workflow builds, signs and publishes the release as Latest.
2. [ ] Check the release has `SoftwariPrintAgentSetup.exe`, `.zip`, `update.json`, `update.json.sig` and `install.ps1`.
3. [ ] **Submit the installer to Microsoft.** This is free, and needed for every release while the installer is unsigned:
   - open https://www.microsoft.com/wdsi/filesubmission and choose **Software developer**
   - upload `SoftwariPrintAgentSetup.exe` from the release
   - select "Incorrectly detected" and name it Softwari Print Agent and the version
   - the answer arrives in 1–3 days; the build summary on GitHub Actions shows the same reminder
4. [ ] Watch 2–3 customer PCs update (status page shows the version), and reinstall manually on rc.x PCs.

If something goes wrong: a version that fails its health check rolls back on each PC automatically. The updater never moves to an older version, so a logic bug is fixed by publishing 2.3.1.

## 7. Compatibility

| | Old server (staging rc.2) | New server (2.3.0) |
|---|---|---|
| Agent 2.3.0-rc.x | as today | works: 1 job per poll, up to 50 printers, no key renewal (90-day expiry stays) |
| Agent 2.3.0 | works: falls back to 50 printers and 1 job per poll | all fixes |

## 8. Release notes (for the GitHub release)

- Rush-proof printing: a slow or offline logo server can no longer make tickets fail or restart the renderer.
- Faster ticket rendering (about 27% less work per ticket).
- Direct printing supports up to 500 printers per PC, collects up to 10 tickets per check, and renews its key automatically.
- Windows printer status checks can no longer pile up when many printers print at once.

## 9. Installing on a new PC (installer is not code-signed yet)

Automatic updates never show a warning. Only a first install from a browser download does.

**Technicians (recommended, no warning):** press Win+R, paste this, press Enter, then click **Yes**:
```
powershell -NoExit -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=3072; irm https://github.com/MohamedMagdy90/print-agent/releases/latest/download/install.ps1 | iex"
```
It always installs the latest stable version, checks the download's size and SHA-256 against the release, and runs the normal installer. Use it only on PCs you are setting up; don't ask restaurant staff to paste commands.

**Download button (Print Settings) or release page:** extract the zip and run `SoftwariPrintAgentSetup.exe`. If Windows shows "Windows protected your PC", click **More info**, then **Run anyway**, then **Yes**.

**Limits of the free approach:**
- On PCs with **Smart App Control** turned on (some new Windows 11 installs), unsigned programs can be blocked whichever way they're installed. Only a code-signing certificate fixes that.
- Antivirus still scans the file. Submitting each release to Microsoft keeps Defender from flagging it.
- Buy a certificate later (about $120–310 a year) to show "Softwari" as the publisher and remove the warning for everyone.
