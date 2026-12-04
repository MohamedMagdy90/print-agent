// Setup Center: Softwari Print Agent for the PC with the receipt / kitchen printers.
// Every link follows the latest stable release, so nothing here is edited for new versions.
import { useState } from "react";
import { Link } from "react-router-dom";
import { IconCheck, IconCopy, IconDownload, IconExternalLink, IconPrinter } from "@tabler/icons-react";
import { t } from "../i18n";
import { AGENT_GUIDE_URL, AGENT_INSTALL_COMMAND, LATEST_AGENT_DOWNLOAD } from "../helpers/PrintAgentLinks";

export default function PrintAgentSetupCard() {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(AGENT_INSTALL_COMMAND);
    } catch (e) {
      // clipboard blocked (http / iframe): select the text so it can be copied by hand
      const box = document.getElementById("print-agent-command");
      if (box && window.getSelection) {
        const range = document.createRange();
        range.selectNodeContents(box);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
      }
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <section className="sw-card mt-5 p-5">
      <div className="flex items-start gap-4">
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-brand-50 text-brand-600">
          <IconPrinter size={24} stroke={1.7} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold text-ink">{t("Print Agent")}</h2>
          <p className="mt-0.5 text-[13px] text-neutral-500">
            {t("Install it once on the PC with the receipt and kitchen printers. It updates itself automatically.")}
          </p>

          <div className="mt-4 flex flex-wrap gap-2">
            <a
              href={LATEST_AGENT_DOWNLOAD}
              className="inline-flex h-9 items-center gap-2 rounded-xl bg-brand-600 px-4 text-[13px] font-medium text-white transition hover:bg-brand-700"
            >
              <IconDownload size={16} stroke={1.8} />
              {t("Download Print Agent (latest version)")}
            </a>
            <a
              href={AGENT_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center gap-2 rounded-xl border border-neutral-200 bg-white px-4 text-[13px] font-medium text-neutral-700 transition hover:bg-neutral-50"
            >
              <IconExternalLink size={16} stroke={1.8} />
              {t("Installation guide")}
            </a>
            <Link
              to="/dashboard/settings/print-settings"
              className="inline-flex h-9 items-center rounded-xl border border-neutral-200 bg-white px-4 text-[13px] font-medium text-neutral-700 transition hover:bg-neutral-50"
            >
              {t("Print Settings")}
            </Link>
          </div>
          <p className="mt-2 text-[12px] text-neutral-500">
            {t("After downloading: extract the zip and run SoftwariPrintAgentSetup.exe. If Windows shows \"Windows protected your PC\", click More info, then Run anyway.")}
          </p>

          <div className="mt-4 rounded-xl border border-neutral-200 bg-neutral-50 p-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px] font-semibold text-neutral-700">{t("Technician install (no Windows warning)")}</span>
              <button
                type="button"
                onClick={copy}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-neutral-200 bg-white px-3 text-[12px] font-medium text-neutral-700 transition hover:bg-neutral-100"
              >
                {copied ? <IconCheck size={14} stroke={2} /> : <IconCopy size={14} stroke={1.8} />}
                {copied ? t("Copied") : t("Copy")}
              </button>
            </div>
            <code id="print-agent-command" dir="ltr" className="mt-2 block select-all break-all text-[11px] leading-5 text-neutral-800">
              {AGENT_INSTALL_COMMAND}
            </code>
            <p className="mt-2 text-[12px] text-neutral-500">
              {t("Press Win+R on the print PC, paste, press Enter and click Yes. It always installs the latest version. For technicians only.")}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
