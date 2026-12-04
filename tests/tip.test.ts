import { describe, expect, it } from "vitest";

import { tipPlanck } from "@/lib/payments/tip";
import { formatAmountFromPlanck, amountToPlanck } from "@/lib/utils/format";
import { PUSD_DECIMALS } from "@/lib/utils/asset-ids";

const tipOn = (subtotal: string, percent: number) =>
  formatAmountFromPlanck(tipPlanck(amountToPlanck(subtotal, PUSD_DECIMALS), percent), PUSD_DECIMALS);

describe("tipPlanck", () => {
  it("keeps exact tips", () => {
    expect(tipOn("9.70", 10)).toBe("0.97");
    expect(tipOn("9.70", 0)).toBe("0.00");
  });

  it("rounds a sub-cent tip to whole cents, half up", () => {
    expect(tipOn("9.70", 7)).toBe("0.68"); // 0.679
    expect(tipOn("12.34", 7)).toBe("0.86"); // 0.8638
    expect(tipOn("0.10", 5)).toBe("0.01"); // 0.005
    expect(tipOn("0.09", 5)).toBe("0.00"); // 0.0045
  });
});
