import { submitPrintJob, fetchPrinters, PRINT_RESULT } from "../service/printService";
import ApiClient from "../helpers/ApiClient";
import useSWR from "swr";

const fetcher = (url) => ApiClient.get(url).then((res) => res.data);

export function useStoreSettings() {
  const APIURL = `/settings/store-setting`;
  const { data, error, isLoading, isValidating } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    isValidating,
    APIURL,
  };
}

export function useStoreSettingsRafeeq() {
  const APIURL = `settings/get-store-setting-rafeeq`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function syncErDataToServer() {
  try {
    const response = await ApiClient.get("/settings/sync-erp-data", {});
    return response;
  } catch (error) {
    throw error;
  }
}

/**
 * Store Details > Integrations. QR Payment is no longer part of this call (it is
 * SkipCash now, see saveSkipCashSettings); the server keeps the legacy QR fields.
 */
export async function saveStoreSettings(isQRMenuEnabled, isRafeeqEnabled) {
  try {
    const response = await ApiClient.post("/settings/store-setting", {
      isQRMenuEnabled,
      isRafeeqEnabled,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

// ---- QR Payment (SkipCash) - Pay-at-Table -------------------------------------------

export async function getSkipCashSettings() {
  const response = await ApiClient.get("/settings/skipcash");
  return response.data;
}

/**
 * @param {{isEnabled:boolean, environment:'sandbox'|'live', allowSplit:boolean,
 *          sandbox:{clientId,keyId,secretKey?,webhookKey?}, live:{clientId,keyId,secretKey?,webhookKey?}}} payload
 * Empty secretKey / webhookKey keep the stored value.
 */
export async function saveSkipCashSettings(payload) {
  const response = await ApiClient.post("/settings/skipcash", payload);
  return response.data;
}

export async function verifySkipCashSettings(payload) {
  const response = await ApiClient.post("/settings/skipcash/verify", payload);
  return response.data;
}

// ---- QR Payment (Tap: Apple Pay + Google Pay) - Pay-at-Table ------------------------
export async function getTapSettings() {
  const response = await ApiClient.get("/settings/tap");
  return response.data;
}
/**
 * @param {{isEnabled:boolean, environment:'sandbox'|'live', merchantId:string, applePay:boolean, googlePay:boolean,
 *          googleMerchantId?:string, allowSplit:boolean,
 *          sandbox:{publicKey, secretKey?}, live:{publicKey, secretKey?}}} payload
 * An empty secretKey keeps the stored value.
 */
export async function saveTapSettings(payload) {
  const response = await ApiClient.post("/settings/tap", payload);
  return response.data;
}
/** Checks the typed (or saved) secret key with Tap - nothing is charged. */
export async function verifyTapSettings(payload) {
  const response = await ApiClient.post("/settings/tap/verify", payload);
  return response.data;
}
// QR payment attempt log (paid / pending / failed / cancelled / expired / interrupted)
/** @param {{ from?: string, to?: string, status?: string, q?: string }} params  from/to = ISO datetimes */
export async function getQrPaymentAttempts(params = {}) {
  const response = await ApiClient.get("/settings/skipcash/attempts", { params });
  return response.data;
}

export async function getQrPaymentAttempt(ref) {
  const response = await ApiClient.get(`/settings/skipcash/attempts/${encodeURIComponent(ref)}`);
  return response.data;
}

/** Ask SkipCash for the latest status of one attempt (applies it if it was paid). */
export async function verifyQrPaymentAttempt(ref) {
  const response = await ApiClient.post(`/settings/skipcash/attempts/${encodeURIComponent(ref)}/verify`, {});
  return response.data;
}

export function usePosLicense() {
  const APIURL = `/settings/pos-license`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

/** Brands the signed-in user may see: { restricted, brands: [{ id, name }] }. */
export function useBrandAccess() {
  const APIURL = `/settings/brand-access`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data: data || { restricted: false, brands: [] },
    error,
    isLoading,
    APIURL,
  };
}

export function useUsersList(selectedPos, selectedBrand = "", selectedBranch = "", selectedScope = "", activity = false) {
  // selectedScope "branch" + selectedPos "" = every POS of this POS's branch (Current Branch)
  // activity: + users who sold / voided / returned on those POS (Sales Summary by Users)
  const APIURL = `/settings/get-users?pos=` + selectedPos + (selectedBrand ? `&brand=${encodeURIComponent(selectedBrand)}` : "") + (selectedBranch ? `&branch=${encodeURIComponent(selectedBranch)}` : "") + (selectedScope ? `&scope=${encodeURIComponent(selectedScope)}` : "") + (activity ? "&activity=1" : "");
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export function useAllUsers() {
  const APIURL = `/settings/get-all-users`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}


export function useItemCategories(selectedPos, selectedBrand = "") {
  const APIURL = `/settings/item-categories?pos=` + selectedPos + (selectedBrand ? `&brand=${encodeURIComponent(selectedBrand)}` : "");
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export function useRegisterSettings() {
  const APIURL = `/settings/register`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export function useRegisterSummary() {
  const APIURL = `/settings/register-summary`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

// request = { action: "open" | "close", cashOnHand }. The action is explicit so a stale dialog
// can never flip the register the other way; cash on hand is only sent when opening.
export async function handleRegisterOperation(request) {
  try {
    const opts = request !== null && typeof request === "object" ? request : { cashOnHand: request };
    const params = new URLSearchParams();
    if (opts.action) params.set("action", opts.action);
    if (
      opts.action !== "close" &&
      opts.cashOnHand !== undefined &&
      opts.cashOnHand !== null &&
      String(opts.cashOnHand).trim() !== ""
    ) {
      params.set("cash_on_hand", String(opts.cashOnHand));
    }
    // P06 §4.12 #1: the counted cash, only when the branch counts the drawer at close
    if (opts.action === "close" && opts.countedCash !== undefined && opts.countedCash !== null && String(opts.countedCash).trim() !== "") {
      params.set("counted_cash", String(opts.countedCash));
    }
    const response = await ApiClient.get(
      "/settings/handle-register-operation?" + params.toString()
    );
    return response;
  } catch (error) {
    throw error;
  }
}

export function usePrintSettings() {
  const APIURL = `/settings/print-setting`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function savePrintSettings(
  pageFormat,
  header,
  footer,
  showNotes,
  isEnablePrint,
  showStoreDetails,
  showCustomerDetails,
  printToken,
  kitchenPrinterStatus,
  kitchenAdditionalPrinterStatus,
  defaultprinter,
  updateKitchenAdditionalPrinter,
  selectedCategories
) {
  try {
    const response = await ApiClient.post("/settings/print-setting", {
      pageFormat,
      header,
      footer,
      showNotes,
      isEnablePrint,
      showStoreDetails,
      printToken,
      showCustomerDetails,
      kitchenPrinterStatus,
      kitchenAdditionalPrinterStatus,
      defaultprinter,
      selectedCategories,
      updateKitchenAdditionalPrinter
    });
    return response;
  } catch (error) {
    throw error;
  }
}

/**
 * Custom payment modes (Visa, Mada, ...) configured in the ERP under
 * POS Setup > Payment Modes, each linked to a bank account there.
 * Revalidated whenever a payment screen mounts or the window regains focus, so
 * a mode added or deactivated in the ERP reaches the till without a re-sync.
 * `all: true` includes inactive modes (for report / history filters).
 */
export function usePaymentModes({ all = false } = {}) {
  const APIURL = `/settings/payment-modes${all ? "?all=1" : ""}`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher, {
    revalidateOnMount: true,
    revalidateOnFocus: true,
    dedupingInterval: 5000,
  });
  return {
    data: Array.isArray(data) ? data : [],
    error,
    isLoading,
    APIURL,
  };
}
export function usePaymentTypes() {
  const APIURL = `/settings/payment-types`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function addNewPaymentType(title, isActive) {
  try {
    const response = await ApiClient.post("/settings/payment-types/add", {
      title,
      isActive,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function deletePaymentType(id) {
  try {
    const response = await ApiClient.delete(`/settings/payment-types/${id}`);
    return response;
  } catch (error) {
    throw error;
  }
}

export async function togglePaymentType(id, isActive) {
  try {
    const response = await ApiClient.post(
      `/settings/payment-types/${id}/toggle`,
      {
        isActive,
      }
    );
    return response;
  } catch (error) {
    throw error;
  }
}

export async function updatePaymentType(id, title, isActive) {
  try {
    const response = await ApiClient.post(
      `/settings/payment-types/${id}/update`,
      {
        title,
        isActive,
      }
    );
    return response;
  } catch (error) {
    throw error;
  }
}

export function useTaxes() {
  const APIURL = `/settings/taxes`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function addNewTax(title, rate, type) {
  try {
    const response = await ApiClient.post("/settings/taxes/add", {
      title,
      rate,
      type,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function deleteTax(id) {
  try {
    const response = await ApiClient.delete(`/settings/taxes/${id}`);
    return response;
  } catch (error) {
    throw error;
  }
}

export async function updateTax(id, title, rate, type) {
  try {
    const response = await ApiClient.post(`/settings/taxes/${id}/update`, {
      title,
      rate,
      type,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export function useStoreTables() {
  const APIURL = `/settings/store-tables`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function deleteTable(id) {
  try {
    const response = await ApiClient.delete(`/settings/store-tables/${id}`);
    return response;
  } catch (error) {
    throw error;
  }
}

export async function addNewStoreTable(title, floor, seatingCapacity) {
  try {
    const response = await ApiClient.post("/settings/store-tables/add", {
      title,
      floor,
      seatingCapacity,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function updateStoreTable(id, title, floor, seatingCapacity) {
  try {
    const response = await ApiClient.post(
      `/settings/store-tables/${id}/update`,
      {
        title,
        floor,
        seatingCapacity,
      }
    );
    return response;
  } catch (error) {
    throw error;
  }
}

export function useCategories() {
  const APIURL = `/settings/categories`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function addCategory(title) {
  try {
    const response = await ApiClient.post("/settings/categories/add", {
      title,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function deleteCategory(id) {
  try {
    const response = await ApiClient.delete(`/settings/categories/${id}`);
    return response;
  } catch (error) {
    throw error;
  }
}

export async function updateCategory(id, title) {
  try {
    const response = await ApiClient.post(`/settings/categories/${id}/update`, {
      title,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export function useDevices() {
  const APIURL = `/auth/devices`;
  const { data, error, isLoading } = useSWR(APIURL, fetcher);
  return {
    data,
    error,
    isLoading,
    APIURL,
  };
}

export async function removeDevice(deviceId) {
  try {
    const response = await ApiClient.post(`/auth/remove-device`, {
      device_id: deviceId,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function getPrintersListFromServer() {
  // Bounded by the transport (5s hard deadline) so the settings screen can
  // never hang waiting on a wedged agent.
  return await fetchPrinters();
}

// options.detailed: resolve with the transport outcome ({ ok, reason, printer }) instead of a
// boolean - callers that retry need to tell "printer offline" from "printed".
export async function getSendPrint(data, printer, name, options = {}) {
  const detailed = Boolean(options && options.detailed);
  try {
    const fullHtmlContent = `
      <html>
        <head>
          <title>Print</title>
          <style>
           .store-image {
            /* 80mm paper gives ~72mm of printable width. The previous
               200px/80px cap meant a square logo was height-bound to ~21mm and
               printed far too small. Both dimensions stay auto under the two
               maximums, so the aspect ratio is always preserved. */
            max-width: 64mm;
            max-height: 38mm;
            width: auto;
            height: auto;
            object-fit: contain;
            display: block;
            margin: 4px auto 6px;
          }
          .zatca-qr-image {
            width: 75mm !important;
            height: auto !important;
            aspect-ratio: 1 / 1 !important;
            display: block !important;
            margin: 0 auto !important;
            image-rendering: pixelated !important;
          }
        .print-container {
          font-family: sans-serif;
          padding-left: 5px;
          padding-right: 5px;
          padding-top: 3px;
        }
        .text-center {
          text-align: center;
        }
        .mt-2 {
          margin-top: 8px;
        }
        .border-dashed {
          border-top: 1px dashed #000;
          line-height: 0.1;
        }
        .flex {
          display: flex;
        }
        .justify-between {
          justify-content: space-between;
        }
        .text-end {
          text-align: end;
        }
        .text-xs {
          font-size: 0.75rem;
        }
        .w-22 {
          width: 88px;
        }
        .my-2 {
          margin: 8px 0;
        }
        .mt-2 {
          margin-top: 10px;
        }
        .h-1 {
          height: 25px;
        }
        body {
          font-family:Consolas, Verdana, sans-serif;
          background-color: #ffffff;
          color: #000000;
          width: 80mm;
          font-size: 12px;
          text-align: center;
        }
          .modifier-main {
          text-align:left
          }
          .modifier-name {
            margin-left: 5px;
          }
            .option-name {
            margin-left: 10px;
            }
        page {
          background: white;
          display: block;
          margin: 0 auto;
          margin-bottom: 0.5cm;
          box-shadow: 0 0 0.5cm rgba(0, 0, 0, 0.5);
        }
        page[size="80MM"] {
          width: 80mm;
          height: auto;
        }
        @media print {
          body,
          page {
            margin: 0;
            box-shadow: 0;
          }
        }
          .text-xl {
          font-size:20px;
          font-weight: 900;
          }
          .text-lg {
          font-size:15px;
          }
          .item-title{
         text-align:left;
         }
         .amount {
         word-wrap: normal;
         width:150px;
         }
         /* Item rows only ever set a font-size, so they printed at the default
            weight 400 while headings and totals use 900. On a 203dpi thermal
            head that thin glyph reads as faded grey. Give the item name, its
            quantity and its amount real weight, and state the colour outright
            so nothing can wash them out. */
         .item-title,
         .item-qty,
         .amount {
           color: #000;
           font-weight: 700;
         }
         /* Modifiers stay a step lighter than the item they belong to, but
            heavy enough to read. */
         .modifier-name,
         .option-name {
           color: #000;
           font-weight: 600;
         }
      </style>
        </head>
        <body style="width: 100%; background-color: white; margin: 0; padding: 0">
        <page size="80MM">
          ${data}
          </br>
          </page>
        </body>
      </html>
    `;
    // Hand the job to the print transport: hard timeout, bounded retries, a
    // FIFO lane per printer and a circuit breaker, so an offline printer can
    // never block the agent or the tills that share it.
    // Deliberately no window.print() fallback - this deployment prints through
    // the agent only, and the browser dialog must never appear.
    if (Array.isArray(options.directBatch)) {
      if (!printer) throw new Error("No printer configured for this ticket.");
      options.directBatch.push({ printer, inv_no: String(name || "ticket").slice(0, 120), data: fullHtmlContent, type: "html", dot: false });
      return detailed ? { ok: true, prepared: true, printer } : true;
    }
    const outcome = await submitPrintJob({
      printer,
      name,
      html: fullHtmlContent,
      type: "html",
      dot: false,
    });

    if (!outcome.ok && outcome.reason !== PRINT_RESULT.NO_PRINTER) {
      console.warn(
        "[print] receipt not printed:",
        outcome.printer,
        outcome.reason,
        outcome.message || ""
      );
    }

    return detailed ? outcome : outcome.ok;
  } catch (error) {
    console.warn("[print] receipt build failed:", error);
    if (Array.isArray(options.directBatch)) throw error;
    return detailed ? { ok: false, reason: "build", message: String((error && error.message) || error) } : false;
  }
}

export async function getPrintReport(data, printer = null, name) {
  try {
    const fullHtmlContent = `
      <html>
        <head>
          <title>Print</title>
          <style>
          .report-container {
            margin: 4px;
          }
          .report-table {
  width: 100%;
  border-collapse: collapse;
  margin-top: 20px;
}

.report-table th,
.report-table td {
  padding: 4px;
  text-align: left;
  border: 1px solid #ccc;
  font-size: 10px;
}

.report-table th {
  background-color: #f4f4f4;
}

.payment-date {
  text-align: center;
  font-weight: bold;
  background-color: #e0e0e0;
  font-size: 12px;
  padding: 4px;
}

.print-details {
font-size: 12px;
line-height:1px;
}

.no-data {
  text-align: center;
  font-style: italic;
}

tfoot tr td {
  font-weight: bold;
}


      </style>
        </head>
        <body style="width: 100%; background-color: white; margin: 1px; padding: 0">
        <page size="80MM">
          ${data}
          </br>
          </page>
        </body>
      </html>
    `;
    // Reports go through the same hardened transport. The previous body
    // referenced an undefined `response`, which threw a ReferenceError that the
    // catch swallowed - reports silently never printed at all.
    const outcome = await submitPrintJob({
      printer,
      name,
      html: fullHtmlContent,
      type: "html",
      dot: false,
    });

    if (!outcome.ok && outcome.reason !== PRINT_RESULT.NO_PRINTER) {
      console.warn(
        "[print] report not printed:",
        outcome.printer,
        outcome.reason,
        outcome.message || ""
      );
    }

    return outcome.ok;
  } catch (error) {
    console.warn("[print] report build failed:", error);
    return false;
  }
}

export async function addNewCategoryPrinterToServer(printer) {
  try {
    const response = await ApiClient.post(
      `/settings/add-new-category-printer`,
      { printer }
    );
    return response;
  } catch (error) {
    throw error;
  }
}

export async function getPrinterSettings() {
  try {
    const response = await ApiClient.get(`/pos/get-printer-settings`);
    return response;
  } catch (error) {
    throw error;
  }
}

export async function getPrinterSettingsRafeeq() {
  try {
    const response = await ApiClient.get(`/settings/get-store-setting-rafeeq`);
    return response;
  } catch (error) {
    throw error;
  }
}


export async function getCategoryPrinterFromServer() {
  try {
    const response = await ApiClient.get(`/settings/get-category-printers`);
    return response;
  } catch (error) {
    throw error;
  }
}

export async function UpdateCategoryPrinterOnServer(printer) {
  try {
    const response = await ApiClient.post(`/settings/update-category-printer`, {
      printer,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function deleteCategoryPrinterOnServer(id) {
  try {
    const response = await ApiClient.post(`/settings/delete-category-printer`, {
      id,
    });
    return response;
  } catch (error) {
    throw error;
  }
}

export async function updateCategoryPrinterSettings(status) {
  try {
    const response = await ApiClient.post(
      `/settings/update-category-printer-status`,
      { status }
    );
    return response;
  } catch (error) {
    throw error;
  }
}
