// Bundled for execution inside Fidelity's signed-in page. Only monthly aggregates leave Chrome.
import type { AccountInfo } from './protocol.js';

type Row = Record<string, any>;
type Asset = { acctNum: string; acctType: string; preferenceDetail?: { name?: string } };
const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const dayMs = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
function midnight(date: string) {
  // At midnight, US DST changes
  // have yet to occur, so obtain the offset from the preceding evening.
  const utc = Date.parse(date + 'T00:00:00Z');
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(utc),
  );
  return utc / 1000 + (24 - hour) * 3600;
}
function changed(): never {
  throw new Error('PORTFOLIO_RESPONSE_CHANGED');
}
function bucket() {
  return {
    externalInflows: 0n,
    withdrawals: 0n,
    internalInflows: 0n,
    internalOutflows: 0n,
    iraContributions: 0n,
    unknownRows: 0,
  };
}
type Bucket = ReturnType<typeof bucket>;
function format(value: bigint) {
  const abs = value < 0n ? -value : value;
  return (value < 0n ? '-' : '') + abs / 100n + '.' + String(abs % 100n).padStart(2, '0');
}
function report(month: string, b: Bucket) {
  const known = b.unknownRows === 0;
  return {
    month,
    coverage: known ? 'complete' : 'unclassified_activity',
    unknownRows: b.unknownRows,
    externalInflows: known ? format(b.externalInflows) : null,
    withdrawals: known ? format(b.withdrawals) : null,
    netNewMoney: known ? format(b.externalInflows - b.withdrawals) : null,
    observedInternalInflows: format(b.internalInflows),
    observedInternalOutflows: format(b.internalOutflows),
    observedIraContributions: format(b.iraContributions),
  };
}
function cents(row: Row) {
  const text = String(row.amtDetail?.net);
  if (!/^-?\d{1,15}(?:\.\d{1,2})?$/.test(text)) return changed();
  const [whole, frac = ''] = text.replace(/^-/, '').split('.');
  return BigInt(whole! + frac.padEnd(2, '0')) * (text.startsWith('-') ? -1n : 1n);
}
export async function monthlyFunding(
  assets: Asset[],
  infos: AccountInfo[],
  selected: AccountInfo[],
  startDate: string,
  endDate: string,
  read: (url: string, body: unknown, headers: Record<string, string>) => Promise<any>,
) {
  const months: string[] = [];
  for (let m = startDate.slice(0, 7); m <= endDate.slice(0, 7);) {
    months.push(m);
    m = iso(Date.parse(m + '-01T00:00Z') + 31 * dayMs).slice(0, 7);
  }
  const buckets = assets.map(() => new Map(months.map((m) => [m, bucket()])));
  const allRows: Row[] = [];
  // A single-account request makes an empty successful history attributable.
  // Read counterpart accounts even for a scoped report to identify contribution sources.
  const today = eastern.format(new Date());
  const seen = new Set<string>();
  for (let from = Date.parse(startDate); from <= Date.parse(endDate); from += 365 * dayMs) {
    const start = iso(from),
      end = iso(Math.min(from + 364 * dayMs, Date.parse(endDate)));
    const txnFromDate = midnight(start),
      txnToDate =
        end === today ? Math.floor(Date.now() / 1000) : midnight(iso(Date.parse(end) + dayMs)) - 1;
    for (let first = 0; first < assets.length; first += 4) {
      await Promise.all(
        assets.slice(first, first + 4).map(async (asset) => {
          const payload = await read(
            '/ftgw/digital/activityapi/api/v1/transactions/history',
            {
              filter: {
                accounts: [
                  {
                    acctNum: asset.acctNum,
                    acctName: asset.preferenceDetail?.name ?? 'Brokerage',
                    acctType: asset.acctType,
                  },
                ],
                searchCriteriaDetail: {
                  txnFromDate,
                  txnToDate,
                  includeBasketNames: false,
                  includeCoreFundSettlementTransactions: false,
                  includeFullyPaidLendingTxn: false,
                },
              },
            },
            { appid: 'ap182468', appname: 'activity-orders-ui' },
          );
          if (
            !Array.isArray(payload?.errors) ||
            payload.errors.length ||
            !Array.isArray(payload.data?.transactions) ||
            !Array.isArray(payload.data.cryptoTOAs) ||
            payload.data.cryptoTOAs.length ||
            Object.keys(payload).some((k) => !['data', 'errors'].includes(k)) ||
            Object.keys(payload.data).some((k) => !['transactions', 'cryptoTOAs'].includes(k))
          )
            changed();
          for (const row of payload.data.transactions) {
            if (
              row?.acctNum !== asset.acctNum ||
              !Number.isSafeInteger(row.date) ||
              row.date < txnFromDate ||
              row.date > txnToDate ||
              typeof row.txnNum !== 'string' ||
              !row.txnNum.trim() ||
              !row.catDetail ||
              typeof row.description !== 'string'
            )
              changed();
            const key = row.acctNum + ':' + row.txnNum;
            if (seen.has(key)) changed();
            seen.add(key);
            allRows.push(row);
          }
        }),
      );
    }
  }
  const acctIndex = new Map(assets.map((a, i) => [a.acctNum, i]));
  const at = (account: string, month: string) => buckets[acctIndex.get(account)!]!.get(month)!;
  const contributionDebits = new Map<string, { recipient: Bucket; remaining: number }>();
  const contributionCredits: { key: string; recipient: Bucket; amount: bigint }[] = [];
  const ordinaryTransfers = new Map<
    string,
    { sender: Bucket; recipient: Bucket; balance: number }
  >();
  for (const row of allRows) {
    const month = eastern.format(row.date * 1000).slice(0, 7),
      b = at(row.acctNum, month),
      cat = row.catDetail,
      detail = row.brokerageDetail;
    if (
      (cat.txnTypeCode === 'ST' &&
        cat.txnCatCode === 'IA' &&
        ['BY', 'SL'].includes(cat.txnSubCatCode)) ||
      (cat.txnCatCode === 'DV' && ['ST', 'IT'].includes(cat.txnTypeCode)) ||
      (cat.txnTypeCode === 'CA' && cat.txnCatCode === 'IA' && cat.txnSubCatCode === 'DS') ||
      (cat.txnTypeCode === 'CT' &&
        cat.txnCatCode === 'ZZ' &&
        cat.txnSubCatCode === 'TX' &&
        detail?.additionalDetail?.mnemonic === 'FRN')
    )
      continue;
    if (detail?.isCancelled !== false || cat.txnTypeCode !== 'CT') {
      b.unknownRows++;
      continue;
    }
    const amount = cents(row),
      desc = row.description.trim(),
      code = detail.additionalDetail?.mnemonic;
    const creditYear = /^CASH CONTRIBUTION (CURRENT|PRIOR) YEAR\b/i.exec(desc)?.[1]?.toUpperCase();
    if (
      amount > 0n &&
      cat.txnSubCatCode === 'DP' &&
      ((code === 'ETF' && /^Electronic Funds Transfer Received\b/i.test(desc)) ||
        (code === 'DDP' && /^Direct Deposit\b/i.test(desc)))
    )
      b.externalInflows += amount;
    else if (amount < 0n && /^Electronic Funds Transfer (?:Paid|Sent)\b/i.test(desc))
      b.withdrawals -= amount;
    else if (amount > 0n && creditYear) {
      b.iraContributions += amount;
      const key = [row.acctNum, row.date, amount, creditYear].join(':');
      contributionCredits.push({ key, recipient: b, amount });
    } else if (code === 'TFR' && amount !== 0n) {
      const leg = /^TRANSFERRED (TO|FROM) (?:VS )?([A-Z0-9-]+)(?:\s|$)/i.exec(desc);
      const ref = leg?.[2]?.replace(/-\d$/, '').replaceAll('-', '');
      const full = leg?.[2]?.replaceAll('-', '');
      const counterparty = full && acctIndex.has(full) ? full : ref;
      const debit = amount < 0n;
      if (
        !counterparty ||
        counterparty === row.acctNum ||
        !acctIndex.has(counterparty) ||
        leg?.[1]?.toUpperCase() !== (debit ? 'TO' : 'FROM')
      ) {
        b.unknownRows++;
        continue;
      }
      const magnitude = debit ? -amount : amount;
      if (debit) b.internalOutflows += magnitude;
      else b.internalInflows += magnitude;
      const sender = debit ? row.acctNum : counterparty;
      const recipient = debit ? counterparty : row.acctNum;
      const debitYear = debit && /\b(CURRENT|PRIOR) CONTRIBUTION\b/i.exec(desc)?.[1]?.toUpperCase();
      if (debitYear) {
        const key = [recipient, row.date, magnitude, debitYear].join(':');
        const match = contributionDebits.get(key) ?? {
          recipient: at(recipient, month),
          remaining: 0,
        };
        match.remaining++;
        contributionDebits.set(key, match);
      } else {
        const key = [sender, recipient, row.date, magnitude].join(':');
        const match = ordinaryTransfers.get(key) ?? {
          sender: at(sender, month),
          recipient: at(recipient, month),
          balance: 0,
        };
        match.balance += debit ? 1 : -1;
        ordinaryTransfers.set(key, match);
      }
    } else b.unknownRows++;
  }
  for (const { key, recipient, amount } of contributionCredits) {
    const match = contributionDebits.get(key);
    if (match && match.remaining > 0) {
      recipient.internalInflows += amount;
      match.remaining--;
    } else recipient.unknownRows++;
  }
  // A missing leg makes coverage incomplete for the account expected to post it.
  for (const { recipient, remaining } of contributionDebits.values()) {
    recipient.unknownRows += remaining;
  }
  for (const { sender, recipient, balance } of ordinaryTransfers.values()) {
    if (balance > 0) recipient.unknownRows += balance;
    else if (balance < 0) sender.unknownRows -= balance;
  }
  const combined = new Map(months.map((m) => [m, bucket()]));
  const accounts = selected.map((info) => {
    const data = buckets[infos.indexOf(info)]!;
    return {
      accountId: info.accountId,
      months: months.map((m) => {
        const b = data.get(m)!,
          total = combined.get(m)!;
        total.externalInflows += b.externalInflows;
        total.withdrawals += b.withdrawals;
        total.internalInflows += b.internalInflows;
        total.internalOutflows += b.internalOutflows;
        total.iraContributions += b.iraContributions;
        total.unknownRows += b.unknownRows;
        return report(m, b);
      }),
    };
  });
  return {
    ok: true,
    startDate,
    endDate,
    currency: 'USD',
    retrievedAt: new Date().toISOString(),
    accounts,
    months: months.map((m) => report(m, combined.get(m)!)),
  };
}
