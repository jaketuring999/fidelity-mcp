import assert from 'node:assert/strict';
const year = new Date().getUTCFullYear() - 1;
const startDate = year + '-01-14',
  endDate = year + '-03-01';
export function fundingFixture(body: any, mode: string) {
  const [account] = body.filter.accounts;
  assert.equal(body.filter.accounts.length, 1);
  assert.ok(['TEST1234', 'NEXT1234'].includes(account.acctNum));
  const date = Date.parse(year + '-01-15T05:00Z') / 1000;
  const { txnFromDate, txnToDate } = body.filter.searchCriteriaDetail;
  if (txnFromDate !== Date.parse(startDate + 'T05:00Z') / 1000)
    return { data: { transactions: [], cryptoTOAs: [] }, errors: [] };
  assert.equal(txnToDate, Date.parse(endDate + 'T05:00Z') / 1000 + 86399);
  const row = (
    description: string,
    net: number,
    type: string,
    cat: string,
    sub: string,
    mnemonic: string,
  ) => ({
    description,
    acctNum: account.acctNum,
    date,
    amtDetail: { net },
    catDetail: { txnTypeCode: type, txnCatCode: cat, txnSubCatCode: sub },
    brokerageDetail: { isCancelled: false, additionalDetail: { mnemonic } },
  });
  const taxable = account.acctNum === 'TEST1234';
  const debitYear = mode === 'prior-year-contribution' ? 'PRIOR' : 'CURRENT';
  const creditYear =
    mode === 'prior-year-contribution' || mode === 'mismatched-contribution-year'
      ? 'PRIOR'
      : 'CURRENT';
  const transactions = taxable
    ? [
        row('Electronic Funds Transfer Received (Cash)', 120.12, 'CT', 'X2', 'DP', 'ETF'),
        row('DIRECT DEPOSIT PAYROLL (Cash)', 10.01, 'CT', 'DD', 'DP', 'DDP'),
        row('Electronic Funds Transfer Paid (Cash)', -5.13, 'CT', 'X2', 'WD', 'ETF'),
        row(
          `TRANSFERRED TO VS NEX-T1234-1 ${debitYear} CONTRIBUTION (Cash)`,
          -40,
          'CT',
          'X1',
          'OC',
          'TFR',
        ),
        row('BUY', -50, 'ST', 'IA', 'BY', ''),
        row('SELL', 100, 'ST', 'IA', 'SL', ''),
        row('Dividend', 5, 'IT', 'DV', 'VP', 'DIV'),
        row('Reinvestment', -5, 'ST', 'DV', 'RN', 'RIN'),
      ]
    : [
        row(
          `CASH CONTRIBUTION ${creditYear} YEAR (Cash)`,
          40,
          'CT',
          'IA',
          'OC',
          creditYear === 'PRIOR' ? 'PYC' : 'CYC',
        ),
      ];
  if (mode === 'missing-credit' && !taxable) transactions.length = 0;
  if (mode === 'unknown-funding' && !taxable)
    transactions.push(row('CASH CONTRIBUTION CURRENT YEAR (Cash)', 15, 'CT', 'IA', 'OC', 'CYC'));
  if (mode === 'cancelled-buy' && taxable) {
    const buy = row('BUY', -75, 'ST', 'IA', 'BY', '');
    buy.brokerageDetail.isCancelled = true;
    transactions.push(buy);
  }
  if (mode === 'cancelled-deposit' && taxable) transactions[0]!.brokerageDetail.isCancelled = true;
  if (['ordinary-transfer', 'missing-transfer-credit', 'missing-transfer-debit'].includes(mode)) {
    if (taxable && mode !== 'missing-transfer-debit')
      transactions.push(row('TRANSFERRED TO NEXT1234 (Cash)', -25, 'CT', 'X1', 'OC', 'TFR'));
    if (!taxable && mode !== 'missing-transfer-credit')
      transactions.push(row('TRANSFERRED FROM TEST1234 (Cash)', 25, 'CT', 'X1', 'OC', 'TFR'));
  }
  return {
    errors: mode === 'missing-funding' ? [{ code: 'partial' }] : [],
    data: {
      cryptoTOAs: [],
      transactions: transactions.map((r, i) => ({
        ...r,
        txnNum: mode === 'duplicate-funding' ? '0' : String(i),
      })),
    },
  };
}
export async function verifyFunding(
  tool: (name: string, args?: Record<string, unknown>) => Promise<any>,
  iraId: string,
  setMode: (m: string) => void,
) {
  const read = (args: Record<string, unknown> = { startDate, endDate }) =>
    tool('fidelity_get_monthly_funding', args);
  const full = (await read()).structuredContent;
  assert.deepEqual(full.months[0], {
    month: year + '-01',
    coverage: 'complete',
    unknownRows: 0,
    externalInflows: '130.13',
    withdrawals: '5.13',
    netNewMoney: '125.00',
    observedInternalInflows: '40.00',
    observedInternalOutflows: '40.00',
    observedIraContributions: '40.00',
  });
  assert.deepEqual(
    full.months.map((m: any) => m.netNewMoney),
    ['125.00', '0.00', '0.00'],
  );
  assert.doesNotMatch(JSON.stringify(full), /TEST1234|NEXT1234|NEX-T1234|PAYROLL|TRANSFERRED TO/);
  const ira = (await read({ startDate, endDate, accountId: iraId })).structuredContent;
  assert.equal(ira.accounts.length, 1);
  assert.equal(ira.months[0].netNewMoney, '0.00');
  assert.equal(ira.months[0].observedIraContributions, '40.00');
  setMode('unknown-funding');
  const partial = (await read()).structuredContent;
  assert.equal(partial.months[0].externalInflows, null);
  assert.equal(partial.months[0].unknownRows, 1);
  assert.equal(partial.months[0].observedIraContributions, '55.00');
  setMode('missing-credit');
  const missingCredit = (await read()).structuredContent;
  assert.equal(missingCredit.months[0].netNewMoney, null);
  assert.equal(missingCredit.months[0].observedInternalOutflows, '40.00');
  setMode('ordinary-transfer');
  const ordinary = (await read()).structuredContent;
  assert.deepEqual(ordinary.months[0], {
    ...full.months[0],
    observedInternalInflows: '65.00',
    observedInternalOutflows: '65.00',
  });
  setMode('missing-transfer-credit');
  const missingTransferCredit = (await read()).structuredContent;
  assert.deepEqual(missingTransferCredit.months[0], {
    ...full.months[0],
    coverage: 'unclassified_activity',
    unknownRows: 1,
    externalInflows: null,
    withdrawals: null,
    netNewMoney: null,
    observedInternalOutflows: '65.00',
  });
  const incompleteIra = (await read({ startDate, endDate, accountId: iraId })).structuredContent;
  assert.equal(incompleteIra.months[0].coverage, 'unclassified_activity');
  assert.equal(incompleteIra.months[0].netNewMoney, null);
  setMode('missing-transfer-debit');
  const missingTransferDebit = (await read()).structuredContent;
  assert.equal(missingTransferDebit.months[0].netNewMoney, null);
  assert.equal(missingTransferDebit.months[0].observedInternalInflows, '65.00');
  assert.equal(missingTransferDebit.accounts[0].months[0].coverage, 'unclassified_activity');
  setMode('prior-year-contribution');
  assert.deepEqual((await read()).structuredContent.months[0], full.months[0]);
  setMode('mismatched-contribution-year');
  const mismatched = (await read()).structuredContent.months[0];
  assert.equal(mismatched.coverage, 'unclassified_activity');
  assert.equal(mismatched.netNewMoney, null);
  assert.equal(mismatched.observedIraContributions, '40.00');
  assert.equal(mismatched.observedInternalInflows, '0.00');
  assert.equal(mismatched.observedInternalOutflows, '40.00');
  setMode('cancelled-buy');
  assert.deepEqual((await read()).structuredContent.months, full.months);
  setMode('cancelled-deposit');
  assert.equal((await read()).structuredContent.months[0].netNewMoney, null);
  for (const m of ['missing-funding', 'duplicate-funding']) {
    setMode(m);
    assert.match(JSON.stringify(await read()), /API_RESPONSE_CHANGED/);
  }
  setMode('normal');
  for (const args of [
    { startDate },
    { range: 'YTD', startDate, endDate },
    { startDate: endDate, endDate: startDate },
  ]) {
    const r = await read(args);
    assert.ok(r.isError || r.error);
  }
  const ytd = (await read({ range: 'YTD' })).structuredContent;
  assert.equal(ytd.startDate, ytd.endDate.slice(0, 4) + '-01-01');
}
