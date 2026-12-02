import ReactDOMServer from "react-dom/server";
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
export const DIRECT_PRINT_SERVER =
  typeof window !== "undefined" ? new URL(API || "/api/v1", window.location.origin).origin : "";

const pendingBatches = new Map();
let sequence = Promise.resolve();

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
