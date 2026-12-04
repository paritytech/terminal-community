import { PUSD_DECIMALS } from "@/lib/utils/asset-ids";

/** Planck in one cent. */
const CENT_PLANCK = 10n ** BigInt(PUSD_DECIMALS - 2);

/**
 * Tip of `percent` on a whole-cent subtotal, rounded half up to whole cents.
 * The customer is charged in cents, so a sub-cent tip (7% of 9.70 = 0.679)
 * would leave the sale record and the cheque disagreeing.
 */
export function tipPlanck(subtotalPlanck: bigint, percent: number): bigint {
  const basisPoints = BigInt(Math.round(percent * 100));
  const scale = 10_000n * CENT_PLANCK;
  const cents = (subtotalPlanck * basisPoints + scale / 2n) / scale;
  return cents * CENT_PLANCK;
}
