import ReactDOMServer from "react-dom/server";
import toast from "react-hot-toast";
import ApiClient from "./ApiClient";
import { getPrintRoom } from "./PrintStation";
import { withJoinedTables } from "./TableGroups";
import { setDetailsForReceiptPrint } from "./ReceiptHelper";
import { getSendPrint, getPrinterSettings } from "../controllers/settings.controller";
import { printKotOnThisStation, printCancelOnThisStation } from "./KotPrint";
import PrintReceiptPage from "../views/PrintReceiptPage";
import PrintReturnPage from "../views/PrintInvoiceReturn";
import PrintTableUpdatePage from "../views/TableUpdateReceipt";
import { API } from "../config/config";

export const DIRECT_PRINT_ENABLED = import.meta.env.VITE_DIRECT_PRINT_ENABLED === "true";
// Always the newest stable Print Agent: GitHub resolves "latest" to the most recent release, so
// this never needs updating when a new version is published.
export const LATEST_AGENT_DOWNLOAD =
  "https://github.com/MohamedMagdy90/print-agent/releases/latest/download/SoftwariPrintAgentSetup.zip";
export const DIRECT_PRINT_SERVER =
  typeof window !== "undefined" ? new URL(API || "/api/v1", window.location.origin).origin : "";

const pendingBatches = new Map();
let sequence = Promise.resolve();
// Follow-up: tickets this device sent, checked until they finish. A ticket the print PC could not
// print (printer off, PC offline until it expired) is reported to the cashier who sent it.
const WATCH_MS = 160000; // 2-minute ticket lifetime + margin for the server to mark it expired
const WATCH_EVERY_MS = 5000;
const watched = new Map(); // job id -> give up at (epoch ms)
let watchTimer = null;
let watchBusy = false;
const REASONS = {
  printer_offline: "printer is off or disconnected",
  offline: "printer is off or disconnected",
  refused_no_fallback: "printer did not answer",
  expired: "print station PC did not take it in time",
  render_failed: "ticket could not be prepared",
  render_timeout: "ticket took too long to prepare",
  not_found: "printer is not installed on the print station PC",
  dropped: "printer has too many tickets waiting",
  completion_unknown: "printer did not confirm",
  agent_restarted: "print station restarted while printing",
};
function describe(job) {
  const what = job.name || "Ticket";
  const where = job.printer ? ` (${job.printer})` : "";
  const why = REASONS[job.reason] || job.reason || "";
  return `${what}${where}${why ? `: ${why}` : ""}`;
}
async function checkWatched() {
  if (watchBusy) return;
  watchBusy = true;
  try {
    const now = Date.now();
    for (const [id, until] of watched) if (until <= now) watched.delete(id);
    const ids = Array.from(watched.keys()).slice(0, 200);
    if (!ids.length) return;
    const response = await ApiClient.post("/print-agent/jobs/results", { ids }, { timeout: 10000 });
    const failed = [];
    const unsure = [];
    for (const job of response.data?.jobs || []) {
      if (!["printed", "failed", "expired", "uncertain"].includes(job.status)) continue;
      watched.delete(job.id);
      if (job.status === "failed" || job.status === "expired") failed.push(job);
      if (job.status === "uncertain") unsure.push(job);
    }
    if (failed.length) {
      toast.error(`Not printed - ${failed.slice(0, 4).map(describe).join("; ")}${failed.length > 4 ? ` and ${failed.length - 4} more` : ""}. Fix the printer, then reprint.`, {
        id: `direct-print-failed-${failed[0].id}`,
        duration: 15000,
      });
    }
    if (unsure.length) {
      toast.error(`May not have printed - ${unsure.slice(0, 4).map(describe).join("; ")}. Check the printer before reprinting.`, {
        id: `direct-print-uncertain-${unsure[0].id}`,
        duration: 15000,
      });
    }
  } catch (error) {
    // Older server without follow-up: stop quietly. Network blips: try again next round.
    if (error?.response?.status === 404) watched.clear();
  } finally {
    watchBusy = false;
    if (!watched.size && watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }
}
function watch(ids) {
  const until = Date.now() + WATCH_MS;
  for (const id of ids || []) if (typeof id === "string") watched.set(id, until);
  if (watched.size && !watchTimer) watchTimer = setInterval(checkWatched, WATCH_EVERY_MS);
}

export async function directStatus() {
  if (!DIRECT_PRINT_ENABLED) return { paired: false, online: false };
  return (await ApiClient.get("/print-agent/status", { timeout: 10000 })).data;
}

function serial(fn) {
  const result = sequence.then(fn, fn);
  sequence = result.catch(() => {});
  return result;
}

async function prepare(event, original) {
  const data = withJoinedTables(original);
  const directBatch = [];
  const options = { directBatch };

  if (event === "new_kitchen_order_child_user") {
    await printKotOnThisStation(data, options);
  } else if (["new_order_item_cancell_user", "new_order_cancell_user"].includes(event)) {
    await printCancelOnThisStation(data, options);
  } else {
    const settings = (await getPrinterSettings()).data;
    if (!settings?.is_enable_print) throw new Error("Printing is disabled for this till.");

    let Component = PrintReceiptPage;
    let name = `Receipt - ${data.tokenNo || ""}`;

    if (event === "new_invoice_return_print_child_user") {
      Component = PrintReturnPage;
      name = "Return";
    } else if (event === "new_table_update_child_user") {
      Component = PrintTableUpdatePage;
      name = "Table Update";
    } else if (!["new_order_child_user", "new_invoice_print_child_user"].includes(event)) {
      throw new Error("Unsupported print event.");
    }

    setDetailsForReceiptPrint(data);
    await getSendPrint(ReactDOMServer.renderToStaticMarkup(<Component />), settings.default_printer, name, options);

    if (event === "new_order_child_user" && !data.invoiceOnly) {
      await printKotOnThisStation(data, options);
    }
  }

  if (!directBatch.length) throw new Error("No tickets were prepared. Check this till's printer settings.");
  return directBatch;
}

/** true = handled by direct queue, false = till not paired and caller may use legacy socket. */
export async function tryDirectPrint(event, data, room) {
  if (!DIRECT_PRINT_ENABLED) return false;
  if (getPrintRoom() !== room) throw new Error("Print till changed. Reload before printing.");

  const status = await directStatus();
  if (!status.paired) return false;

  const batch = await serial(async () => {
    const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    return {
      request_id: id,
      device_id: status.device_id,
      tickets: await prepare(event, data),
    };
  });

  pendingBatches.set(batch.request_id, batch);

  try {
    // Reuse the EXACT prepared HTML and request ID if the network answer gets lost.
    let error;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await ApiClient.post("/print-agent/jobs", batch, { timeout: 12000 });
        if (response.data?.ok !== true) throw new Error("Server did not confirm the print batch.");
        pendingBatches.delete(batch.request_id);
        if (response.data.online === false) {
          toast.error(
            "The print station PC is offline. These tickets print only if it reconnects within 2 minutes - check that it is on and connected.",
            { id: "direct-print-offline", duration: 12000 }
          );
        }
        watch(response.data.jobs);
        return true;
      } catch (e) {
        error = e;
        if (e.response && e.response.status < 500) break;
      }
    }

    throw new Error(
      error?.response?.data?.message ||
        "Print submission was not confirmed. Check Print Settings before manually reprinting; the ticket may already be queued."
    );
  } finally {
    // Retain no receipt data in persistent browser storage. The server has final job history.
    pendingBatches.delete(batch.request_id);
  }
}
