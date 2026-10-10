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
  /** 累计现金结余 */
  cashBalance: number;
  /** 净负债 = 负债 − 现金余额 */
  netDebt: number;
  /** 本月用于提前偿还最高利率负债的金额（不计入支出） */
  extraRepayment: number;
  /** 提前还款的对象（年利率最高的负债名），没有则为 null */
  sweepTarget: string | null;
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
        remainingPrincipal: l.remainingPrincipal,
        totalPrincipal: l.totalPrincipal,
        annualRate: l.annualRate,
        monthlyPayment: l.monthlyPayment,
        type: l.type,
        repaymentMethod: l.repaymentMethod || "equal_installment",
        maturityMonth,
      };
    });

    // 累计现金结余：现金收入（工资/租金）减去全部还款后的余钱。
    // 这里假设现金不闲置：每月结余全部用于提前偿还利率最高的负债（雪崩法），
    // 所以正常情况下现金结余会被打平到 0，直到负债全部还清后重新开始累积。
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

        if (l.repaymentMethod === "equal_installment") {
          payment = l.monthlyPayment;
          principalPayment = Math.max(0, l.monthlyPayment - monthlyInterest);
        } else if (l.repaymentMethod === "interest_only") {
          payment = l.monthlyPayment > 0 ? l.monthlyPayment : monthlyInterest;
          principalPayment = 0;
        } else if (l.repaymentMethod === "lump_sum") {
          if (l.maturityMonth === i) {
            payment = l.remainingPrincipal + monthlyInterest;
            principalPayment = l.remainingPrincipal;
          } else {
            payment = 0;
            principalPayment = 0;
          }
        } else {
          // 其他还款方式：优先使用用户设置的月还款
          payment = l.monthlyPayment > 0 ? l.monthlyPayment : 0;
          principalPayment = Math.max(0, payment - monthlyInterest);
        }

        // 本金已还清的负债不再产生支出；最后一期也不会超过「剩余本金 + 当月利息」。
        // 少了这一步，已经还完的负债会一直按原月供计入支出，导致月支出常年不变。
        payment = Math.min(payment, l.remainingPrincipal + monthlyInterest);
        principalPayment = Math.min(principalPayment, l.remainingPrincipal);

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

      // 现金雪崩：本月可用现金（上月结余 + 本月现金收入）扣掉计划还款后，
      // 结余全部用于提前偿还年利率最高的负债。
      // 注意：这笔提前还款是「现金 → 减少负债」的资产转换，不算支出，
      // 因此下面的当月支出只统计各负债的计划还款，现金流才是真实的收支健康度。
      const afterScheduled = cashBalance + cashIncome - scheduledPayment;
      let sweepIndex = -1;
      let sweepAmount = 0;
      if (afterScheduled > 0) {
        for (let j = 0; j < liabilityState.length; j++) {
          const repayable =
            liabilityState[j].remainingPrincipal - liabilityDetails[j].principal;
          if (repayable <= 0) continue;
          if (
            sweepIndex === -1 ||
            liabilityState[j].annualRate > liabilityState[sweepIndex].annualRate
          ) {
            sweepIndex = j;
          }
        }
        if (sweepIndex >= 0) {
          const repayable =
            liabilityState[sweepIndex].remainingPrincipal -
            liabilityDetails[sweepIndex].principal;
          sweepAmount = Math.min(afterScheduled, repayable);
        }
      }

      const totalAssets =
        assetState.reduce((sum, a) => sum + a.value, 0) + cashBalance;
      const totalLiabilities = liabilityState.reduce(
        (sum, l) => sum + l.remainingPrincipal,
        0
      );
      const assetIncome = assetDetails.reduce(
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
        extraRepayment: sweepAmount,
        sweepTarget: sweepIndex >= 0 ? liabilityState[sweepIndex].name : null,
        assetDetails: [
          ...assetDetails,
          { name: "现金结余", value: cashBalance, income: 0 },
        ],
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

      // 下月现金 = 本月可用现金 − 计划还款 − 提前还款
      cashBalance = afterScheduled - sweepAmount;

      // 下月负债 = 本月剩余本金 −（计划还本 + 雪崩提前还本）
      for (let j = 0; j < liabilityState.length; j++) {
        const l = liabilityState[j];
        const principalPaid =
          liabilityDetails[j].principal + (j === sweepIndex ? sweepAmount : 0);
        liabilityState[j] = {
          ...l,
          remainingPrincipal: Math.max(0, l.remainingPrincipal - principalPaid),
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
