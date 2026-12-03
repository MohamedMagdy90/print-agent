import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import ApiClient from "../helpers/ApiClient";
import {
  directStatus,
  DIRECT_PRINT_ENABLED,
  DIRECT_PRINT_SERVER,
} from "../helpers/DirectPrinting";

export default function DirectPrintCard() {
  const [status, setStatus] = useState(null);
  const [code, setCode] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!DIRECT_PRINT_ENABLED) return;

    let stopped = false;

    const poll = async () => {
      try {
        const next = await directStatus();
        if (!stopped) {
          setStatus(next);
          setError("");
        }
      } catch (e) {
        if (!stopped) {
          setError(e.response?.data?.message || "Could not check the print station.");
        }
      }
    };

    poll();
    const timer = setInterval(poll, 5000);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  if (!DIRECT_PRINT_ENABLED) return null;

  const pair = async () => {
    setBusy(true);
    try {
      setCode(
        (
          await ApiClient.post(
            "/print-agent/pairing-code",
            {},
            { timeout: 10000 },
          )
        ).data,
      );
    } catch (e) {
      toast.error(e.response?.data?.message || "Could not create a pairing code.");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (
      !window.confirm(
        "Disconnect this print agent? Already accepted tickets might finish; check before reprinting.",
      )
    ) {
      return;
    }

    setBusy(true);
    try {
      await ApiClient.post("/print-agent/revoke", {}, { timeout: 10000 });
      setCode(null);
      setStatus(await directStatus());
    } catch (e) {
      toast.error(e.response?.data?.message || "Could not disconnect the agent.");
    } finally {
      setBusy(false);
    }
  };

  const activeCode = code && Date.now() < code.expires_at;
  const server = status?.server_url || DIRECT_PRINT_SERVER;

  // Only render an administrator-configured HTTPS installer link, never a script URL.
  const downloadUrl = /^https:\/\/[^\s]+$/i.test(status?.download_url || "")
    ? status.download_url
    : null;

  return (
    <section className="mt-5 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Direct printing</h2>
          <p className="mt-1 text-sm text-gray-600">
            Phone and tablet tickets print while the Main POS PC is on, even with its POS tab closed.
          </p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold ${
            status?.online
              ? "bg-green-100 text-green-800"
              : "bg-gray-100 text-gray-700"
          }`}
        >
          {status?.online
            ? "Agent online"
            : status?.paired
              ? "Agent offline"
              : "Not paired"}
        </span>
      </div>

      {error && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error}
        </p>
      )}

      {status?.paired && (
        <p className="mt-3 text-sm">
          Connected till: <strong>{status.label}</strong> · {status.pending || 0} waiting
          ticket(s).{" "}
          {status.online
            ? "Browser tab not required."
            : "Tickets expire after two minutes; check the Main POS PC."}
        </p>
      )}

      <ol className="mt-4 list-decimal space-y-1 ps-5 text-sm text-gray-700">
        <li>Install Print Agent on the Main POS PC.</li>
        <li>Create a pairing code for this till.</li>
        <li>
          Open{" "}
          <a
            href="http://localhost:2182"
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            localhost:2182
          </a>{" "}
          on that PC. Under Direct printing, enter the POS server address below and the
          pairing code.
        </li>
      </ol>

      <div className="mt-3 rounded-lg bg-gray-50 px-3 py-2 text-sm">
        <span className="text-gray-500">POS server address</span>
        <code className="mt-1 block break-all text-gray-900" dir="ltr">
          {server}
        </code>
      </div>

      <div className="mt-4 flex flex-wrap gap-3">
        {downloadUrl ? (
          <a
            href={downloadUrl}
            className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-800"
          >
            Download Print Agent
          </a>
        ) : (
          <span className="self-center text-xs text-gray-500">
            Installer download is not configured yet.
          </span>
        )}

        <button
          type="button"
          disabled={busy || !status}
          onClick={pair}
          className="rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {status?.paired ? "Pair a replacement PC" : "Create pairing code"}
        </button>

        {status?.paired && (
          <button
            type="button"
            disabled={busy}
            onClick={revoke}
            className="rounded-lg border border-red-200 px-4 py-2 text-sm text-red-700 disabled:opacity-50"
          >
            Disconnect agent
          </button>
        )}
      </div>

      {downloadUrl && (
        <p className="mt-2 text-xs text-gray-500">
          After downloading: extract the zip and run SoftwariPrintAgentSetup.exe. If Windows shows
          "Windows protected your PC", click More info, then Run anyway. The agent then updates itself.
        </p>
      )}

      {activeCode && (
        <div className="mt-4 rounded-xl border border-gray-200 bg-gray-50 p-4">
          <p className="text-xs text-gray-500">Single-use code · expires in five minutes</p>
          <p className="mt-1 font-mono text-3xl font-bold tracking-widest" dir="ltr">
            {code.code}
          </p>
          <p className="mt-1 text-xs text-gray-500">
            Pairing a replacement revokes the previous PC. This code is not a cashier
            password.
          </p>
        </div>
      )}

      {!!status?.recent?.length && (
        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-start text-xs">
            <thead>
              <tr className="border-b border-gray-200">
                <th className="p-2 text-start">Ticket</th>
                <th className="p-2 text-start">Printer</th>
                <th className="p-2 text-start">Result</th>
              </tr>
            </thead>
            <tbody>
              {status.recent.map((j) => (
                <tr key={j.id} className="border-b border-gray-100">
                  <td className="p-2">{j.name}</td>
                  <td className="p-2">{j.printer}</td>
                  <td
                    className={`p-2 ${
                      j.status === "printed"
                        ? "text-green-700"
                        : j.status === "queued" || j.status === "printing"
                          ? "text-amber-800"
                          : "text-red-700"
                    }`}
                  >
                    {j.status}
                    {j.status === "uncertain"
                      ? " — check printer before reprinting"
                      : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-4 text-xs text-gray-500">
        Cash drawers use the local PC. “Printed” means accepted by the printer transport,
        not a physical paper sensor.
      </p>
    </section>
  );
}
