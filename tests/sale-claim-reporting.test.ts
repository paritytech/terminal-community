/**
 * Audit 15171: a coins sale the host reverted is not takings, and a sale still
 * confirming must not pass as plainly finished. Reports, period totals and the
 * CSV export all read sales through `getSalesForMerchantByDate`.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  addDailyReport,
  addSaleRecord,
  clearAllData,
  getSalesForMerchantByDate,
  pruneSettledSales,
} from "@/lib/storage/database";
import type { SaleRecord } from "@/lib/storage/types";
import { fetchExportRowsForDate } from "@/lib/export/csv";
import type { DailyReportTransaction } from "@/lib/hooks/use-bulletin";

const MERCHANT = "5DfXxr1Npfj42NDof2SFvMZ9DAWifjgA5NHTdb3FtjYpj7hr";
const DAY = "2026-12-01";
const at = (hh: number) => new Date(`${DAY}T${String(hh).padStart(2, "0")}:00:00`);

function sale(saleId: string, hh: number, extra: Partial<SaleRecord> = {}): Omit<SaleRecord, "id" | "createdAt"> {
  return {
    saleId,
    amount: "5.00",
    amountPlanck: "5000000",
    asset: "CASH",
    assetId: "cash",
    merchantAddress: MERCHANT,
    merchantAddressNormalized: MERCHANT,
    customerAddress: "",
    timestamp: at(hh),
    syncStatus: "pending",
    type: "incoming",
    ...extra,
  } as Omit<SaleRecord, "id" | "createdAt">;
}

const dayStart = new Date(`${DAY}T00:00:00`);
const dayEnd = new Date(`${DAY}T23:59:59.999`);

beforeEach(async () => {
  await clearAllData();
  await addSaleRecord(sale("received", 9, { topUpId: "aa", finalizedAt: at(9) }));
  await addSaleRecord(sale("confirming", 10, { topUpId: "bb" }));
  await addSaleRecord(sale("partial", 11, { topUpId: "cc", finalizedAt: at(11), amount: "3.00", requestedAmount: "5.00" }));
  await addSaleRecord(sale("reverted", 12, { topUpId: "dd", revertedAt: at(12) }));
});

describe("sales that count as takings", () => {
  it("leave out a claim the host reverted", async () => {
    const sales = await getSalesForMerchantByDate(MERCHANT, dayStart, dayEnd);
    expect(sales.map((s) => s.saleId)).toEqual(["received", "confirming", "partial"]);
  });

  it("can still include it for the export, which corrects saved reports", async () => {
    const sales = await getSalesForMerchantByDate(MERCHANT, dayStart, dayEnd, { includeReverted: true });
    expect(sales).toHaveLength(4);
  });
});

describe("CSV export", () => {
  const noReports = async () => ({ transactions: [] as DailyReportTransaction[] });

  it("says how each claim stands, and drops one that was reverted before any report", async () => {
    const rows = await fetchExportRowsForDate(DAY, MERCHANT, noReports);
    expect(rows.map((r) => [r.saleId, r.status])).toEqual([
      ["received", "Finished"],
      ["confirming", "Confirming"],
      ["partial", "Partial"],
    ]);
  });

  it("corrects a saved report with the claim state this device holds now", async () => {
    await addDailyReport({
      date: DAY, cid: "QmSaved", finalized: false, gatewayUrl: "", bulletinBlockHash: "", entryCount: 2,
      merchantAddress: MERCHANT, terminalId: "T", signedBy: "", publishedAt: at(13),
    });
    const tx = (saleId: string, hh: number, extra: Partial<DailyReportTransaction> = {}): DailyReportTransaction => ({
      saleId, status: "Finished", amount: "5000000", amountFormatted: "5.00", asset: "CASH",
      evmMerchant: MERCHANT, evmCustomer: "", txHash: "", blockNumber: "0",
      timestamp: String(at(hh).getTime()), timestampFormatted: at(hh).toISOString(), terminalId: "T",
      refundOf: null, originalCustomer: "", originalMerchant: MERCHANT, originalBlockNumber: "0", originalBlockHash: "",
      ...extra,
    });
    // Written while "received" was still confirming and before "reverted" was undone.
    const saved = async () => ({ transactions: [tx("received", 9, { claimState: "confirming" }), tx("reverted", 12)] });
    const rows = await fetchExportRowsForDate(DAY, MERCHANT, saved);
    expect(rows.map((r) => [r.saleId, r.status])).toEqual([
      ["received", "Finished"],
      ["confirming", "Confirming"],
      ["partial", "Partial"],
      ["reverted", "Reverted"],
    ]);
  });
});

describe("pruning old sales (audit 15184)", () => {
  const OLD = "2026-08-01";
  const oldAt = (hh: number) => new Date(`${OLD}T${String(hh).padStart(2, "0")}:00:00`);
  const now = new Date("2026-12-14T12:00:00");
  const report = (date: string, finalized: boolean, closedAt: Date) => ({
    date, cid: `Qm${date}${finalized}`, finalized, gatewayUrl: "", bulletinBlockHash: "", entryCount: 1,
    merchantAddress: MERCHANT, terminalId: "T", signedBy: "", publishedAt: closedAt, periodClosedAt: closedAt.toISOString(),
  });
  const ids = async () =>
    (await getSalesForMerchantByDate(MERCHANT, new Date(0), new Date("2100-01-01"), { includeReverted: true })).map((s) => s.saleId);

  beforeEach(async () => {
    await clearAllData();
    await addSaleRecord({ ...sale("old-final", 9, { topUpId: "a1", finalizedAt: oldAt(9) }), timestamp: oldAt(9) });
    await addSaleRecord({ ...sale("old-reverted", 10, { topUpId: "a2", revertedAt: oldAt(10) }), timestamp: oldAt(10) });
    await addSaleRecord({ ...sale("old-confirming", 11, { topUpId: "a3" }), timestamp: oldAt(11) });
    await addSaleRecord({ ...sale("old-after-close", 18, { topUpId: "a4", finalizedAt: oldAt(18) }), timestamp: oldAt(18) });
    await addSaleRecord(sale("recent", 9, { topUpId: "a5", finalizedAt: at(9) }));
  });

  it("keeps everything while no closed report holds the old day", async () => {
    await addDailyReport(report(OLD, false, oldAt(20)));
    expect(await pruneSettledSales({ now })).toBe(0);
    expect(await ids()).toHaveLength(5);
  });

  it("drops only old, settled sales a closed report already lists", async () => {
    await addDailyReport(report(OLD, true, oldAt(12)));
    expect(await pruneSettledSales({ now })).toBe(2);
    expect(await ids()).toEqual(["old-confirming", "old-after-close", "recent"]);
  });
});
