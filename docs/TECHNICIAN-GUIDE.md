# Softwari Print Agent: technician guide

This is everything needed to install the print agent at a restaurant, connect it to the POS and fix common problems.

- [1. Before you start](#1-before-you-start)
- [2. Install on a new PC](#2-install-on-a-new-pc)
- [3. Check the printers](#3-check-the-printers)
- [4. Connect the PC to the POS](#4-connect-the-pc-to-the-pos-direct-printing-from-230)
- [5. Updates](#5-updates)
- [6. Troubleshooting](#6-troubleshooting)
- [7. Uninstall](#7-uninstall)
- [8. Reporting a problem to the development team](#8-reporting-a-problem-to-the-development-team)

## 1. Before you start

- The PC needs 64-bit Windows 10 or 11, a Windows account with administrator rights, and internet access to `github.com`.
- Microsoft Edge must be installed. It comes with Windows; the agent uses it to prepare tickets.
- Install each printer in Windows with its driver, or note the IP address of network (LAN) receipt printers.
- Use one print PC per till or branch. It should stay on during opening hours.

## 2. Install on a new PC

### A. Install command (recommended)

This shows no "Windows protected your PC" screen. Press **Win+R**, paste this line and press **Enter**:

```
powershell -NoExit -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=3072; irm https://github.com/MohamedMagdy90/print-agent/releases/latest/download/install.ps1 | iex"
```

Click **Yes** when Windows asks for permission. The command:
1. downloads the latest stable version from the official release page
2. checks the file's size and SHA-256 checksum against the release, and refuses anything that doesn't match
3. runs the normal installer, which shows its own window and opens the status page when it's done

The blue PowerShell window should end with `Installed: Softwari Print Agent x.y.z is running`. Close it afterwards.

Only run this on PCs you are setting up yourself. Don't ask restaurant staff to paste commands.

### B. Download

1. Download `SoftwariPrintAgentSetup.zip` from the POS (Print Settings → **Download Print Agent**) or from the [latest release](https://github.com/MohamedMagdy90/print-agent/releases/latest).
2. Extract the zip and run `SoftwariPrintAgentSetup.exe`.
3. If Windows shows **"Windows protected your PC"**, click **More info**, then **Run anyway**. The installer isn't code-signed yet, so this is expected.
4. Click **Yes** when Windows asks for permission.

### C. Silent install (remote tools)

Run as administrator: `SoftwariPrintAgentSetup.exe /S`. Exit code 0 means installed. Exit code 2 means installed, but the agent hasn't answered yet (it retries on its own). Exit code 1 means it failed.

### What the installer sets up

| What | Where |
|---|---|
| Program | `C:\Program Files\Softwari Print Agent\` |
| Settings and logs | `C:\ProgramData\SoftwariPrintAgent\` (logs are in `logs\`) |
| Auto-start and self-healing | Task Scheduler: **Softwari Print Agent** |
| Automatic updates | Task Scheduler: **Softwari Print Agent Updater** |
| Status page | http://localhost:2182/ and the **Softwari Print Agent** desktop / Start menu shortcut (it also starts the agent if it was closed) |

Installing again over an existing install is safe. Settings and printers are kept, and a damaged install is repaired.

## 3. Check the printers

Open the status page (http://localhost:2182/):

1. **Printers:** every printer installed in Windows appears here. Click **Test print** on each one and check the paper: the text, the logo, and the cut.
2. **Network printer:** use this only for LAN receipt printers that aren't installed in Windows. Enter a name, the IP address, port `9100` and the paper width, then click **Add**.
3. **Cash drawer:** check that the restaurant's POS site is in the allowed list, then open the drawer once from the POS.
4. Printer not listed? Install it in Windows (or add it as a network printer), then click **Re-scan printers**.

A printer that is off or unplugged shows as offline. Tickets for the other printers keep printing normally.

## 4. Connect the PC to the POS (direct printing, from 2.3.0)

Only needed when direct printing is enabled for the restaurant. Phone and tablet orders then print on this PC without a browser open.

1. In the POS, sign in as a manager on the till you want to connect and open **Print Settings**.
2. Copy the **POS server address** shown there and click **Create pairing code**. You get 8 digits, valid for 5 minutes and usable once.
3. On the print PC's status page, go to **POS connection**. Paste the server address, type the code, and click **Connect this PC**.
4. Print Settings in the POS should now show the PC as online. Send a test order from a phone.

- **Replacing the PC:** in the POS click **Pair a replacement PC** and connect the new PC. The old PC is disconnected automatically.
- **Removing the PC:** in the POS click **Disconnect agent**.
- The connection renews itself automatically. You don't need to pair again unless the PC was disconnected, or was off for more than 90 days.

## 5. Updates

- The agent updates itself: when the PC starts, when someone signs in, and every 6 hours. It's silent and needs no clicks. Every update is checked against the Softwari signature.
- If a new version doesn't start properly, the PC goes back to the previous version by itself.
- **Check now:** status page → **Check for updates**. The version is shown on the status page.
- **These PCs don't update automatically:**
  - test builds, whose version contains `-rc` or `-staging`
  - versions before 2.2.0
  - PCs where updates were turned off (`"updates": { "enabled": false }` in `C:\ProgramData\SoftwariPrintAgent\config.json`)

  Install the current version on them once (section 2) and they'll update from then on.
- A PC that is off or offline catches up the next time it starts.

## 6. Troubleshooting

| What you see | What to do |
|---|---|
| "Windows protected your PC" | Click **More info**, then **Run anyway**, or use the install command (2A). |
| Windows says the app was blocked by **Smart App Control** | Some new Windows 11 PCs block programs that aren't code-signed. The only workaround is turning Smart App Control off: Windows Security → App & browser control → Smart App Control. It can't be turned back on without reinstalling Windows, so agree this with the customer first, and tell the development team. |
| Antivirus deleted or quarantined the file | Restore it, and add exclusions for `C:\Program Files\Softwari Print Agent\` and `C:\ProgramData\SoftwariPrintAgent\`. Tell the development team which antivirus it was. |
| Install command: "Could not reach the download server" | Check the internet connection. Proxy or firewall rules must allow `github.com` and `objects.githubusercontent.com`. |
| Install command: "size or checksum does not match" | The download was interrupted or altered. Run the command again. If it keeps happening, use the download (2B) and tell the development team. |
| Install command: "Administrator permission was not given" | Run it again and click **Yes**. The Windows account needs administrator rights. |
| Printer shows **offline** | Check power, cable, paper and IP address. Tickets for other printers still print. Once it's back, reprint the tickets that failed. |
| Tickets print **without the logo** | The logo's web server is slow or down. Printing continues without it, and the logo comes back on its own. If it never shows, check the logo address in the POS. |
| Phone: **"The print station PC is offline"** | Make sure the print PC is on, has internet, and its status page opens. Tickets print if it reconnects within 2 minutes; after that they expire, so reprint them. |
| Phone: **"Not printed - <ticket> (<printer>): ..."** | The reason is in the message (printer off, not installed, did not answer). Fix the printer, then reprint from the POS. |
| Phone: **"May not have printed"** | The printer didn't confirm. Check the paper before reprinting to avoid duplicates. |
| Status page: **"Pairing refused or revoked"** | Create a new pairing code in the POS and connect again (section 4). |
| Status page: **"Installation damaged · repairing"** | Wait a few minutes; it repairs itself. If it stays, run the installer again (section 2). |
| Status page doesn't open | Double-click the **Softwari Print Agent** shortcut: it starts the agent and opens the page. If the agent was closed in Task Manager or crashed, it also comes back by itself within about a minute. If it still doesn't open, run the installer again (section 2). It keeps the settings. |

## 7. Uninstall

Settings → Apps → **Softwari Print Agent** → Uninstall. Silent uninstall: `"C:\Program Files\Softwari Print Agent\SoftwariPrintAgent.exe" --uninstall /S`.

Settings and logs stay in `C:\ProgramData\SoftwariPrintAgent\`. Delete that folder to remove everything.

## 8. Reporting a problem to the development team

Send:
1. the restaurant, the PC, and the time the problem happened
2. the agent version (top of the status page)
3. a screenshot of the status page and of any error message
4. the logs: zip `C:\ProgramData\SoftwariPrintAgent\logs\`
5. the printer model and connection type (USB, network, or Windows driver)
