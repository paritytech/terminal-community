"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  X,
  Loader2,
  Check,
  ChevronDown,
  Download,
  Delete,
  Minus,
  Plus,
  Printer,
  ArrowLeft,
  Hourglass,
  Radio,
  ReceiptText,
  Search,
  ShoppingCart,
  StickyNote,
  TriangleAlert,
  Undo2,
  QrCode,
} from "lucide-react";
import { useNavLock, useNavHidden } from "@/components/nav-lock";
import { AmountHero } from "@/components/amount-hero";
import { ScreenHeader } from "@/components/screen-header";
import { Button } from "@/components/ui/button";
import { HostConnectionHint } from "@/components/host-connection-status";
import { Input } from "@/components/ui/input";
import { FEATURES } from "@/lib/config/features";
import { useAccount } from "@/lib/web3";
import { QRCodeSVG } from "qrcode.react";
import { useReceiptGenerator } from "@/lib/hooks/use-receipt-generator";
import { useChainConnectivity, type UnreachableReason } from "@/lib/hooks/use-chain-connectivity";
import { probeHostPayments } from "@/lib/payments/host-reachability";
import { PUSD_ASSET_ID, PUSD_DECIMALS } from "@/lib/utils/asset-ids";
import { useAssetSymbol, getAssetSymbol } from "@/lib/utils/asset-metadata";
import { formatAmountFromPlanck, amountToPlanck } from "@/lib/utils/format";
import { useAddSale } from "@/lib/storage";
import { getSaleStorageHealth, probeStorage } from "@/lib/storage/host-storage";
import { useSaleStorageHealth } from "@/lib/storage/hooks";
import { describeStorageFailure, isStorageFailureCopy } from "@/components/storage-health-banner";
import { keepUnsavedSale, saveUnsavedSales, useUnsavedSales } from "@/lib/payments/coinage/unsaved-sales";
import { normalizeToAssetHubAddress } from "@/lib/utils/address";
import {
  clearPendingSale,
  readPendingSale,
  type StoredCartLine,
} from "@/lib/items/pending-sale";
import type { ReceiptItem } from "@/lib/receipts/receipt-generator";
import { journeyTracker, breadcrumb, captureError, recordPaymentOutcome } from "@/lib/telemetry";
import { useAdminQrPayload } from "@/lib/config/admin-qr-binding";
import {
  MAX_AMOUNT,
  useCoinagePayment,
  type CoinagePaymentResult,
} from "@/lib/payments/coinage";
import { isHostPrinterAvailable, printHostDocument } from "@/lib/host/printing";
import { publishNfcPaymentDeeplink, stopNfcEmitting } from "@/lib/host/nfc";
import { watchTopUpFinality } from "@/lib/payments/coinage/topup-watcher";
import { WEB_HOST_NO_PAYMENTS } from "@/lib/payments/coinage/topup-error";
import { onTruApiWebHost } from "@/lib/host/detect";
import {
  coinsSaleRecord,
  dropPendingClaim,
  savePendingClaim,
  type CoinsSaleDraft,
} from "@/lib/payments/coinage/pending-claims";
import { buildCustomerReceiptPrintDocument } from "@/lib/receipts/thermal-print";
import { businessProfileFromAdminPayload } from "@/lib/config/business";
import { mergeMerchantBusinessProfile, useMerchantProfile } from "@/lib/config/merchant";
import { useTerminalIdentity } from "@/lib/config/terminal";
import { useCheckoutItems, type CheckoutItem } from "@/lib/config/checkout-items";

const ASSET_ID_STR = PUSD_ASSET_ID.toString();

// A settled coins sale as the receipt screens read it. Coins carry no public
// sender and no inclusion block, so `from` is "anonymous" and the payment id
// stands in for the block hash.
interface ReceivedPayment {
  from: string;
  to: string;
  amount: string;
  assetId: string;
  blockHash: string;
  blockNumber: number;
  saleId: string;
  chain: "paseo-individuality";
}

// Charge on the amount screen arms the QR directly — there's no review step in
// between (the optional receipt note lives inline on the amount screen).
type TerminalState = "input" | "qr" | "completed" | "receipt" | "share";

// POS-style cents entry: digits fill from the right ("5" → 0.05, "500" → 5.00).
// Hard cap keeps the display sane — 9 digits = 9,999,999.99.
const MAX_AMOUNT_DIGITS = 9;

function centsToDecimal(digits: string): string {
  const cents = BigInt(digits || "0");
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, "0");
  return `${whole}.${frac}`;
}

// One basket row in the Items checkout mode — a catalog item (id = item id)
// or a keypad amount (id = custom-N, one line per add so each keeps its price).
interface CheckoutCartLine {
  id: string;
  name: string;
  pricePlanks: bigint;
  quantity: number;
  isCustom?: boolean;
}

// Whole-number prices render without the ".00" tail on item tiles, per the
// design ("12 USD"); lists and buttons keep the full two decimals.
function tilePrice(planks: bigint): string {
  return formatAmountFromPlanck(planks.toString(), PUSD_DECIMALS).replace(/\.00$/, "");
}
  
export default function TerminalPage() {
  return (
    <Suspense fallback={null}>
      <TerminalPageInner />
    </Suspense>
  );
}

function TerminalPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { account } = useAccount();
  const adminPayload = useAdminQrPayload();
  // When the merchant has scanned an admin QR, payments are routed to the
  // configured payout address regardless of which wallet is connected.
  // Falls back to the connected account so direct-amount flows still work
  // before an admin binding exists.
  const receivingAddress = adminPayload?.receivingAddress ?? account?.address;
  const { generateSvgReceipt, buildReceiptQrValue, downloadPdfReceipt } = useReceiptGenerator();
  const { addSale } = useAddSale();
  // Business identity on receipts/prints: the merchant profile's receipt
  // details (Settings → Receipt / onboarding) override the admin-QR-derived
  // profile field by field.
  const { profile: merchantProfile } = useMerchantProfile();
  const businessProfile = mergeMerchantBusinessProfile(
    businessProfileFromAdminPayload(adminPayload),
    merchantProfile,
  );
  // This device's terminal identity (Settings → Details) tags receipts,
  // payment deeplinks and telemetry — replaces the retired admin-QR id.
  const { terminalId } = useTerminalIdentity();
  // POS keypad state — a plain digit string interpreted as cents.
  const [amountDigits, setAmountDigits] = useState("");
  // Optional merchant note, typed inline on the amount screen (behind an
  // "Add note" toggle); stored on the sale record and shown on the receipt.
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const enteredAmount = centsToDecimal(amountDigits);
  const hasAmount = amountDigits !== "" && BigInt(amountDigits) > 0n;

  const pressDigit = (d: string) => {
    setAmountDigits((prev) => (prev + d).replace(/^0+/, "").slice(0, MAX_AMOUNT_DIGITS));
  };
  const backspaceDigit = () => {
    setAmountDigits((prev) => prev.slice(0, -1));
  };
  // A coin cheque carries at most MAX_AMOUNT; refuse a larger sale on the
  // keypad instead of letting the cheque setup fail behind the QR screen.
  const coinLimitCents = BigInt(MAX_AMOUNT) * 100n;
  const amountOverCoinLimit = hasAmount && BigInt(amountDigits) > coinLimitCents;
  // Token symbol pulled from on-chain asset metadata (falls back to the
  // bundled default until the chain read resolves).
  const symbol = useAssetSymbol();
  const [terminalState, setTerminalState] = useState<TerminalState>("input");
  const [isGenerating, setIsGenerating] = useState(false);
  const [saleId, setSaleId] = useState<string | null>(null);
  const [paymentReceived, setPaymentReceived] = useState<ReceivedPayment | null>(null);
  // When the payment landed: the time every receipt of this sale states (the
  // SVG, the PDF, the print and the share QR), so a coins sale, whose id holds
  // no time, does not stamp its receipt with whenever it happens to render.
  const [paymentReceivedAt, setPaymentReceivedAt] = useState<Date | null>(null);
  // Coins claim that credited less than the cheque asked for (the host will
  // claim no more) — shown on the completed screen next to the recorded amount.
  const [coinsShortfall, setCoinsShortfall] = useState<{ requested: string; credited: string; missing: string } | null>(null);
  // Paid sales the host's storage refused to keep (lib/payments/coinage/
  // unsaved-sales.ts): kept across Done and navigation, saved once the
  // storage takes writes again. The completed screen flags this sale's.
  const unsavedSales = useUnsavedSales();
  const [savingAgain, setSavingAgain] = useState(false);
  const storageHealth = useSaleStorageHealth();
  const [svgReceipt, setSvgReceipt] = useState<string | null>(null);
  const [finalAmount, setFinalAmount] = useState<string>("");
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [printerAvailable, setPrinterAvailable] = useState(false);
  const [isPrintingReceipt, setIsPrintingReceipt] = useState(false);
  const [printMessage, setPrintMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  // Cart lines stashed by /items "Charge" — flow into the printed receipt.
  const [pendingItems, setPendingItems] = useState<StoredCartLine[]>([]);
  // Reachability of the host's payments bridge (coins settle through it, never
  // a direct chain read): periodic indicator + a pre-flight gate before
  // issuing a QR.
  const connectivity = useChainConnectivity({ probe: probeHostPayments });
  const [connectivityError, setConnectivityError] = useState<string | null>(null);
  // What to tell the merchant when a sale cannot be settled. "unsupported"
  // gets its own words: the host answered, it just has no payments on this
  // runtime (a Polkadot app whose TrUAPI core predates the payment bridge,
  // before the 2026-10-20 nightlies), so a WiFi hint would send them chasing
  // a problem that is not there. A browser host (dot.li) answers the same,
  // for good: its core cannot serve payments yet, so it gets its own words.
  const unreachableCopy = (reason: UnreachableReason | null, whenCharging: boolean): string =>
    reason === "unsupported" && onTruApiWebHost()
      ? WEB_HOST_NO_PAYMENTS
      : reason === "unsupported"
      ? "This Polkadot app build can't take coin payments on the TrUAPI runtime. Update the app, or turn off “TrUAPI runtime (products)” in the Debug menu and restart it."
      : whenCharging
        ? "No connection — can't reach the network to receive the payment. Check WiFi and try again."
        : "Offline — can't reach the network to settle a sale.";
  // Items checkout mode (Settings → Show Items in Checkout). When enabled the
  // entry screen swaps to the item grid with an in-memory basket; the keypad
  // stays reachable as the "Amount" tab and feeds the basket as Custom Amount
  // lines. Default tab is Items, per the design.
  const checkoutItems = useCheckoutItems();
  const itemsMode = checkoutItems.enabled === true;
  const [activeTab, setActiveTab] = useState<"items" | "amount">("items");
  const [cart, setCart] = useState<CheckoutCartLine[]>([]);
  const [basketOpen, setBasketOpen] = useState(false);
  const [clearCartConfirm, setClearCartConfirm] = useState(false);
  const [itemSearch, setItemSearch] = useState("");
  // Monotonic id for Custom Amount lines — each keypad add is its own row.
  const customSeq = useRef(1);
  // Tip carried over from /tips (planck string). Drives the Subtotal/Tip/Total
  // breakdown on the receipt; the QR `amount` already includes it.
  const [tipPlanck, setTipPlanck] = useState<string | null>(null);
  // An amount handed over in the URL (/items, /tips), waiting for the account
  // before it is charged.
  const [presetAmount, setPresetAmount] = useState<string | null>(null);
  // Bumped by every Charge and every reset: a pre-flight that comes back after
  // either belongs to a sale that is gone, and must not arm its QR.
  const paymentSeq = useRef(0);
  // The amount being charged, shown while its QR is still being armed.
  const [chargingAmount, setChargingAmount] = useState<string | null>(null);
  // The amount the URL handed over, so a keypad charge of a different amount
  // does not carry that sale's tip and item lines.
  const presetOrigin = useRef<string | null>(null);
  // The keypad digits a failed pre-flight left for that amount: Charge on
  // exactly these digits charges the URL's amount itself, sub-cent tip and all.
  const presetRetryDigits = useRef<string | null>(null);
  // The sale whose claim failure was already recorded.
  const failureRecordedFor = useRef<string | null>(null);

  // Preset amount from /items "Charge" flow: ?amount=<plancks>&source=items
  // skips the keypad and jumps straight to the QR screen with that total,
  // and pulls the itemized cart out of sessionStorage so the receipt can
  // render line-by-line later.
  useEffect(() => {
    let mounted = true;
    isHostPrinterAvailable().then((available) => {
      if (mounted) setPrinterAvailable(available);
    });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const amountParam = searchParams.get("amount");
    if (!amountParam || !/^\d+$/.test(amountParam)) return;
    const planckAmount = BigInt(amountParam);
    // The link goes through the same gates as the keypad: a sale above what
    // one cheque can carry lands on the keypad with the limit warning, never
    // behind a QR that could not be paid.
    const cents = planckAmount / 10n ** BigInt(PUSD_DECIMALS - 2);
    if (planckAmount <= 0n) return;
    if (planckAmount > BigInt(MAX_AMOUNT) * 10n ** BigInt(PUSD_DECIMALS)) {
      setAmountDigits(cents.toString().slice(0, MAX_AMOUNT_DIGITS));
      setActiveTab("amount");
      return;
    }
    const decimal = formatAmountFromPlanck(amountParam, PUSD_DECIMALS);

    if (searchParams.get("source") === "items") {
      const pending = readPendingSale();
      if (pending) {
        setPendingItems(pending.lines);
      }
    }

    // A tip larger than the whole sale is not one this app wrote; leave it
    // off the receipt rather than print a negative subtotal.
    const tipParam = searchParams.get("tip");
    if (tipParam && /^\d+$/.test(tipParam) && BigInt(tipParam) <= planckAmount) setTipPlanck(tipParam);

    // Charge it like the keypad does — connectivity pre-flight included —
    // once the account is known. Until then the screen says it is generating.
    setIsGenerating(true);
    setTerminalState("qr");
    // startPayment also turns the sale away while the storage cannot keep
    // it; the amount then waits on the keypad with its items and tip.
    presetOrigin.current = decimal;
    setPresetAmount(decimal);

    // Journey starts here — first frame the merchant sees the QR. We measure
    // until the success screen renders (or fail/abandon). Admin identifiers
    // (when bound) are also attached so the logged journey names the
    // merchant/terminal.
    if (!journeyTracker.isActive("terminal-payment")) {
      journeyTracker.start("terminal-payment", {
        "journey.amount": decimal,
        "journey.source": searchParams.get("source") ?? "direct",
        "journey.terminal_id": terminalId ?? "unbound",
        "journey.merchant_id": adminPayload?.merchantId ?? "unbound",
      });
    }
    // run once on mount with whatever the URL says
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Decimal tip + subtotal for the receipt breakdown (only when a tip exists).
  // `finalAmount` is the grand total; subtotal = total − tip.
  const tipDecimal = tipPlanck && /^\d+$/.test(tipPlanck) && BigInt(tipPlanck) > 0n
    ? formatAmountFromPlanck(tipPlanck, PUSD_DECIMALS)
    : undefined;
  const subtotalDecimal = tipDecimal && tipPlanck && finalAmount
    ? formatAmountFromPlanck(
        (amountToPlanck(finalAmount, PUSD_DECIMALS) - BigInt(tipPlanck)).toString(),
        PUSD_DECIMALS,
      )
    : undefined;

  // Sale-in-progress: while waiting for the cheque to be claimed, the coins
  // hook is the only thing that can advance state. Locking out new sales
  // (calculator + nav) is the merchant-side counterpart to the QR's fixed
  // amount.
  const saleInProgress = terminalState === "qr" && !paymentReceived;
  useNavLock(saleInProgress);
  // Full-screen states with no tab bar: the payment QR (every vertical pixel
  // goes to the scannable code) and the share-receipt view.
  useNavHidden(terminalState === "qr" || terminalState === "share");

  // W3S Coinage completion: the host has moved the bearer coins into the
  // merchant coin set (paymentTopUp Coins) and the claim is in a best-chain
  // block. There's no public sender and no inclusion block hash to track, so
  // the sale is recorded against the merchant identity with an "anonymous"
  // customer — and, unless the host already reported it final, WITHOUT
  // `finalizedAt`: a reorg can still shrink or undo the claim, so the
  // background watcher follows the host's top-up id to its last word.
  // What a coins sale records besides the claim's outcome. Persisted with the
  // pending claim before registration, so a restart can still record it.
  const coinsSaleDraft = (): CoinsSaleDraft => {
    const merchant = receivingAddress ? normalizeToAssetHubAddress(receivingAddress) : "";
    const items: ReceiptItem[] = pendingItems.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      unitPrice: formatAmountFromPlanck(line.pricePlanks, PUSD_DECIMALS),
    }));
    return {
      asset: getAssetSymbol(),
      assetId: ASSET_ID_STR,
      merchantAddress: merchant,
      items: items.length > 0 ? items : undefined,
      tip: tipDecimal,
      note: note.trim() || undefined,
    };
  };

  const handleCoinsPaid = async (result: CoinagePaymentResult) => {
    journeyTracker.milestone("terminal-payment", "payment-detected");
    journeyTracker.addAttributes("terminal-payment", {
      "journey.sale_id": result.paymentId,
    });

    const amountPlanck = amountToPlanck(result.amount, PUSD_DECIMALS).toString();
    const normalizedMerchant = receivingAddress
      ? normalizeToAssetHubAddress(receivingAddress)
      : "";

    const payment: ReceivedPayment = {
      from: "anonymous",
      to: normalizedMerchant,
      amount: amountPlanck,
      assetId: ASSET_ID_STR,
      blockHash: result.paymentId,
      blockNumber: 0,
      saleId: result.paymentId,
      chain: "paseo-individuality",
    };
    const receivedAt = new Date();
    setPaymentReceived(payment);
    setPaymentReceivedAt(receivedAt);
    setSaleId(result.paymentId);
    setCoinsShortfall(
      result.partial
        ? {
            requested: result.requestedAmount,
            credited: result.amount,
            missing: formatAmountFromPlanck(
              amountToPlanck(result.requestedAmount, PUSD_DECIMALS) - amountToPlanck(result.amount, PUSD_DECIMALS),
              PUSD_DECIMALS,
            ),
          }
        : null,
    );

    const receiptItems: ReceiptItem[] = pendingItems.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      unitPrice: formatAmountFromPlanck(line.pricePlanks, PUSD_DECIMALS),
    }));

    const record = coinsSaleRecord(coinsSaleDraft(), result, receivedAt);
    try {
      try {
        await addSale(record);
      } catch (err) {
        // Not kept: hold it until the storage takes it, and say so.
        keepUnsavedSale({
          record,
          paymentId: result.paymentId,
          topUpIdHex: result.topUpId,
          finalized: result.finalized,
        });
        throw err;
      }
      journeyTracker.milestone("terminal-payment", "sale-saved");
      if (!result.finalized) {
        // Fire-and-forget: survives this page unmounting, and is re-armed on
        // the next launch for anything still confirming.
        watchTopUpFinality({ saleId: result.paymentId, topUpIdHex: result.topUpId });
      }
      // Recorded: the pending claim kept for a restart has done its job. A
      // failure here leaves a stale claim the next launch drops.
      await dropPendingClaim(result.paymentId).catch((err) => {
        console.warn("[Terminal] Dropping the pending claim failed:", err);
      });
    } catch (err) {
      console.error("[Terminal] Failed to save coins sale:", err);
      captureError(err, { component: "terminal", phase: "save-sale-coins" }, {
        saleId: result.paymentId,
      });
    }

    const svg = await generateSvgReceipt({
      amount: result.amount,
      asset: getAssetSymbol(),
      merchantAddress: normalizedMerchant,
      customerAddress: "anonymous",
      transactionId: result.paymentId,
      blockNumber: 0,
      blockHash: result.paymentId,
      assetId: ASSET_ID_STR,
      saleId: result.paymentId,
      timestamp: receivedAt,
      items: receiptItems.length > 0 ? receiptItems : undefined,
      subtotal: subtotalDecimal,
      tip: tipDecimal,
      note: note.trim() || undefined,
    });
    if (svg) {
      setSvgReceipt(svg);
      journeyTracker.milestone("terminal-payment", "receipt-generated");
    }

    clearPendingSale();
    setTerminalState("completed");
    journeyTracker.complete("terminal-payment");
    recordPaymentOutcome({
      outcome: result.partial ? "partial" : "success",
      method: "coins",
      amount: result.amount,
      ...(result.partial ? { reason: `credited ${result.amount} of ${result.requestedAmount}` } : {}),
      source: searchParams.get("source") ?? "direct",
      saleId: result.paymentId,
      terminalId: terminalId ?? undefined,
      merchantId: adminPayload?.merchantId,
    });
  };

  const coinage = useCoinagePayment(
    saleInProgress
      ? {
          active: true,
          amount: finalAmount,
          onPaid: (result) => {
            void handleCoinsPaid(result);
          },
          onClaimStarting: (claim) => savePendingClaim({ ...claim, draft: coinsSaleDraft() }),
        }
      : null,
  );

  // The QR screen shows the Coinage deeplink.
  const displayQrValue = coinage.qrValue;

  // Mark QR rendered as soon as the deeplink is ready — splits "how fast did
  // we generate the QR" from "how long did the customer take to pay" in the
  // journey waterfall.
  useEffect(() => {
    if (coinage.qrValue) journeyTracker.milestone("terminal-payment", "qr-generated");
  }, [coinage.qrValue]);

  // Coins flow failure: the host's claim/top-up can error out (decrypt,
  // codec, or chain trouble). A missing payment is an abandon, not a failure,
  // so this is the only place we record a payment.outcome=failure. Fires once
  // per transition into the error state.
  useEffect(() => {
    if (coinage.status !== "error") return;
    // Once per sale: with several cheques a sale can pass through the error
    // state more than once before it is paid or abandoned.
    if (coinage.paymentId && failureRecordedFor.current === coinage.paymentId) return;
    failureRecordedFor.current = coinage.paymentId;
    recordPaymentOutcome({
      outcome: "failure",
      method: "coins",
      amount: finalAmount,
      source: searchParams.get("source") ?? "direct",
      terminalId: terminalId ?? undefined,
      merchantId: adminPayload?.merchantId,
      reason: coinage.error ?? "coinage_error",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coinage.status]);

  useEffect(() => {
    const paymentIncoming =
      paymentReceived ||
      coinage.status === "paid" ||
      (coinage.status === "claiming" && !coinage.claimStalled);
    if (paymentIncoming) setShowCancelModal(false);
  }, [coinage.status, coinage.claimStalled, paymentReceived]);

  // Mirror the on-screen payment QR onto the host NFC tag (HCE) when the host
  // exposes one, so a customer can tap-to-pay instead of scanning. Same deeplink
  // as the QR (payment only — never the receipt). Emits only while the QR is
  // actually presented; cleared the moment a payment starts arriving, the sale
  // ends, the deeplink changes, or we unmount. No-ops when the host has no NFC.
  // Parked behind FEATURES.nfcTapToPay for R1 — off means nothing is emitted
  // and the banner doesn't mention NFC.
  // Whether the payment QR is on screen — one answer for the QR itself, the
  // test hook and NFC, so nothing advertises a deeplink the screen hides. It
  // never comes back once a cheque arrived: the customer may have paid.
  const qrOnScreen =
    saleInProgress &&
    !!displayQrValue &&
    !paymentReceived &&
    !isGenerating &&
    coinage.status === "waiting";
  const paymentQrLive = qrOnScreen;

  useEffect(() => {
    if (!FEATURES.nfcTapToPay || !paymentQrLive || !displayQrValue) return;
    void publishNfcPaymentDeeplink(displayQrValue).catch((err) => {
      console.warn("[NFC] payment deeplink publish failed:", err);
    });
    return () => {
      void stopNfcEmitting();
    };
  }, [paymentQrLive, displayQrValue]);

  // ——— Items-mode basket ———
  const cartTotalPlanks = cart.reduce(
    (sum, line) => sum + line.pricePlanks * BigInt(line.quantity),
    0n,
  );
  const cartCount = cart.reduce((n, line) => n + line.quantity, 0);
  const cartTotalDecimal = formatAmountFromPlanck(cartTotalPlanks.toString(), PUSD_DECIMALS);
  const cartOverCoinLimit = cartTotalPlanks > BigInt(MAX_AMOUNT) * 10n ** BigInt(PUSD_DECIMALS);

  // Tapping a tile adds one; repeat taps merge into the same line.
  const addCatalogItem = (item: CheckoutItem) => {
    const pricePlanks = amountToPlanck(item.price, PUSD_DECIMALS);
    setCart((prev) => {
      const idx = prev.findIndex((l) => l.id === item.id);
      if (idx === -1) {
        return [...prev, { id: item.id, name: item.name, pricePlanks, quantity: 1 }];
      }
      const next = [...prev];
      next[idx] = { ...next[idx], quantity: next[idx].quantity + 1 };
      return next;
    });
  };

  // Amount tab in items mode: the keypad amount lands in the basket as its
  // own "Custom Amount" line, then the view flips back to the item grid.
  const addCustomAmount = () => {
    if (!hasAmount) return;
    const pricePlanks = amountToPlanck(enteredAmount, PUSD_DECIMALS);
    setCart((prev) => [
      ...prev,
      {
        id: `custom-${customSeq.current++}`,
        name: "Custom Amount",
        pricePlanks,
        quantity: 1,
        isCustom: true,
      },
    ]);
    setAmountDigits("");
    setActiveTab("items");
  };

  const changeCartQuantity = (id: string, delta: number) => {
    setCart((prev) => {
      const next = prev
        .map((l) => (l.id === id ? { ...l, quantity: l.quantity + delta } : l))
        .filter((l) => l.quantity > 0);
      if (next.length === 0) setBasketOpen(false);
      return next;
    });
  };

  const clearCart = () => {
    setCart([]);
    setClearCartConfirm(false);
    setBasketOpen(false);
  };

  // Arm the payment QR for `amountDecimal`. Nothing on-chain happens yet. The
  // amber "Generating Payment" banner covers the connectivity pre-flight
  // (isGenerating) and the QR value computation. Takes the amount explicitly
  // (rather than reading `enteredAmount`) because the basket path sets the
  // keypad digits in the same tick it calls this.
  const startPayment = async (amountDecimal: string) => {
    if (!account) return;
    const seq = ++paymentSeq.current;

    setConnectivityError(null);
    setIsGenerating(true);
    setChargingAmount(amountDecimal);
    setTerminalState("qr");

    // A sale the host's storage cannot keep must not be taken: neither its
    // pending claim nor its record would survive. Look again first, the way
    // a sale would use it — the storage may have room by now.
    const backToKeypad = (message: string) => {
      setIsGenerating(false);
      setTerminalState("input");
      // Items mode got here with keypad digits derived from the basket — drop
      // them so the Amount tab comes back clean; the basket itself is
      // untouched and re-chargeable.
      if (itemsMode && cart.length > 0) setAmountDigits("");
      // An amount from the URL goes on the keypad, so Charge can try again.
      else if (presetOrigin.current === amountDecimal) {
        const digits = (amountToPlanck(amountDecimal, PUSD_DECIMALS) / 10n ** BigInt(PUSD_DECIMALS - 2)).toString();
        presetRetryDigits.current = digits;
        setAmountDigits(digits);
        setActiveTab("amount");
      }
      setConnectivityError(message);
    };

    if (!getSaleStorageHealth().ok) {
      const health = await probeStorage();
      // Cancelled, or charged again, while the probe ran.
      if (seq !== paymentSeq.current) return;
      if (!health.ok) {
        backToKeypad(describeStorageFailure(health.kind));
        return;
      }
    }

    // Don't hand the customer a QR we can't settle — confirm the chain is
    // reachable right now before showing it.
    const unreachable = await connectivity.check();
    // Cancelled, or charged again, while the probe ran.
    if (seq !== paymentSeq.current) return;
    if (unreachable) {
      backToKeypad(unreachableCopy(unreachable, true));
      return;
    }

    setFinalAmount(amountDecimal);
    setIsGenerating(false);
  };

  // Basket → QR: the cart total becomes the keypad amount (cents) so the
  // whole downstream flow (QR screen, cheque amount check) is untouched,
  // and the lines are stashed for the itemized receipt.
  const handleChargeCart = () => {
    if (!account || cartCount === 0 || cartOverCoinLimit) return;
    const cents = (cartTotalPlanks / 10n ** BigInt(PUSD_DECIMALS - 2)).toString();
    setAmountDigits(cents);
    setPendingItems(
      cart.map((line) => ({
        name: line.name,
        pricePlanks: line.pricePlanks.toString(),
        quantity: line.quantity,
      })),
    );
    setBasketOpen(false);
    // The basket's own lines were just set.
    forgetPresetSale(true);
    void startPayment(centsToDecimal(cents));
  };

  // A sale other than the one the URL handed over: drop that sale's tip and
  // item lines, so they do not land on this one's receipt.
  const forgetPresetSale = (keepItems: boolean) => {
    if (presetOrigin.current == null) return;
    presetOrigin.current = null;
    presetRetryDigits.current = null;
    setTipPlanck(null);
    if (!keepItems) setPendingItems([]);
  };

  // Keypad → QR: just amount validation, then straight to the payment screen.
  const handleCharge = () => {
    if (!hasAmount || amountOverCoinLimit) return;
    // The URL's sale again, after a failed pre-flight: charge its exact amount.
    if (presetOrigin.current != null && presetRetryDigits.current === amountDigits) {
      void startPayment(presetOrigin.current);
      return;
    }
    forgetPresetSale(false);
    void startPayment(enteredAmount);
  };

  const saveSaleAgain = async () => {
    if (savingAgain) return;
    setSavingAgain(true);
    try {
      await probeStorage();
      await saveUnsavedSales();
    } finally {
      setSavingAgain(false);
    }
  };

  // A storage refusal on the keypad goes away once the storage recovers.
  const keypadError =
    connectivityError && storageHealth.ok && isStorageFailureCopy(connectivityError) ? null : connectivityError;

  // An amount from the URL is charged once the account is there.
  useEffect(() => {
    if (!presetAmount || !account) return;
    setPresetAmount(null);
    void startPayment(presetAmount);
    // startPayment is recreated every render; the preset is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetAmount, account]);

  const handleReset = () => {
    // Whatever pre-flight is still out belongs to this sale.
    paymentSeq.current++;
    setIsGenerating(false);
    setPresetAmount(null);
    setChargingAmount(null);
    presetOrigin.current = null;
    presetRetryDigits.current = null;
    // If a sale was still in progress (no payment yet), tracking treats
    // this as the merchant abandoning — silent no-op if already completed.
    journeyTracker.abandon("terminal-payment");
    setAmountDigits("");
    setNote("");
    setNoteOpen(false);
    setFinalAmount("");
    setPaymentReceived(null);
    setPaymentReceivedAt(null);
    setCoinsShortfall(null);
    setSaleId(null);
    setSvgReceipt(null);
    setShowCancelModal(false);
    setPrintMessage(null);
    setPendingItems([]);
    setCart([]);
    setBasketOpen(false);
    setClearCartConfirm(false);
    setItemSearch("");
    setActiveTab("items");
    clearPendingSale();
    if (searchParams.get("source") === "items") {
      // Sale came from the items menu — return there. `replace` (not `push`)
      // so the back button doesn't bounce into a stale sale screen.
      router.replace("/items");
    } else {
      // Direct checkout: back to a fresh keypad for the next sale.
      setTerminalState("input");
    }
  };

  const handleCancelTransaction = () => {
    setShowCancelModal(false);
    // Logged before the reset ends the sale, so the claim's own last lines
    // (see useCoinagePayment) read as the merchant's doing, not a crash.
    breadcrumb("terminal", "merchant cancelled the sale", {
      paymentId: coinage.paymentId,
      status: coinage.status,
      claimStage: coinage.claimStage,
      claimStalled: coinage.claimStalled,
    });
    handleReset();
  };

  const handleDownloadReceipt = async () => {
    if (!paymentReceived || !account) return;

    const receiptItems: ReceiptItem[] = pendingItems.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      unitPrice: formatAmountFromPlanck(line.pricePlanks, PUSD_DECIMALS),
    }));

    if (!receivingAddress) return;
    await downloadPdfReceipt({
      amount: formatAmountFromPlanck(paymentReceived.amount, PUSD_DECIMALS),
      asset: getAssetSymbol(),
      merchantAddress: normalizeToAssetHubAddress(receivingAddress),
      customerAddress: paymentReceived.from === "anonymous"
        ? "anonymous"
        : normalizeToAssetHubAddress(paymentReceived.from),
      transactionId: paymentReceived.blockHash,
      blockNumber: paymentReceived.blockNumber,
      blockHash: paymentReceived.blockHash,
      assetId: ASSET_ID_STR,
      saleId: paymentReceived.saleId,
      timestamp: paymentReceivedAt ?? undefined,
      items: receiptItems.length > 0 ? receiptItems : undefined,
      subtotal: subtotalDecimal,
      tip: tipDecimal,
      note: note.trim() || undefined,
    });
  };

  const handlePrintReceipt = async () => {
    if (!paymentReceived || !receivingAddress || isPrintingReceipt) return;

    const receiptItems: ReceiptItem[] = pendingItems.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      unitPrice: formatAmountFromPlanck(line.pricePlanks, PUSD_DECIMALS),
    }));

    setIsPrintingReceipt(true);
    setPrintMessage(null);
    try {
      const receiptData = {
        amount: formatAmountFromPlanck(paymentReceived.amount, PUSD_DECIMALS),
        asset: getAssetSymbol(),
        merchant: normalizeToAssetHubAddress(receivingAddress),
        business: businessProfile,
        merchantAddress: normalizeToAssetHubAddress(receivingAddress),
        customerAddress: paymentReceived.from === "anonymous"
          ? "anonymous"
          : normalizeToAssetHubAddress(paymentReceived.from),
        transactionId: paymentReceived.blockHash,
        blockNumber: paymentReceived.blockNumber,
        blockHash: paymentReceived.blockHash,
        assetId: ASSET_ID_STR,
        saleId: paymentReceived.saleId,
        terminalId: terminalId ?? undefined,
        merchantId: adminPayload?.merchantId,
        timestamp: paymentReceivedAt ?? undefined,
        items: receiptItems.length > 0 ? receiptItems : undefined,
        subtotal: subtotalDecimal,
        tip: tipDecimal,
        note: note.trim() || undefined,
      };
      await printHostDocument(
        buildCustomerReceiptPrintDocument(receiptData, buildReceiptQrValue(receiptData)),
      );
      setPrintMessage({ tone: "success", text: "Sent to printer." });
    } catch (err) {
      console.error("[Printer] Failed to print receipt:", err);
      setPrintMessage({ tone: "error", text: "Printing failed. Check the printer and try again." });
    } finally {
      setIsPrintingReceipt(false);
    }
  };


  if (!account) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex-1 flex flex-col max-w-md mx-auto w-full">
          <main className="flex-1 flex flex-col items-center justify-center px-6 py-12">
            <div className="text-center space-y-3 w-full">
              <h1 className="text-heading-l text-fg-primary">Welcome</h1>
              <HostConnectionHint size="body" />
            </div>
          </main>
        </div>
      </div>
    );
  }

  // Input State, items mode — the item grid is the entry screen (default
  // tab), the keypad lives one tap away as "Amount" and feeds the basket as
  // Custom Amount lines. Charging hands the basket total to the same QR flow
  // the keypad uses.
  if (terminalState === "input" && itemsMode) {
    const query = itemSearch.trim().toLowerCase();
    const filteredItems = query
      ? checkoutItems.items.filter((i) => i.name.toLowerCase().includes(query))
      : checkoutItems.items;
    const qtyInCart = (id: string) =>
      cart.find((line) => line.id === id)?.quantity ?? 0;

    // Optional receipt note, same inline control as the plain keypad screen;
    // lives in the basket, right above Charge.
    const noteField = (
      <NoteField
        value={note}
        onChange={setNote}
        open={noteOpen}
        onOpenChange={setNoteOpen}
      />
    );

    // Error tint (bg-action-error) + error text: quiet enough to sit under the
    // keypad the whole time the terminal is offline.
    const connectivityWarning = (!connectivity.isOnline || keypadError) && (
      <div
        data-testid="terminal-connectivity-warning"
        className="rounded-nested bg-action-error px-4 py-3 text-center mt-3"
      >
        <p className="text-label-m text-fg-error">
          {keypadError ?? unreachableCopy(connectivity.unreachableReason, false)}
        </p>
      </div>
    );

    // Bottom dock, shared by both tabs and the basket: basket button with the
    // count badge + the main action. On the Amount tab a typed amount turns
    // the action into "Add to basket"; everywhere else it charges the basket.
    // Charge is the view's one main action, so it takes the pill; "Add" is
    // its alternative in the same slot and keeps the shape at secondary.
    const dock = (
      <>
      {cartOverCoinLimit && (
        <p data-testid="amount-limit" className="text-body-m text-fg-error text-center mt-2">
          Coin payments go up to {MAX_AMOUNT.toLocaleString("en-US")} {symbol}. Remove items to charge.
        </p>
      )}
      <div className="flex items-center gap-3 mt-4">
        <button
          data-testid="cart-button"
          onClick={() => cartCount > 0 && setBasketOpen(true)}
          aria-label="Open basket"
          className="relative size-14 shrink-0 rounded-full bg-action-secondary text-fg-primary hover:bg-action-secondary-hover flex items-center justify-center transition-colors"
        >
          <ShoppingCart className="size-6" aria-hidden />
          {cartCount > 0 && (
            <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-action-primary text-fg-primary-inverted text-label-s flex items-center justify-center">
              {cartCount}
            </span>
          )}
        </button>
        {!basketOpen && activeTab === "amount" && hasAmount ? (
          <Button
            variant="secondary"
            data-testid="items-add-custom"
            onClick={addCustomAmount}
            className="flex-1 h-auto rounded-full px-6 py-3.5 text-label-l"
          >
            Add {enteredAmount} {symbol}
          </Button>
        ) : (
          <Button
            data-testid="items-charge"
            onClick={handleChargeCart}
            disabled={cartCount === 0 || cartOverCoinLimit}
            className="flex-1 h-auto rounded-full px-6 py-3.5 text-label-l font-semibold disabled:bg-action-disabled disabled:text-fg-disabled disabled:opacity-100"
          >
            Charge {cartTotalDecimal} {symbol}
          </Button>
        )}
      </div>
      </>
    );

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 min-h-0 flex flex-col max-w-md mx-auto w-full">
          {basketOpen ? (
            /* ——— Basket ——— */
            <>
              <header className="flex items-center justify-between px-4 py-4 shrink-0">
                <button
                  onClick={() => setBasketOpen(false)}
                  className="p-2 rounded-full text-fg-primary hover:bg-action-tertiary-hover transition-colors"
                  aria-label="Close basket"
                >
                  <ChevronDown className="size-6" />
                </button>
                <Button
                  variant="secondary"
                  onClick={() => setClearCartConfirm(true)}
                  className="text-label-m"
                >
                  Clear cart
                </Button>
              </header>

              <main className="flex-1 min-h-0 overflow-y-auto px-6 pb-4 flex flex-col">
                {/* Rows of paired values: one style per row, the value ranked
                    by its mono face and fg step — never by size or weight. */}
                <div className="flex justify-between items-baseline py-3 border-b shrink-0">
                  <span className="text-body-l text-fg-secondary">Total</span>
                  <span className="text-body-l font-mono text-fg-primary">
                    {cartTotalDecimal} {symbol}
                  </span>
                </div>

                {cart.map((line) => (
                  <div
                    key={line.id}
                    className="flex items-start justify-between gap-3 py-4 border-b"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <span className="size-6 rounded-full bg-action-primary text-fg-primary-inverted text-label-s flex items-center justify-center shrink-0 mt-0.5">
                        {line.quantity}
                      </span>
                      <div className="min-w-0">
                        <p className="text-label-l text-fg-primary break-words">{line.name}</p>
                        {line.quantity > 1 && (
                          <p className="text-body-m font-mono text-fg-tertiary mt-0.5">
                            {tilePrice(line.pricePlanks)} {symbol}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-2 shrink-0">
                      <span className="text-label-l font-mono text-fg-primary">
                        {formatAmountFromPlanck(
                          (line.pricePlanks * BigInt(line.quantity)).toString(),
                          PUSD_DECIMALS,
                        )}{" "}
                        {symbol}
                      </span>
                      <div className="flex gap-2">
                        <button
                          onClick={() => changeCartQuantity(line.id, 1)}
                          aria-label={`Add one ${line.name}`}
                          className="size-9 rounded-full bg-action-tertiary text-fg-primary hover:bg-action-tertiary-hover flex items-center justify-center transition-colors"
                        >
                          <Plus className="size-4" />
                        </button>
                        <button
                          onClick={() => changeCartQuantity(line.id, -1)}
                          aria-label={`Remove one ${line.name}`}
                          className="size-9 rounded-full bg-action-tertiary text-fg-primary hover:bg-action-tertiary-hover flex items-center justify-center transition-colors"
                        >
                          <Minus className="size-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}

                <div className="flex-1" />
                <div className="pt-4">{noteField}</div>
                {dock}
              </main>
            </>
          ) : (
            <>
              {/* Amount | Items tabs — Items is the default. Fixed h-20 so the
                  header matches ScreenHeader's height on the other tabs. */}
              <header className="px-6 h-20 flex items-center gap-4 shrink-0">
                <button
                  onClick={() => setActiveTab("amount")}
                  aria-current={activeTab === "amount" ? "page" : undefined}
                  className={`text-display-l transition-colors ${
                    activeTab === "amount"
                      ? "text-fg-primary"
                      : "text-fg-tertiary hover:text-fg-secondary-hover"
                  }`}
                >
                  Amount
                </button>
                <button
                  onClick={() => setActiveTab("items")}
                  aria-current={activeTab === "items" ? "page" : undefined}
                  className={`text-display-l transition-colors ${
                    activeTab === "items"
                      ? "text-fg-primary"
                      : "text-fg-tertiary hover:text-fg-secondary-hover"
                  }`}
                >
                  Items
                </button>
              </header>

              {activeTab === "items" ? (
                /* ——— Item grid ——— */
                <main className="flex-1 min-h-0 flex flex-col px-6 pb-4">
                  <h2 className="text-heading-l text-fg-primary mb-3 shrink-0">
                    All Items
                  </h2>
                  <div className="relative shrink-0 mb-2">
                    <Search
                      className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-fg-tertiary"
                      aria-hidden
                    />
                    <Input
                      value={itemSearch}
                      onChange={(e) => setItemSearch(e.target.value)}
                      placeholder="Search items"
                      aria-label="Search items"
                      className="h-11 rounded-full pl-10"
                    />
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto pt-3 -mx-1 px-1">
                    {checkoutItems.items.length === 0 ? (
                      <p className="text-body-m text-fg-tertiary text-center py-10">
                        No items yet — add them in{" "}
                        <Link
                          href="/settings/items"
                          className="text-fg-link hover:text-fg-link-hover underline transition-colors"
                        >
                          Settings → Show Items in Checkout
                        </Link>
                        , or use the Amount tab.
                      </p>
                    ) : filteredItems.length === 0 ? (
                      <p className="text-body-m text-fg-tertiary text-center py-10">
                        No items match your search.
                      </p>
                    ) : (
                      <div className="grid grid-cols-3 gap-2.5">
                        {filteredItems.map((item) => {
                          const qty = qtyInCart(item.id);
                          return (
                            /* A tile is a button (tap adds to the basket), so it
                               wears the quiet action surface — no outline. */
                            <button
                              key={item.id}
                              onClick={() => addCatalogItem(item)}
                              className="relative rounded-nested bg-action-tertiary hover:bg-action-tertiary-hover active:bg-action-active p-3 min-h-26 flex flex-col justify-between items-start text-left transition active:scale-95"
                            >
                              {qty > 0 && (
                                <span className="absolute -top-2 -left-2 size-6 rounded-full bg-action-primary text-fg-primary-inverted text-label-s flex items-center justify-center">
                                  {qty}
                                </span>
                              )}
                              <span className="text-label-m text-fg-primary break-words">
                                {item.name}
                              </span>
                              <span className="text-body-s font-mono text-fg-secondary mt-3">
                                {tilePrice(amountToPlanck(item.price, PUSD_DECIMALS))} {symbol}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {connectivityWarning}
                  {dock}
                </main>
              ) : (
                /* ——— Amount tab — same keypad, adds to the basket ——— */
                <main className="flex-1 min-h-0 flex flex-col px-6 pb-4 overflow-y-auto">
                  <div className="mb-6">
                    <AmountHero
                      label="Enter Custom Amount"
                      value={enteredAmount}
                      symbol={symbol}
                      testId="amount-display"
                    />
                  </div>

                  <div className="flex-1 flex flex-col justify-end">
                    <KeypadGrid onDigit={pressDigit} onBackspace={backspaceDigit} />
                    {connectivityWarning}
                    {dock}
                  </div>
                </main>
              )}
            </>
          )}
        </div>

        {/* Clear-cart confirmation sheet. NOTE: the design system bans
            "are you sure?" confirmations in favour of act-then-undo; this one
            is only restyled here and is flagged for that redesign. */}
        {clearCartConfirm && (
          <div
            className="fixed inset-0 z-50 bg-surface-overlay flex items-end justify-center px-3 pb-3"
            onClick={() => setClearCartConfirm(false)}
          >
            <div
              className="w-full max-w-md bg-surface-container rounded-container shadow-3 p-6"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="text-heading-l text-fg-primary text-center mb-6">
                All {cartCount} item{cartCount === 1 ? "" : "s"} will be removed.
                <br />
                This can&apos;t be undone
              </p>
              <div className="flex gap-3">
                <Button
                  variant="secondary"
                  onClick={() => setClearCartConfirm(false)}
                  className="flex-1 h-auto py-3.5 text-label-m"
                >
                  Keep cart
                </Button>
                <Button
                  variant="destructive"
                  onClick={clearCart}
                  className="flex-1 h-auto py-3.5 text-label-m text-fg-static-white"
                >
                  Clear all
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Input State — POS keypad (digits fill cents from the right). Header and
  // amount block are the same components Home uses, so switching tabs
  // doesn't move the figure.
  if (terminalState === "input") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex-1 flex flex-col max-w-md mx-auto w-full">
          <ScreenHeader title="Amount" testId="terminal-header" />

          {/* Main Content */}
          <main className="flex-1 flex flex-col px-6 pb-4">
            <AmountHero
              label="Enter Payment Amount"
              value={enteredAmount}
              symbol={symbol}
              testId="amount-display"
            />

            {/* Optional receipt note — a quiet "Add note" link until tapped,
                then an inline field. No separate screen for it. */}
            <div className="mt-4">
              <NoteField
                value={note}
                onChange={setNote}
                open={noteOpen}
                onOpenChange={setNoteOpen}
              />
            </div>

            {/* Keypad */}
            <div className="flex-1 flex flex-col justify-end space-y-3 mb-4 mt-6">
              <KeypadGrid onDigit={pressDigit} onBackspace={backspaceDigit} />

              {/* Connectivity warning — periodic offline status or a blocked attempt */}
              {(!connectivity.isOnline || keypadError) && (
                <div
                  data-testid="terminal-connectivity-warning"
                  className="rounded-nested bg-action-error px-4 py-3 text-center mt-2"
                >
                  <p className="text-label-m text-fg-error">
                    {keypadError ??
                      unreachableCopy(connectivity.unreachableReason, false)}
                  </p>
                </div>
              )}

              {amountOverCoinLimit && (
                <p data-testid="amount-limit" className="text-body-m text-fg-error text-center mt-2">
                  Coin payments go up to {MAX_AMOUNT.toLocaleString("en-US")} {symbol}.
                </p>
              )}

              {/* Charge — the view's one main action: the primary pill, full
                  width because it is the bottom-anchored commitment of the
                  screen. Disabled state is the surface, not a fade. */}
              <Button
                data-testid="btn-charge"
                onClick={handleCharge}
                disabled={!hasAmount || amountOverCoinLimit}
                className="w-full h-auto rounded-full px-6 py-3.5 text-label-l font-semibold mt-4 disabled:bg-action-disabled disabled:text-fg-disabled disabled:opacity-100"
              >
                Charge {enteredAmount} {symbol}
              </Button>
            </div>
          </main>
        </div>
      </div>
    );
  }

  // QR Code State - Waiting for payment
  if (terminalState === "qr") {
    // The first sign a payment is on its way is the cheque landing on our
    // statement-store topic (status flips to "claiming", then "paid" once the
    // host claim goes through). Until then we just show the QR. At that
    // moment we hide the QR and spin, so the merchant sees the payment is
    // arriving.
    const paymentIncoming = coinage.status === "claiming" || coinage.status === "paid";
    // The host could not finish claiming the cheque's coins (see
    // lib/payments/coinage/claim.ts). The customer has already paid, so the
    // QR must not come back; the merchant retries the claim or cancels.
    const claimFailed = coinage.status === "error";
    // Not while a claim is getting somewhere. While every claim has waited
    // for its coins too long, the cheque may not have been the customer's,
    // and the merchant may give up on the sale: its claims stay in the
    // pending claim, so one that lands after all is still recorded.
    const canCancelTransaction =
      !paymentReceived &&
      coinage.status !== "paid" &&
      (coinage.status !== "claiming" || coinage.claimStalled);
    // Warning fill while the QR is being armed (connectivity pre-flight or
    // deeplink still computing); the inverted container surface once it's
    // scannable. There is no informational status token — the old brand-blue
    // "waiting" banner is reported as a gap.
    const generating = isGenerating || (!displayQrValue && !claimFailed);
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 min-h-0 flex flex-col max-w-md mx-auto w-full">
          {/* Status banner — the colored card doubles as the screen header
              and takes the top ~2/5 of the screen, per the design. The host
              already shows a close button; "Cancel Transaction" below covers
              the same intent. Status fills are theme-invariant, so the text on
              the warning fill is static white; the inverted surface takes the
              inverted fg. */}
          <div
            className={`basis-[30%] grow-0 shrink-0 px-6 pb-8 flex flex-col items-center justify-center gap-3 transition-colors ${
              generating || claimFailed
                ? "bg-status-warning text-fg-static-white"
                : "bg-surface-container-inverted text-fg-primary-inverted"
            }`}
          >
            {generating ? (
              <Hourglass className="size-6" aria-hidden />
            ) : claimFailed ? (
              <TriangleAlert className="size-6" aria-hidden />
            ) : (
              <Radio className="size-6" aria-hidden />
            )}
            <h2 data-testid="waiting-text" className="text-display-l text-center">
              {generating
                ? "Generating Payment"
                : claimFailed
                  ? "Claim didn't finish"
                  : paymentIncoming
                  ? "Payment incoming…"
                  : FEATURES.nfcTapToPay
                    ? "Scan QR or tap NFC to pay"
                    : "Scan QR to pay"}
            </h2>
          </div>

          {/* Details card — slightly lighter panel whose rounded top overlaps
              the colored banner, per the design's two-tone layout. */}
          <main className="flex-1 min-h-0 overflow-y-auto px-6 flex flex-col bg-surface-container rounded-t-container -mt-6">
            <div className="w-full pt-4 shrink-0">
              <p className="text-body-m text-fg-secondary mb-0.5">Receiving Amount</p>
              <div className="flex items-baseline justify-between gap-4">
                <span
                  data-testid="qr-amount"
                  className="text-display-l font-mono text-fg-primary break-all"
                >
                  {finalAmount || chargingAmount || presetAmount || enteredAmount}
                </span>
                <span className="text-label-l text-fg-secondary shrink-0">{symbol}</span>
              </div>
            </div>

            {/* QR sits centered in the remaining space; Cancel is pinned to
                the bottom — matches the design's lower QR placement. */}
            <div className="flex-1 flex flex-col items-center justify-center w-full py-2">
              {/* QR Code — a nested-surface placeholder while generating (or
                  once a payment starts arriving). The QR paints its own white
                  quiet zone (marginSize) so it scans on every theme without
                  the card needing a white fill. */}
              <div
                data-testid="qr-code"
                // The value the QR encodes, for tests that play the payer.
                data-qr-value={qrOnScreen ? displayQrValue || undefined : undefined}
                className="rounded-container overflow-hidden bg-surface-nested"
              >
                {qrOnScreen && displayQrValue ? (
                  <QRCodeSVG value={displayQrValue} size={272} level="H" marginSize={2} />
                ) : paymentIncoming ? (
                  <div className="size-68 flex items-center justify-center">
                    <Loader2 className="size-6 animate-spin text-fg-secondary" />
                  </div>
                ) : claimFailed ? (
                  <div className="size-68 flex items-center justify-center">
                    <TriangleAlert className="size-6 text-fg-warning" aria-hidden />
                  </div>
                ) : (
                  <div className="size-68 flex items-center justify-center">
                    <Loader2 className="size-6 animate-spin text-fg-secondary" />
                  </div>
                )}
              </div>

              {/* Claim progress / failure — plain words; the raw host reason is
                  in the console and telemetry */}
              {coinage.status === "claiming" && (
                <p data-testid="coins-claiming" className="text-body-m text-fg-secondary mt-4 text-center max-w-xs">
                  {coinage.claimStage === "detecting"
                    ? "Waiting for the coins to reach the chain"
                    : coinage.claimStage === "claiming"
                      ? "Moving the coins into your balance"
                      : "Handing the payment to the Polkadot app"}
                  {coinage.claimRetries > 0 ? ` · retry ${coinage.claimRetries}` : ""}
                  . This can take a minute.
                </p>
              )}
              {coinage.claimStalled && (
                <p data-testid="coins-claim-stalled" className="text-body-m text-fg-secondary mt-2 text-center max-w-xs">
                  No coins have arrived yet. If the customer hasn&apos;t paid, you can cancel and charge again.
                </p>
              )}
              {claimFailed && coinage.error && (
                <p data-testid="coins-claim-error" className="text-body-m text-fg-error mt-4 text-center max-w-xs">
                  {coinage.error}
                </p>
              )}
            </div>

            {/* Cancel pinned to the bottom; error-coloured label while still
                generating. A secondary button — the screen's main action is
                the customer's scan, not this. */}
            {(claimFailed || canCancelTransaction) && (
              <div className="shrink-0 pb-5 flex flex-col gap-2">
                {/* After a failed claim the retry is the screen's main action;
                    Cancel stays beneath it as the quieter alternative. */}
                {claimFailed && coinage.canRetry && (
                  <Button
                    data-testid="btn-retry-claim"
                    onClick={coinage.retryClaim}
                    className="w-full h-auto rounded-full px-6 py-3.5 text-label-l font-semibold"
                  >
                    Retry claim
                  </Button>
                )}

                {canCancelTransaction && (
                  <Button
                    variant="secondary"
                    data-testid="btn-cancel-transaction"
                    onClick={() => setShowCancelModal(true)}
                    className={`w-full h-auto py-3.5 text-label-m ${generating ? "text-fg-error" : ""}`}
                  >
                    Cancel Transaction
                  </Button>
                )}
              </div>
            )}
          </main>
        </div>

        {/* Cancel Modal. NOTE: the design system bans "are you sure?"
            confirmations in favour of act-then-undo; this one is only
            restyled here and is flagged for that redesign. */}
        {showCancelModal && (
          <div className="fixed inset-0 bg-surface-overlay flex items-center justify-center z-50 px-6">
            <div data-testid="cancel-modal" className="bg-surface-container rounded-container shadow-3 w-full max-w-sm p-6">
              <p className="text-heading-l text-fg-primary text-center mb-6">
                Do you want to cancel
                <br />
                this transaction?
              </p>

              <div className="flex gap-3">
                <Button
                  variant="secondary"
                  data-testid="btn-cancel-modal-close"
                  onClick={() => setShowCancelModal(false)}
                  className="flex-1 h-auto py-3.5 text-label-m"
                >
                  Close
                </Button>
                <Button
                  variant="destructive"
                  data-testid="btn-cancel-modal-confirm"
                  onClick={handleCancelTransaction}
                  className="flex-1 h-auto py-3.5 text-label-m text-fg-static-white"
                >
                  Cancel
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Payment Completed State
  if (terminalState === "completed") {
    const now = new Date();
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 min-h-0 flex flex-col max-w-md mx-auto w-full">
          {/* Success zone — same top ~2/5 of the screen as the QR banner. A
              success-coloured disc bursts out of the check badge until the
              whole zone is filled (see .success-burst in globals.css);
              overflow-hidden clips the disc to this zone, the details card
              below keeps its container surface. */}
          {/* A partial claim is not a success: the same burst in the warning
              fill, an alert badge and its own title, so nobody at the till
              mistakes it for a paid sale. */}
          <div className="relative overflow-hidden basis-[40%] grow-0 shrink-0 flex flex-col">
            <div
              aria-hidden
              className={`success-burst absolute left-1/2 top-1/2 size-[1200px] rounded-full pointer-events-none ${
                coinsShortfall ? "bg-status-warning" : "bg-status-success"
              }`}
            />

            <div className="relative flex-1 flex flex-col">
              {/* Header */}
              <header className="flex items-center px-4 py-4 shrink-0">
                <button
                  onClick={handleReset}
                  className="p-2 rounded-full text-fg-primary hover:bg-action-tertiary-hover transition-colors"
                  aria-label="New sale"
                >
                  <ArrowLeft className="size-6" />
                </button>
              </header>

              <div className="flex-1 flex flex-col items-center justify-center pb-8">
                {coinsShortfall ? (
                  <div className="warning-badge size-16 rounded-full bg-status-warning text-fg-static-white flex items-center justify-center mb-4">
                    <TriangleAlert className="size-6" strokeWidth={3} />
                  </div>
                ) : (
                  <div className="success-badge size-16 rounded-full bg-status-success text-fg-static-white flex items-center justify-center mb-4">
                    <Check className="size-6" strokeWidth={3} />
                  </div>
                )}
                <h2 data-testid="payment-completed" className="text-display-l text-fg-primary">
                  {coinsShortfall ? "Partial payment" : "Payment received"}
                </h2>
              </div>
            </div>
          </div>

          {/* Details card — container surface whose rounded top overlaps the
              success zone (page surface, then success fill once the burst
              lands) */}
          <main className="flex-1 min-h-0 overflow-y-auto flex flex-col px-6 pb-6 pt-8 bg-surface-container rounded-t-container -mt-6 relative">

            {/* No finality indicator here — best-block is the merchant-side
                terminal state. The host's last word on the claim is stamped
                on the sale record asynchronously by
                lib/payments/coinage/topup-watcher.ts and surfaced in /history. */}

            {/* Amount + order line */}
            <div className="flex items-baseline justify-between gap-4 mb-2">
              <span data-testid="completed-amount" className="text-display-xl font-mono text-fg-primary break-all">
                {/* What arrived: on a partial claim that is the credited part
                    (the shortfall line below names the requested amount). */}
                {coinsShortfall?.credited ?? finalAmount}
              </span>
              <span className="text-label-l text-fg-secondary shrink-0">{symbol}</span>
            </div>
            <p className="text-body-m text-fg-secondary mb-6">
              Order <span data-testid="sale-id" className="font-mono">#{saleId?.slice(-4) || "----"}</span>
              {" · "}
              {now.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
              {" · "}
              {now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}
            </p>
            {coinsShortfall && (
              <p data-testid="coins-shortfall" className="text-body-m text-fg-warning -mt-4 mb-6">
                Not paid in full: {coinsShortfall.missing} {symbol} is missing. Only{" "}
                {coinsShortfall.credited} of {coinsShortfall.requested} {symbol} arrived.
              </p>
            )}
            {saleId && unsavedSales.some((s) => s.paymentId === saleId) && (
              <div
                data-testid="sale-not-saved"
                role="alert"
                className="rounded-nested bg-action-error px-4 py-3 mb-6 flex flex-col gap-2"
              >
                <p className="text-label-m text-fg-error">
                  The payment arrived, but this sale couldn&apos;t be saved in the Polkadot app. It won&apos;t
                  show in History or reports until it is.
                </p>
                <Button
                  variant="secondary"
                  data-testid="btn-save-sale-again"
                  disabled={savingAgain}
                  onClick={() => void saveSaleAgain()}
                  className="self-start h-auto py-2 px-4 text-label-m"
                >
                  {savingAgain ? "Saving…" : "Save again"}
                </Button>
              </div>
            )}

            {/* Receipt note typed on the amount screen */}
            {note.trim() && (
              <div className="flex items-center gap-3 py-3 text-fg-primary">
                <StickyNote className="size-5 text-fg-secondary shrink-0" aria-hidden />
                <span className="text-body-m">{note.trim()}</span>
              </div>
            )}

            <div className="flex-1" />

            {/* Secondary actions — a list of rows on the container surface, so
                the row owns the hover (selection token) and the destructive
                one stays quiet at rest. Refunds are parked behind
                FEATURES.refunds for R1. */}
            <div className="mb-4 -mx-2">
              <button
                onClick={() => setTerminalState("receipt")}
                className="w-full flex items-center gap-3 px-2 py-3 rounded-medium text-label-l text-fg-primary hover:bg-selection-container-hover transition-colors"
              >
                <ReceiptText className="size-5" aria-hidden />
                <span>Review Receipt</span>
              </button>
              {printerAvailable && (
                <button
                  onClick={handlePrintReceipt}
                  disabled={isPrintingReceipt}
                  className="w-full flex items-center gap-3 px-2 py-3 rounded-medium text-label-l text-fg-primary hover:bg-selection-container-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                >
                  {isPrintingReceipt ? (
                    <Loader2 className="size-5 animate-spin" aria-hidden />
                  ) : (
                    <Printer className="size-5" aria-hidden />
                  )}
                  <span>Print Receipt</span>
                </button>
              )}
              {FEATURES.refunds && (
              <button
                onClick={() =>
                  setPrintMessage({ tone: "error", text: "Refunds aren't available yet." })
                }
                className="w-full flex items-center gap-3 px-2 py-3 rounded-medium text-label-l text-fg-error hover:bg-action-error transition-colors"
              >
                <Undo2 className="size-5" aria-hidden />
                <span>Refund</span>
              </button>
              )}
            </div>

            {/* Feedback line. Success has no tint token — the nested surface
                carries success-coloured text; error takes the error tint. */}
            {printMessage && (
              <div className={`rounded-nested px-3 py-2 text-body-s mb-4 ${
                printMessage.tone === "success"
                  ? "bg-surface-nested text-fg-success"
                  : "bg-action-error text-fg-error"
              }`}>
                {printMessage.text}
              </div>
            )}

            {/* Done (the view's main action, pill) + share-QR (a circular icon
                button, exempt from the pill count) */}
            <div className="flex gap-3">
              <Button
                data-testid="btn-done"
                onClick={handleReset}
                className="flex-1 h-auto rounded-full px-6 py-3.5 text-label-l font-semibold"
              >
                Done
              </Button>
              <Button
                variant="secondary"
                onClick={() => setTerminalState("share")}
                aria-label="Share receipt QR"
                className="size-14 rounded-full p-0"
              >
                <QrCode className="size-6" />
              </Button>
            </div>
          </main>
        </div>
      </div>
    );
  }

  // Share Receipt State
  if (terminalState === "share") {
    // The shared QR carries the exact same self-contained receipt envelope
    // that's printed on the receipt — scanning it rebuilds the full receipt
    // offline (no `/receipt/<id>` round-trip). Built from the same data the
    // completed screen used to render the receipt, so the two QRs are identical.
    const shareReceiptItems: ReceiptItem[] = pendingItems.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      unitPrice: formatAmountFromPlanck(line.pricePlanks, PUSD_DECIMALS),
    }));
    const shareQrValue = paymentReceived && receivingAddress
      ? buildReceiptQrValue({
          amount: formatAmountFromPlanck(paymentReceived.amount, PUSD_DECIMALS),
          asset: getAssetSymbol(),
          merchantAddress: normalizeToAssetHubAddress(receivingAddress),
          customerAddress: paymentReceived.from === "anonymous"
            ? "anonymous"
            : normalizeToAssetHubAddress(paymentReceived.from),
          transactionId: paymentReceived.blockHash,
          blockNumber: paymentReceived.blockNumber,
          blockHash: paymentReceived.blockHash,
          assetId: ASSET_ID_STR,
          saleId: paymentReceived.saleId,
          timestamp: paymentReceivedAt ?? undefined,
          items: shareReceiptItems.length > 0 ? shareReceiptItems : undefined,
          subtotal: subtotalDecimal,
          tip: tipDecimal,
        })
      : "";
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex-1 flex flex-col max-w-md mx-auto w-full">
          {/* Header */}
          <header className="flex items-center justify-between px-4 py-4">
            <button
              onClick={() => setTerminalState("completed")}
              className="p-2 rounded-full text-fg-primary hover:bg-action-tertiary-hover transition-colors"
              aria-label="Back to payment"
            >
              <ArrowLeft className="size-6" />
            </button>
            <span className="text-heading-l text-fg-primary">Share Receipt</span>
            <div className="size-10" aria-hidden />
          </header>

          {/* Main Content */}
          <main className="flex-1 flex flex-col items-center px-6 pb-6">
            <div className="size-16 rounded-full bg-illustration-dark text-fg-primary-inverted flex items-center justify-center mt-4 mb-5">
              <ReceiptText className="size-6" aria-hidden />
            </div>
            <h2 className="text-display-l text-fg-primary text-center mb-2">
              Scan QR
              <br />
              to Receive Receipt
            </h2>
            <p className="text-body-l text-fg-secondary mb-8">
              Payment Receipt: Order #{saleId?.slice(-4)}
            </p>

            {/* QR Code — paints its own white quiet zone, so no white card */}
            <div className="rounded-container overflow-hidden mb-8">
              <QRCodeSVG
                value={shareQrValue}
                size={300}
                level="L"
                marginSize={2}
              />
            </div>

            <div className="flex-1" />

            <Button
              variant="secondary"
              onClick={() => setTerminalState("completed")}
              className="w-full h-auto py-3.5 text-label-m"
            >
              Back
            </Button>
          </main>
        </div>
      </div>
    );
  }

  // Receipt Review State
  if (terminalState === "receipt") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex-1 flex flex-col max-w-md mx-auto w-full">
          {/* Header */}
          <header className="flex items-center justify-between px-4 py-4">
            <button
              onClick={() => setTerminalState("completed")}
              className="p-2 rounded-full text-fg-primary hover:bg-action-tertiary-hover transition-colors"
              aria-label="Close receipt"
            >
              <X className="size-6" />
            </button>
            <span className="text-label-l text-fg-primary">Payment Record #{saleId?.slice(-4)}</span>
            <button
              onClick={handleDownloadReceipt}
              className="p-2 rounded-full text-fg-primary hover:bg-action-tertiary-hover transition-colors"
              aria-label="Download receipt"
            >
              <Download className="size-6" />
            </button>
          </header>

          {/* Receipt Content */}
          <main className="flex-1 flex flex-col px-6 py-4 overflow-auto">
            {svgReceipt ? (
              /* The generated receipt SVG is the printed document: it paints
                 its own paper (a white rect) and ink, so it needs no surface
                 from the theme — only rounded corners to clip to. */
              <div data-testid="receipt-svg" className="rounded-nested overflow-hidden">
                <div dangerouslySetInnerHTML={{ __html: svgReceipt }} />
              </div>
            ) : (
              /* HTML fallback (no SVG yet): a normal themed container. Rows of
                 paired values take one style per row, ranked by fg step/face. */
              <div className="bg-surface-container rounded-nested p-6">
                <div className="border-b pb-4 mb-4">
                  <div className="flex justify-between items-start">
                    <div>
                      <h3 className="text-heading-m text-fg-primary">PAYMENT RECEIPT</h3>
                      {paymentReceived?.blockNumber ? (
                        <p className="text-body-s text-fg-secondary">Block: {paymentReceived.blockNumber}</p>
                      ) : null}
                    </div>
                    <span className="text-body-m font-mono text-fg-secondary">#{saleId?.slice(-4)}</span>
                  </div>
                </div>

                <div className="space-y-3 text-body-m">
                  <div className="flex justify-between">
                    <span className="text-fg-secondary">TRANSACTION ID</span>
                    <span className="text-fg-primary font-mono">{saleId?.slice(-4)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-fg-secondary">DATE</span>
                    <span className="text-fg-primary">{new Date().toLocaleDateString()}</span>
                  </div>
                  <div>
                    <span className="text-fg-secondary">FROM:</span>
                    <p className="text-fg-primary font-mono text-body-s break-all">{paymentReceived?.from}</p>
                  </div>
                  <div>
                    <span className="text-fg-secondary">TO:</span>
                    <p className="text-fg-primary font-mono text-body-s break-all">{account?.address}</p>
                  </div>
                  <div className="flex justify-between pt-4 border-t">
                    <span className="text-fg-secondary">TOTAL</span>
                    <span className="text-fg-primary font-mono">{coinsShortfall?.credited ?? finalAmount} {symbol}</span>
                  </div>
                </div>
              </div>
            )}

          </main>
        </div>
      </div>
    );
  }

  return null;
}

/**
 * Optional receipt note on the amount screen. Collapsed it's a single quiet
 * "Add note" link so the keypad stays the focus; tapped, it becomes an inline
 * field (auto-focused) with an ✕ that clears and collapses it again. Used by
 * the plain keypad screen and the items-mode basket. The note only appears on
 * the merchant's receipt/sale record — never in the payment QR.
 */
function NoteField({
  value,
  onChange,
  open,
  onOpenChange,
}: {
  value: string;
  onChange: (value: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open) {
    // A ghost action: no surface, label style, tertiary hover.
    return (
      <button
        type="button"
        data-testid="btn-add-note"
        onClick={() => onOpenChange(true)}
        className="inline-flex items-center gap-2 rounded-medium px-2 -mx-2 py-1 text-label-m text-fg-secondary hover:bg-action-tertiary-hover hover:text-fg-primary transition-colors"
      >
        <StickyNote className="size-4" aria-hidden />
        Add note
      </button>
    );
  }
  // The field is shadcn's Input (a control draws its own hairline); the icon
  // and the clear button float inside its padding.
  return (
    <div>
      <div className="relative">
        <StickyNote
          className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-fg-tertiary"
          aria-hidden
        />
        <Input
          data-testid="sale-note"
          autoFocus
          value={value}
          onChange={(e) => onChange(e.target.value)}
          maxLength={80}
          placeholder="e.g. Amazon Gift Card"
          aria-label="Receipt note"
          className="h-12 pl-11 pr-11"
        />
        <button
          type="button"
          aria-label="Remove note"
          onClick={() => {
            onChange("");
            onOpenChange(false);
          }}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-fg-tertiary hover:bg-action-tertiary-hover hover:text-fg-primary transition-colors"
        >
          <X className="size-4" />
        </button>
      </div>
      <p className="text-caption text-fg-tertiary mt-1.5">Only visible on your receipt</p>
    </div>
  );
}

/**
 * One keypad key. Quiet action surface, the display style in Martian Mono so
 * the digits are big and tabular. There is no 24px step in the type scale
 * (the old size): display-l (32/40) is the nearest; reported as a gap.
 */
const KEYPAD_KEY =
  "rounded-medium bg-action-tertiary text-fg-primary text-display-l font-mono font-medium py-4 hover:bg-action-tertiary-hover active:bg-action-active transition-colors";

/** The POS digit pad — shared by the plain keypad screen and the items-mode
    Amount tab so the two never drift apart (testids included). */
function KeypadGrid({
  onDigit,
  onBackspace,
}: {
  onDigit: (digit: string) => void;
  onBackspace: () => void;
}) {
  return (
    <div className="grid grid-cols-3 gap-3">
      {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((key) => (
        <button
          key={key}
          data-testid={`calc-digit-${key}`}
          onClick={() => onDigit(key)}
          className={KEYPAD_KEY}
        >
          {key}
        </button>
      ))}
      <button
        data-testid="calc-digit-00"
        onClick={() => onDigit("00")}
        className={KEYPAD_KEY}
      >
        00
      </button>
      <button
        data-testid="calc-digit-0"
        onClick={() => onDigit("0")}
        className={KEYPAD_KEY}
      >
        0
      </button>
      <button
        data-testid="calc-backspace"
        onClick={onBackspace}
        className={`${KEYPAD_KEY} flex items-center justify-center`}
      >
        <Delete className="size-6" aria-hidden />
      </button>
    </div>
  );
}
