import { NextResponse } from "next/server";
import { db } from "@/db";
import { assets, liabilities } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { requireUser } from "@/lib/auth";

interface PredictionMonth {
  month: string;
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  /** 累计现金余额 */
  cashBalance: number;
  /** 净负债 = 负债 − 现金余额 */
  netDebt: number;
  cashFlow: number;
  assetIncome: number;
  liabilityPayment: number;
  assetDetails: { name: string; value: number; income: number }[];
  liabilityDetails: {
    name: string;
    remainingPrincipal: number;
    payment: number;
    interest: number;
    principal: number;
    repaymentMethod: string;
  }[];
}

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const { searchParams } = new URL(request.url);
    const months = Number(searchParams.get("months") || "12");

    const predictions: PredictionMonth[] = [];
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    const allAssets = await db
      .select()
      .from(assets)
      .where(and(eq(assets.isActive, true), eq(assets.userId, user.id)));

    const allLiabilities = await db
      .select()
      .from(liabilities)
      .where(and(eq(liabilities.isActive, true), eq(liabilities.userId, user.id)));

    const isYieldAsset = (a: { type: string }) =>
      a.type === "deposit" || a.type === "investment";

    // 年化收益率是百分数（如 3.5 表示 3.5%），需除以 100
    const assetIncomeOf = (a: {
      type: string;
      value: number;
      annualYield: number;
      monthlyIncome: number;
    }) =>
      isYieldAsset(a)
        ? (a.value * a.annualYield) / 100 / 12
        : a.monthlyIncome;

    const assetState = allAssets.map((a) => ({
      id: a.id,
      name: a.name,
      value: a.currentValue,
      monthlyIncome: a.monthlyIncome ?? 0,
      annualYield: a.annualYield ?? 0,
      type: a.type,
    }));

    const liabilityState = allLiabilities.map((l) => {
      let maturityMonth = 0;
      if (l.endDate) {
        const endDate = new Date(l.endDate);
        maturityMonth =
          (endDate.getFullYear() - currentYear) * 12 +
          (endDate.getMonth() + 1 - currentMonth);
      }
      return {
        id: l.id,
        name: l.name,
        // 负数流水/手工调整可能让剩余本金或利率变成负值，
        // 预测里一律按非负处理，否则「剩余本金 + 利息」为负会把当月支出算成负数
        remainingPrincipal: Math.max(0, l.remainingPrincipal),
        totalPrincipal: l.totalPrincipal,
        annualRate: Math.max(0, l.annualRate),
        monthlyPayment: l.monthlyPayment,
        type: l.type,
        repaymentMethod: l.repaymentMethod || "equal_installment",
        maturityMonth,
      };
    });

    // 现金余额：现金收入（工资/租金）减去全部还款后的余钱，会一直累积。
    // 为了降低复杂度，假定这笔钱不用于提前还款，而是按「当前负债的金额加权平均利率」
    // 计息，作为额外收入一起复利（负债还清后仍按同一利率继续计息）。
    const totalLiabilityPrincipal = liabilityState.reduce(
      (sum, l) => sum + l.remainingPrincipal,
      0
    );
    const cashYieldRate = Math.max(
      0,
      totalLiabilityPrincipal > 0
        ? liabilityState.reduce(
            (sum, l) => sum + l.remainingPrincipal * l.annualRate,
            0
          ) / totalLiabilityPrincipal
        : 0
    );

    let cashBalance = 0;

    for (let i = 0; i < months; i++) {
      const targetMonth =
        currentMonth + i > 12
          ? ((currentMonth + i - 1) % 12) + 1
          : currentMonth + i;
      const targetYear =
        currentMonth + i > 12
          ? currentYear + Math.floor((currentMonth + i - 1) / 12)
          : currentYear;
      const monthStr = `${targetYear}-${String(targetMonth).padStart(2, "0")}`;

      const assetDetails = assetState.map((a) => ({
        name: a.name,
        value: a.value,
        income: assetIncomeOf(a),
      }));

      const liabilityDetails = liabilityState.map((l) => {
        // 年利率是百分比值（如 3.5 表示 3.5%），需除以 100
        const monthlyRate = l.annualRate / 100 / 12;
        const monthlyInterest = l.remainingPrincipal * monthlyRate;

        let payment = 0;
        let principalPayment = 0;

        // 「固定月供」等非标准还款方式（如「生活费」）属于纯支出：
        // 它不依赖剩余本金，余额为 0 也照常每月支出，因此不参与下面的本金封顶。
        const isFixedExpense =
          l.repaymentMethod !== "equal_installment" &&
          l.repaymentMethod !== "interest_only" &&
          l.repaymentMethod !== "lump_sum";

        if (isFixedExpense) {
          // 其他还款方式：按用户设置的月还款固定支出（可为 0）
          payment = Math.max(0, l.monthlyPayment);
          principalPayment = 0;
        } else if (l.repaymentMethod === "equal_installment") {
          payment = l.monthlyPayment;
          principalPayment = Math.max(0, l.monthlyPayment - monthlyInterest);
        } else if (l.repaymentMethod === "interest_only") {
          payment = l.monthlyPayment > 0 ? l.monthlyPayment : monthlyInterest;
          principalPayment = 0;
        } else if (l.maturityMonth === i) {
          // lump_sum：仅在到期月一次性还本付息
          payment = l.remainingPrincipal + monthlyInterest;
          principalPayment = l.remainingPrincipal;
        }

        if (!isFixedExpense) {
          // 本金已还清的负债不再产生支出；最后一期也不会超过「剩余本金 + 当月利息」。
          // 少了这一步，已经还完的负债会一直按原月供计入支出，导致月支出常年不变。
          // 再用 Math.max(0) 兜底，保证支出永不为负。
          payment = Math.max(
            0,
            Math.min(payment, l.remainingPrincipal + monthlyInterest)
          );
          principalPayment = Math.min(principalPayment, l.remainingPrincipal);
        }

        return {
          name: l.name,
          remainingPrincipal: l.remainingPrincipal,
          payment,
          interest: monthlyInterest,
          principal: principalPayment,
          repaymentMethod: l.repaymentMethod,
        };
      });

      // 现金收入 = 工资/租金等；存款/投资的收益是复利留在资产里的，不算现金
      const cashIncome = assetState.reduce(
        (sum, a) => sum + (isYieldAsset(a) ? 0 : a.monthlyIncome),
        0
      );

      const scheduledPayment = liabilityDetails.reduce(
        (sum, l) => sum + l.payment,
        0
      );

      // 现金余额按月计息，利率为当前负债的金额加权平均利率
      const cashInterest = (cashBalance * cashYieldRate) / 100 / 12;
      const assetDetailsWithCash = [
        ...assetDetails,
        { name: "现金余额", value: cashBalance, income: cashInterest },
      ];

      const totalAssets =
        assetState.reduce((sum, a) => sum + a.value, 0) + cashBalance;
      const totalLiabilities = liabilityState.reduce(
        (sum, l) => sum + l.remainingPrincipal,
        0
      );
      const assetIncome = assetDetailsWithCash.reduce(
        (sum, a) => sum + a.income,
        0
      );
      const liabilityPayment = scheduledPayment;

      predictions.push({
        month: monthStr,
        totalAssets,
        totalLiabilities,
        netWorth: totalAssets - totalLiabilities,
        cashBalance,
        netDebt: totalLiabilities - cashBalance,
        cashFlow: assetIncome - liabilityPayment,
        assetIncome,
        liabilityPayment,
        assetDetails: assetDetailsWithCash,
        liabilityDetails,
      });

      // Update asset state for next month — 只有存款/投资按年化收益复利，
      // 工资/租金是现金流，不再直接加进资产市值
      for (let j = 0; j < assetState.length; j++) {
        const a = assetState[j];
        if (isYieldAsset(a)) {
          assetState[j] = { ...a, value: a.value + assetIncomeOf(a) };
        }
      }

      // 下月现金 = 本月现金 + 本月利息 + 现金收入 − 计划还款
      cashBalance += cashInterest + cashIncome - scheduledPayment;

      // 下月负债 = 本月剩余本金 − 计划还本
      for (let j = 0; j < liabilityState.length; j++) {
        const l = liabilityState[j];
        liabilityState[j] = {
          ...l,
          remainingPrincipal: Math.max(
            0,
            l.remainingPrincipal - liabilityDetails[j].principal
          ),
        };
      }
    }

    return NextResponse.json({
      months: predictions,
      summary: {
        startNetWorth: predictions[0]
          ? predictions[0].totalAssets - predictions[0].totalLiabilities
          : 0,
        endNetWorth: predictions.length
          ? predictions[predictions.length - 1].netWorth
          : 0,
        averageMonthlyCashFlow:
          predictions.reduce((sum, p) => sum + p.cashFlow, 0) /
          (predictions.length || 1),
        totalAssetIncome: predictions.reduce(
          (sum, p) => sum + p.assetIncome,
          0
        ),
        totalLiabilityPayment: predictions.reduce(
          (sum, p) => sum + p.liabilityPayment,
          0
        ),
        /** 现金计息利率 = 当前负债的金额加权平均利率（%） */
        cashYieldRate,
      },
    });
  } catch (e) {
    if ((e as Error).message === "UNAUTHORIZED") {
      return NextResponse.json({ error: "请先登录" }, { status: 401 });
    }
    return NextResponse.json(
      { error: "生成现金流预测失败" },
      { status: 500 }
    );
  }
}
