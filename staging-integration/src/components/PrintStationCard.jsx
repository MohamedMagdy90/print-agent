import React, { useEffect, useState } from "react";
import { toast } from "react-hot-toast";
import { IconDeviceDesktop, IconDeviceMobile, IconPlugConnected, IconRefresh } from "@tabler/icons-react";
import { t } from "../i18n";
import DirectPrintCard from "./DirectPrintCard";
import {
  detectPrintService,
  getPrintStationMode,
  getPrintStationStatus,
  getStationRefusal,
  hasSeenPrintService,
  isPrintStationDevice,
  setPrintStationMode,
  PRINT_STATION_EVENT,
  PRINT_STATION_STATUS_EVENT,
} from "../helpers/PrintStation";

// Print Settings > "This device": printing is a role of the DEVICE (any user can sign in on it).
const MODES = [
  { value: "auto", label: "Automatic", hint: "Prints when the Print Service runs on this device" },
  { value: "on", label: "Main POS PC", hint: "Always prints - receives the KOTs of all other devices" },
  { value: "off", label: "Don't print here", hint: "Sends every print job to the Main POS PC" },
];

export default function PrintStationCard() {
  const [mode, setMode] = useState(getPrintStationMode());
  const [status, setStatus] = useState(getPrintStationStatus());
  const [refusal, setRefusal] = useState(getStationRefusal());
  const [prints, setPrints] = useState(isPrintStationDevice());
  const [seen, setSeen] = useState(hasSeenPrintService());
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const refresh = () => {
      setMode(getPrintStationMode());
      setStatus(getPrintStationStatus());
      setRefusal(getStationRefusal());
      setPrints(isPrintStationDevice());
      setSeen(hasSeenPrintService());
    };
    window.addEventListener(PRINT_STATION_EVENT, refresh);
    window.addEventListener(PRINT_STATION_STATUS_EVENT, refresh);
    return () => {
      window.removeEventListener(PRINT_STATION_EVENT, refresh);
      window.removeEventListener(PRINT_STATION_STATUS_EVENT, refresh);
    };
  }, []);

  const onCheck = async () => {
    setChecking(true);
    const ok = await detectPrintService(4000);
    setChecking(false);
    setSeen(hasSeenPrintService());
    setPrints(isPrintStationDevice());
    if (ok) toast.success(t("Print Service is running on this device."));
    else toast.error(t("Print Service was not found on this device."));
  };

  const stationText = status && status.active
    ? t("Printing on: {device} ({user})", {
        device: status.device_name || t("POS device"),
        user: status.user || "-",
      })
    : t("No print station is online for this POS.");

  return (
    <>
      <div className="bg-white border border-gray-200 rounded-2xl shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-gray-100 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-gray-900">{t("This device")}</h2>
            <p className="text-sm text-gray-500 mt-0.5">
              {t("Any user can sign in on any device. The device with the printer prints the KOTs of all devices.")}
            </p>
          </div>
          <span
            className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border ${
              prints ? "bg-green-50 text-green-700 border-green-200" : "bg-gray-50 text-gray-600 border-gray-200"
            }`}
          >
            {prints ? <IconDeviceDesktop size={14} stroke={1.75} /> : <IconDeviceMobile size={14} stroke={1.75} />}
            {prints ? t("Prints here") : t("Sends to print station")}
          </span>
        </div>
        <div className="p-6 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {MODES.map((m) => {
              const active = mode === m.value;
              return (
                <button
                  key={m.value}
                  type="button"
                  onClick={() => setPrintStationMode(m.value)}
                  className={`text-start rounded-xl border px-4 py-3 transition-all duration-200 ${
                    active
                      ? "border-brand-500 bg-brand-50 ring-2 ring-brand-500/20"
                      : "border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50"
                  }`}
                >
                  <span className={`block text-sm font-semibold ${active ? "text-brand-700" : "text-gray-900"}`}>
                    {t(m.label)}
                  </span>
                  <span className="block text-xs text-gray-500 mt-1">{t(m.hint)}</span>
                </button>
              );
            })}
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl bg-gray-50 border border-gray-100 px-4 py-3">
            <div className="text-sm text-gray-700">
              <div className="flex items-center gap-2">
                <IconPlugConnected size={16} stroke={1.5} className={seen ? "text-green-600" : "text-gray-400"} />
                <span>{seen ? t("Print Service detected on this device") : t("Print Service not detected on this device")}</span>
              </div>
              <div className="text-xs text-gray-500 mt-1">{stationText}</div>
              {prints && refusal ? (
                <div className="text-xs text-red-600 mt-1">
                  {t("The server did not accept this device as the print station ({reason}). Reload the page; if this stays, sign out and sign in again.", { reason: refusal })}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onCheck}
              disabled={checking}
              className="inline-flex items-center justify-center gap-2 h-9 px-4 text-sm font-medium text-gray-700 bg-white border border-gray-200 rounded-xl hover:bg-gray-100 disabled:opacity-60 transition-all duration-200"
            >
              <IconRefresh size={16} stroke={1.5} className={checking ? "animate-spin" : ""} />
              {t("Check Print Service")}
            </button>
          </div>
        </div>
      </div>
      <DirectPrintCard />
    </>
  );
}
