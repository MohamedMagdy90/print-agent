import ReactDOMServer from "react-dom/server";
import PrintReceiptPage from "../views/PrintReceiptPage";
import PrintCancelledReceiptPage from "../views/PrintCancelReceipt";
import { setDetailsForReceiptPrint } from "./ReceiptHelper";
import {
    getCategoryPrinterFromServer,
    getPrinterSettings,
    getSendPrint,
} from "../controllers/settings.controller";

/**
 * Kitchen printing on THIS device (the print station).
 *
 * One routine for every kitchen slip that reaches a print station - jobs
 * routed from other tills over the socket and prints started here - so they
 * all follow the same rules:
 *  1. items whose category has its own printer go to that printer
 *  2. the optional "additional kitchen printer" gets every item except the
 *     excluded categories
 *  3. items no category printer took go to the default printer
 *
 * Payloads are never mutated.
 */

async function loadPrinters(options = {}) {
    let categoryPrinters = [];
    let printerSettings = {};

    try {
        const [printersRes, settingsRes] = await Promise.all([
            getCategoryPrinterFromServer(),
            getPrinterSettings(),
        ]);

        if (
            Array.isArray(options.directBatch) &&
            (printersRes?.status !== 200 || settingsRes?.status !== 200)
        ) {
            throw new Error("Printer settings could not be loaded.");
        }

        if (printersRes?.status == 200) {
            categoryPrinters = printersRes?.data?.printers || [];
        }
        if (settingsRes?.status == 200) {
            printerSettings = settingsRes?.data || {};
        }
    } catch (err) {
        console.error("Failed to fetch printer settings", err);
        if (Array.isArray(options.directBatch)) throw err;
    }

    return { categoryPrinters, printerSettings };
}

/** Splits items by destination: Map(printerName -> items[]). */
function routeItems(items, categoryPrinters, printerSettings, excludedCategories) {
    const out = new Map();

    const push = (name, item) => {
        if (!name) return;
        if (!out.has(name)) out.set(name, []);
        if (!out.get(name).includes(item)) out.get(name).push(item);
    };

    const routed = new Set();

    items.forEach((item) => {
        categoryPrinters
            .filter((printer) => String(printer.category) === String(item.category_id))
            .forEach((printer) => {
                push(printer.printerName, item);
                routed.add(item);
            });
    });

    if (printerSettings.kitchen_additional_printer_status) {
        const excluded = (excludedCategories || []).map(String);

        items
            .filter((item) => !excluded.includes(String(item.category_id)))
            .forEach((item) => push(printerSettings.kitchen_additional_printer, item));
    }

    items
        .filter((item) => !routed.has(item))
        .forEach((item) => push(printerSettings.default_printer, item));

    return out;
}

/**
 * Kitchen order ticket. `data` = the `new_kitchen_order_child_user` payload
 * (cartItems, tokenNo, tableName, customer, excludedCategories, ...).
 */
export async function printKotOnThisStation(data, options = {}) {
    if (!data || !Array.isArray(data.cartItems) || data.cartItems.length === 0) return;

    const { categoryPrinters, printerSettings } = await loadPrinters(options);
    if (!printerSettings.is_enable_print) return;

    const routes = routeItems(
        data.cartItems,
        categoryPrinters,
        printerSettings,
        data.excludedCategories
    );

    for (const [printerName, items] of routes.entries()) {
        setDetailsForReceiptPrint({ ...data, cartItems: items, kot: true });

        const html = ReactDOMServer.renderToStaticMarkup(<PrintReceiptPage />);
        await getSendPrint(html, printerName, `KOT - ${data.tokenNo ?? ""}`.trim(), options);
    }
}

/**
 * Cancellation (void) slip. Each printer gets only the cancelled items it
 * originally printed, so the grill never sees the bar's voids.
 *
 * `data` = { currentTokenNo, cancelledItem[], orderCancelled, tableName?,
 *            deliveryType?, reason?, cashierName?, excludedCategories? }
 */
export async function printCancelOnThisStation(data, options = {}) {
    const items = Array.isArray(data?.cancelledItem) ? data.cancelledItem : [];
    if (!items.length) return;

    const { categoryPrinters, printerSettings } = await loadPrinters(options);
    if (!printerSettings.is_enable_print) return;

    const routes = routeItems(
        items,
        categoryPrinters,
        printerSettings,
        data.excludedCategories
    );

    for (const [printerName, slipItems] of routes.entries()) {
        setDetailsForReceiptPrint({
            ...data,
            cancelledItem: slipItems,
            cancelledAt: data.cancelledAt || new Date().toISOString(),
        });

        const html = ReactDOMServer.renderToStaticMarkup(<PrintCancelledReceiptPage />);
        await getSendPrint(
            html,
            printerName,
            `Void - ${data.currentTokenNo ?? ""}`.trim(),
            options
        );
    }
}
