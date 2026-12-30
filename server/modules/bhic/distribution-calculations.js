export const calculateDistributionAmounts = (baseAmount, interestRate) => {
  const interestAmount = Number((Number(baseAmount) * Number(interestRate) / 100).toFixed(2));
  return { interestAmount, finalAmount: Number((Number(baseAmount) + interestAmount).toFixed(2)) };
};
