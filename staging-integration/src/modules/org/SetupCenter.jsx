// P01 §6.1 Setup Center: progress ring, checklist cards (each opens its screen), warnings.
import { Link } from "react-router-dom";
import {
  IconAlertTriangle, IconBuilding, IconBuildingStore, IconCash, IconCheck, IconChevronRight,
  IconCreditCard, IconDeviceIpadHorizontalDollar, IconListCheck, IconReceiptTax, IconToolsKitchen2, IconUsers, IconBook2,
} from "@tabler/icons-react";
import Page from "../../components/Page";
import RouteFallback from "../../ui/RouteFallback";
import { LoadError, StatusPill } from "../../ui/kit";
import { t } from "../../i18n";
import { useOrgMeta, useSetupStatus, warningText } from "./api";
import { PageHeader, ReadOnlyBanner } from "./ui";
import PrintAgentSetupCard from "../../components/PrintAgentSetupCard"; // Print Agent: always-latest download + technician command
import SwitchCard from "../platform/SwitchCard"; // P10 §6 (A1): "Moving to Softwari POS" card

const ITEMS = {
  profile: { icon: IconBuilding, to: "/dashboard/settings/business/profile", text: "Business details, currency and Retail mode" },
  branches: { icon: IconBuildingStore, to: "/dashboard/settings/business/branches", text: "Your brands and the branches under each" },
  menu: { icon: IconToolsKitchen2, to: "/dashboard/settings/menu-items", text: "Categories and items on the till" },
  taxes: { icon: IconReceiptTax, to: "/dashboard/settings/tax-setup", text: "VAT rates for your items" },
  payments: { icon: IconCreditCard, to: "/dashboard/settings/selling/payment-methods", text: "Cash, card and other methods" },
  staff: { icon: IconUsers, to: "/dashboard/settings/staff", text: "Who signs in and what they can do" },
  tills: { icon: IconDeviceIpadHorizontalDollar, to: "/dashboard/settings/business/branches", text: "At least one active till to sell on" },
  accounts: { icon: IconBook2, to: "/dashboard/acc", text: "Chart of accounts and account mapping" },
};

function Ring({ done, total }) {
  const pct = total ? done / total : 0;
  const r = 30;
  const c = 2 * Math.PI * r;
  return (
    <div className="relative h-20 w-20 shrink-0">
      <svg viewBox="0 0 72 72" className="h-20 w-20 -rotate-90">
        <circle cx="36" cy="36" r={r} fill="none" strokeWidth="8" className="stroke-neutral-200" />
        <circle cx="36" cy="36" r={r} fill="none" strokeWidth="8" strokeLinecap="round" className="stroke-brand-600 transition-all" strokeDasharray={`${c * pct} ${c}`} />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[15px] font-semibold text-ink sw-num" dir="ltr">
        {done}/{total}
      </span>
    </div>
  );
}

export default function SetupCenter() {
  const { data: meta } = useOrgMeta();
  const { data, error, isLoading, mutate } = useSetupStatus();
  if (isLoading) return <RouteFallback />;
  if (error) {
    return (
      <Page>
        <LoadError onRetry={() => mutate()} />
      </Page>
    );
  }
  if (!data.imported) {
    return (
      <Page>
        <PageHeader icon={IconListCheck} title={t("Setup Center")} />
        <div className="sw-card sw-card-pad text-[14px] text-neutral-600">
          {t("Your business setup has not been brought over from the ERP yet. It appears here after the first import.")}
        </div>
        <PrintAgentSetupCard />
      </Page>
    );
  }
  const { done, total } = data.progress;
  const complete = done === total;
  return (
    <Page>
      <ReadOnlyBanner meta={meta} />
      <SwitchCard />
      <div className="sw-card mb-5 flex items-center gap-5 p-5">
        <Ring done={done} total={total} />
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-tight text-ink">{t("Setup Center")}</h1>
          <p className="mt-0.5 text-[14px] text-neutral-500">
            {complete ? t("Everything is set up. You can change any of it at any time.") : t("{n} of {total} steps done. Finish the rest to start selling with confidence.", { n: done, total })}
          </p>
        </div>
      </div>

      {data.warnings.length > 0 && (
        <section className="mb-5 space-y-2">
          <h2 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-neutral-500">{t("Needs attention")}</h2>
          {data.warnings.map((w, i) => (
            <Link
              key={i}
              to={w.route ? `/dashboard/${w.route}` : `/dashboard/settings/business/branches/${w.branch_id}`}
              className="flex items-start gap-3 rounded-[var(--sw-radius-lg)] bg-amber-50 p-4 text-[14px] text-amber-900 ring-1 ring-amber-200/60 transition active:scale-[0.99]"
            >
              <IconAlertTriangle size={20} stroke={1.8} className="mt-0.5 shrink-0" />
              <span className="flex-1">{warningText(w)}</span>
              <IconChevronRight size={18} stroke={2} className="mt-0.5 shrink-0 rtl:rotate-180" />
            </Link>
          ))}
        </section>
      )}

      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
        {data.items.map((item) => {
          const cfg = ITEMS[item.key] || { icon: IconCash, to: "#", text: "" };
          const Icon = cfg.icon;
          return (
            <li key={item.key}>
              <Link to={cfg.to} className="sw-card flex h-full items-center gap-4 p-4 transition active:scale-[0.99] hover:shadow-card-md animate-fade-up">
                <span className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl ${item.done ? "bg-emerald-50 text-emerald-700" : "bg-brand-50 text-brand-600"}`}>
                  {item.done ? <IconCheck size={24} stroke={2.2} /> : <Icon size={24} stroke={1.7} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-[15px] font-semibold text-ink">{t(item.label)}</span>
                    {item.count != null && <span className="text-[12px] text-neutral-500 sw-num">· {item.count}</span>}
                  </span>
                  <span className="mt-0.5 block text-[13px] text-neutral-500">{t(cfg.text)}</span>
                </span>
                {item.done ? <StatusPill tone="success">{t("Done")}</StatusPill> : <StatusPill tone="warning">{t("To do")}</StatusPill>}
              </Link>
            </li>
          );
        })}
      </ul>
      <PrintAgentSetupCard />
    </Page>
  );
}
