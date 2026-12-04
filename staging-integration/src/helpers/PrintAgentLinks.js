// Softwari Print Agent: download, technician install command and guide.
// All of these follow GitHub's "latest" release, so they never need editing when a new version
// is published (test builds are pre-releases and are never "latest").
const REPO = "https://github.com/MohamedMagdy90/print-agent";

export const LATEST_AGENT_DOWNLOAD = `${REPO}/releases/latest/download/SoftwariPrintAgentSetup.zip`;

// Win+R / cmd / PowerShell. Downloads the latest installer, checks its SHA-256 and runs it, without
// the "Windows protected your PC" screen. For technicians only.
export const AGENT_INSTALL_COMMAND =
  'powershell -NoExit -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=3072; irm ' +
  `${REPO}/releases/latest/download/install.ps1 | iex"`;

export const AGENT_GUIDE_URL = `${REPO}/blob/main/docs/TECHNICIAN-GUIDE.md`;
