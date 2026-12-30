import React, { useMemo, useState } from 'react';
import {
  ArrowUpDown,
  ChevronRight,
  Search,
  AlertOctagon,
  CheckCircle2,
  Clock,
  Inbox,
  Filter,
} from 'lucide-react';
import {
  PAYMENT_CHANNEL_LABELS,
  type AuditBucketStats,
  type DailyReceipt,
  type PaymentChannel,
  type StatementLine,
} from '../types/recon';
import { formatNaira } from '../utils/exportAudit';

export type AuditTab = 'ALL' | 'STATEMENT' | 'REVERSED' | 'UNVERIFIED' | 'UNCLAIMED';

type ReceiptSortKey = 'transactionDate' | 'customerName' | 'expectedAmount' | 'status';
type SuspenseSortKey = 'txDate' | 'bankName' | 'credit';

interface AuditCommandCenterProps {
  receipts: DailyReceipt[];
  statementLines: StatementLine[];
  stats: AuditBucketStats;
  branchNamesById: Record<string, string>;
  activeTab: AuditTab;
  onTabChange: (tab: AuditTab) => void;
  onSelectReceipt: (receipt: DailyReceipt) => void;
  onSelectUnclaimedLine: (line: StatementLine) => void;
  onOpenStatementIngestion: () => void;
  onOpenReceiptIntake: () => void;
}

const CHANNEL_BADGE_STYLES: Record<PaymentChannel, string> = {
  BANK_TRANSFER: 'bg-slate-100 text-slate-700 border-slate-200',
  FINTECH_TRANSFER: 'bg-teal-50 text-teal-800 border-teal-200',
  CASH_DEPOSIT: 'bg-amber-50 text-amber-800 border-amber-200',
  POS_TERMINAL: 'bg-indigo-50 text-indigo-800 border-indigo-200',
};

function ChannelTag({ channel }: { channel?: PaymentChannel }) {
  const resolved: PaymentChannel = channel ?? 'BANK_TRANSFER';
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium border rounded whitespace-nowrap ${CHANNEL_BADGE_STYLES[resolved]}`}
    >
      {PAYMENT_CHANNEL_LABELS[resolved]}
    </span>
  );
}

function StatusLabel({ status }: { status: DailyReceipt['status'] }) {
  switch (status) {
    case 'VERIFIED':
    case 'OVERRIDDEN':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          {status === 'OVERRIDDEN' ? 'Verified (Override)' : 'Verified'}
        </span>
      );
    case 'REVERSED':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-red-50 text-red-700 border border-red-200 rounded whitespace-nowrap">
          <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
          Reversed
        </span>
      );
    case 'NEEDS_REVIEW':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 rounded whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          Needs Review
        </span>
      );
    case 'REJECTED':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-slate-100 text-slate-700 border border-slate-300 rounded whitespace-nowrap">
          Rejected
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          Unverified
        </span>
      );
  }
}

export const AuditCommandCenter: React.FC<AuditCommandCenterProps> = ({
  receipts,
  statementLines,
  stats,
  branchNamesById,
  activeTab,
  onTabChange,
  onSelectReceipt,
  onSelectUnclaimedLine,
  onOpenStatementIngestion,
  onOpenReceiptIntake,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [channelFilter, setChannelFilter] = useState<'ALL' | PaymentChannel>('ALL');
  const [verifiedOnlyFilter, setVerifiedOnlyFilter] = useState(false);

  const [receiptSort, setReceiptSort] = useState<{
    key: ReceiptSortKey;
    dir: 'asc' | 'desc';
  }>({ key: 'transactionDate', dir: 'desc' });

  const [suspenseSort, setSuspenseSort] = useState<{
    key: SuspenseSortKey;
    dir: 'asc' | 'desc';
  }>({ key: 'txDate', dir: 'desc' });

  const lineById = useMemo(
    () => new Map(statementLines.map((l) => [l.id, l])),
    [statementLines]
  );

  const receiptById = useMemo(
    () => new Map(receipts.map((r) => [r.id, r])),
    [receipts]
  );

  const creditStatementCount = useMemo(
    () => statementLines.filter((l) => l.credit > 0).length,
    [statementLines]
  );

  const toggleReceiptSort = (key: ReceiptSortKey) => {
    setReceiptSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'desc' }
    );
  };

  const toggleSuspenseSort = (key: SuspenseSortKey) => {
    setSuspenseSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'desc' }
    );
  };

  const sortedReceipts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = receipts.filter((r) => {
      if (activeTab === 'REVERSED' && r.status !== 'REVERSED') return false;
      if (
        activeTab === 'UNVERIFIED' &&
        r.status !== 'UNVERIFIED' &&
        r.status !== 'NEEDS_REVIEW' &&
        r.status !== 'PENDING'
      ) {
        return false;
      }
      if (
        activeTab === 'ALL' &&
        verifiedOnlyFilter &&
        r.status !== 'VERIFIED' &&
        r.status !== 'OVERRIDDEN'
      ) {
        return false;
      }
      if (channelFilter !== 'ALL') {
        const effectiveChannel =
          r.paymentChannel ??
          (r.matchedStatementLineId
            ? lineById.get(r.matchedStatementLineId)?.paymentChannel
            : undefined) ??
          'BANK_TRANSFER';
        if (effectiveChannel !== channelFilter) return false;
      }
      if (!q) return true;
      return (
        r.customerName.toLowerCase().includes(q) ||
        (r.paidByName ?? '').toLowerCase().includes(q) ||
        (r.nipSessionId ?? '').toLowerCase().includes(q) ||
        (r.referenceCode ?? '').toLowerCase().includes(q) ||
        String(r.expectedAmount).includes(q) ||
        r.loggedByName.toLowerCase().includes(q)
      );
    });

    const mult = receiptSort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      switch (receiptSort.key) {
        case 'expectedAmount':
          return (a.expectedAmount - b.expectedAmount) * mult;
        case 'customerName':
          return a.customerName.localeCompare(b.customerName) * mult;
        case 'status':
          return a.status.localeCompare(b.status) * mult;
        default:
          return a.transactionDate.localeCompare(b.transactionDate) * mult;
      }
    });
  }, [
    receipts,
    activeTab,
    searchQuery,
    channelFilter,
    verifiedOnlyFilter,
    receiptSort,
    lineById,
  ]);

  const sortedUnclaimedLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = statementLines.filter((l) => {
      if (l.credit <= 0 || l.claimStatus !== 'UNCLAIMED') return false;
      if (
        channelFilter !== 'ALL' &&
        (l.paymentChannel ?? 'BANK_TRANSFER') !== channelFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        l.narration.toLowerCase().includes(q) ||
        (l.extractedSessionId ?? '').toLowerCase().includes(q) ||
        (l.extractedReference ?? '').toLowerCase().includes(q) ||
        String(l.credit).includes(q) ||
        l.bankName.toLowerCase().includes(q)
      );
    });

    const mult = suspenseSort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      switch (suspenseSort.key) {
        case 'credit':
          return (a.credit - b.credit) * mult;
        case 'bankName':
          return a.bankName.localeCompare(b.bankName) * mult;
        default:
          return a.txDate.localeCompare(b.txDate) * mult;
      }
    });
  }, [statementLines, searchQuery, channelFilter, suspenseSort]);

  const sortedStatementCredits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = statementLines.filter((l) => {
      if (l.credit <= 0) return false;
      if (
        channelFilter !== 'ALL' &&
        (l.paymentChannel ?? 'BANK_TRANSFER') !== channelFilter
      ) {
        return false;
      }
      if (!q) return true;
      const claimedReceipt = l.claimedByReceiptId
        ? receiptById.get(l.claimedByReceiptId)
        : undefined;
      return (
        l.narration.toLowerCase().includes(q) ||
        (l.extractedSessionId ?? '').toLowerCase().includes(q) ||
        (l.extractedReference ?? '').toLowerCase().includes(q) ||
        String(l.credit).includes(q) ||
        l.bankName.toLowerCase().includes(q) ||
        (claimedReceipt?.customerName ?? '').toLowerCase().includes(q)
      );
    });

    const mult = suspenseSort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      switch (suspenseSort.key) {
        case 'credit':
          return (a.credit - b.credit) * mult;
        case 'bankName':
          return a.bankName.localeCompare(b.bankName) * mult;
        default:
          return a.txDate.localeCompare(b.txDate) * mult;
      }
    });
  }, [statementLines, searchQuery, channelFilter, suspenseSort, receiptById]);

  const kpiCards = [
    {
      id: 'total',
      label: 'Total Teller Clients',
      count: stats.totalLoggedCount,
      value: stats.totalLoggedValue,
      sub: `${stats.unverifiedCount} unverified`,
      active: activeTab === 'ALL' && !verifiedOnlyFilter,
      accentRing: 'border-slate-900 bg-white',
      valueClass: 'text-slate-900',
      onClick: () => {
        setVerifiedOnlyFilter(false);
        onTabChange('ALL');
      },
    },
    {
      id: 'verified',
      label: 'Verified Credits',
      count: stats.verifiedCount,
      value: stats.verifiedValue,
      sub: 'Settled with no reversal',
      active: activeTab === 'ALL' && verifiedOnlyFilter,
      accentRing: 'border-emerald-600 bg-emerald-50/40',
      valueClass: 'text-emerald-700',
      onClick: () => {
        setVerifiedOnlyFilter(true);
        onTabChange('ALL');
      },
    },
    {
      id: 'reversed',
      label: 'Flagged Reversals',
      count: stats.reversedCount,
      value: stats.reversedValue,
      sub: 'Silent debit reversal detected',
      active: activeTab === 'REVERSED',
      accentRing: 'border-red-600 bg-red-50/40',
      valueClass: 'text-red-700',
      onClick: () => {
        setVerifiedOnlyFilter(false);
        onTabChange('REVERSED');
      },
    },
    {
      id: 'unclaimed',
      label: 'Unclaimed Suspense',
      count: stats.unclaimedCount,
      value: stats.unclaimedValue,
      sub: 'Bank credits without client log',
      active: activeTab === 'UNCLAIMED',
      accentRing: 'border-indigo-600 bg-indigo-50/40',
      valueClass: 'text-indigo-700',
      onClick: () => {
        setVerifiedOnlyFilter(false);
        onTabChange('UNCLAIMED');
      },
    },
  ];

  const tabs: Array<{ id: AuditTab; label: string; count: number }> = [
    { id: 'ALL', label: 'Teller Clients', count: receipts.length },
    { id: 'STATEMENT', label: 'Monthly Statement', count: creditStatementCount },
    { id: 'REVERSED', label: 'Flagged Reversals', count: stats.reversedCount },
    { id: 'UNVERIFIED', label: 'Unverified', count: stats.unverifiedCount },
    { id: 'UNCLAIMED', label: 'Unclaimed Credits', count: stats.unclaimedCount },
  ];

  return (
    <div className="space-y-6">
      {/* KPI Row — 4 clickable Audit Buckets */}
      <section
        aria-label="Reconciliation KPI Summary"
        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
      >
        {kpiCards.map((card) => (
          <button
            key={card.id}
            type="button"
            onClick={card.onClick}
            className={`text-left p-5 rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600 ${
              card.active
                ? card.accentRing
                : 'bg-white border-slate-200 hover:border-slate-300'
            }`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-semibold text-slate-500">
                {card.label}
              </span>
              <span className="tabular-mono text-xs font-medium text-slate-600">
                {card.count} txns
              </span>
            </div>
            <div
              className={`tabular-mono text-2xl font-bold mt-2 tracking-tight ${card.valueClass}`}
            >
              {formatNaira(card.value)}
            </div>
            <div className="text-xs text-slate-500 mt-1.5">{card.sub}</div>
          </button>
        ))}
      </section>

      {/* Main Audit Table Surface */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {/* Toolbar: Tabs + Channel Filter + Search */}
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
          <div
            className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto"
            role="tablist"
            aria-label="Audit buckets"
          >
            {tabs.map((tab) => {
              const isSelected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => {
                    setVerifiedOnlyFilter(false);
                    onTabChange(tab.id);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    isSelected
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                  <span className="tabular-mono ml-1.5 text-slate-500">
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {verifiedOnlyFilter && activeTab === 'ALL' && (
              <button
                type="button"
                onClick={() => setVerifiedOnlyFilter(false)}
                className="text-xs font-medium text-teal-700 hover:text-teal-900 whitespace-nowrap"
              >
                Verified only · Clear
              </button>
            )}

            {/* 4-Channel Filter */}
            <div className="relative">
              <Filter className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <label htmlFor="audit-channel-filter" className="sr-only">
                Filter by payment channel
              </label>
              <select
                id="audit-channel-filter"
                value={channelFilter}
                onChange={(e) =>
                  setChannelFilter(e.target.value as 'ALL' | PaymentChannel)
                }
                className="pl-8 pr-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-md text-slate-700 focus:outline-none focus:bg-white focus:border-teal-600"
              >
                <option value="ALL">All 4 Channels</option>
                <option value="BANK_TRANSFER">Bank App Transfer</option>
                <option value="FINTECH_TRANSFER">Fintech Transfer</option>
                <option value="CASH_DEPOSIT">Cash Deposit</option>
                <option value="POS_TERMINAL">POS Terminal</option>
              </select>
            </div>

            <div className="relative flex-1 min-w-[200px] sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <label htmlFor="audit-search" className="sr-only">
                Search by client name, amount, NIP Session ID, or RRN/Slip ref
              </label>
              <input
                id="audit-search"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search client, amount, NIP, RRN..."
                className="w-full pl-9 pr-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-teal-600"
              />
            </div>
          </div>
        </div>

        {/* Data Grid */}
        <div className="overflow-x-auto">
          {activeTab === 'STATEMENT' ? (
            sortedStatementCredits.length === 0 ? (
              <div className="py-14 px-6 text-center">
                <p className="text-sm font-medium text-slate-900">
                  No bank statement credits match your filter
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  Upload a monthly bank statement (PDF, Excel, or CSV) to inspect all Bank App, Fintech, Cash Deposit, and POS Terminal inflows.
                </p>
                <button
                  type="button"
                  onClick={onOpenStatementIngestion}
                  className="mt-4 px-4 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors"
                >
                  Upload Monthly Statement
                </button>
              </div>
            ) : (
              <table className="w-full border-collapse text-left">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <button
                        type="button"
                        onClick={() => toggleSuspenseSort('txDate')}
                        className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 whitespace-nowrap"
                      >
                        Bank Date
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      </button>
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 whitespace-nowrap">
                      Channel
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 whitespace-nowrap">
                      Bank Narration & Reference
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSuspenseSort('credit')}
                        className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 ml-auto whitespace-nowrap"
                      >
                        Credit (NGN)
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      </button>
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 whitespace-nowrap">
                      Teller Client Match
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <span className="sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {sortedStatementCredits.map((line) => {
                    const matchedReceipt = line.claimedByReceiptId
                      ? receiptById.get(line.claimedByReceiptId)
                      : undefined;
                    const isReversed =
                      line.claimStatus === 'REVERSED' ||
                      matchedReceipt?.status === 'REVERSED';

                    return (
                      <tr
                        key={line.id}
                        onClick={() =>
                          matchedReceipt
                            ? onSelectReceipt(matchedReceipt)
                            : onSelectUnclaimedLine(line)
                        }
                        className={`cursor-pointer transition-colors ${
                          isReversed
                            ? 'bg-red-50/25 hover:bg-red-50/50'
                            : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="px-5 py-3.5 tabular-mono text-[13px] text-slate-600 whitespace-nowrap">
                          {line.txDate}
                        </td>
                        <td className="px-5 py-3.5 whitespace-nowrap">
                          <ChannelTag channel={line.paymentChannel} />
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {line.bankName}
                          </div>
                        </td>
                        <td className="px-5 py-3.5 max-w-[360px]">
                          <div className="text-[13px] text-slate-900 truncate">
                            {line.narration}
                          </div>
                          {(line.extractedSessionId || line.extractedReference) && (
                            <div className="tabular-mono text-xs text-slate-500 truncate">
                              {line.extractedSessionId
                                ? `NIP: ${line.extractedSessionId}`
                                : `Ref: ${line.extractedReference}`}
                            </div>
                          )}
                        </td>
                        <td className="px-5 py-3.5 tabular-mono text-[13px] font-semibold text-emerald-700 text-right whitespace-nowrap">
                          {formatNaira(line.credit)}
                        </td>
                        <td className="px-5 py-3.5 whitespace-nowrap">
                          {isReversed ? (
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-red-50 text-red-700 border border-red-200 rounded">
                              <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
                              Reversed
                              {matchedReceipt ? ` · ${matchedReceipt.customerName}` : ''}
                            </span>
                          ) : matchedReceipt ? (
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              {matchedReceipt.customerName}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 rounded">
                              <Inbox className="w-3.5 h-3.5 shrink-0" />
                              Unclaimed Credit
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-3.5 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (matchedReceipt) {
                                onSelectReceipt(matchedReceipt);
                              } else {
                                onSelectUnclaimedLine(line);
                              }
                            }}
                            className={`inline-flex items-center gap-1 text-xs font-medium ${
                              matchedReceipt
                                ? 'text-teal-700 hover:text-teal-900'
                                : 'text-indigo-700 hover:text-indigo-900'
                            }`}
                          >
                            {matchedReceipt ? 'Inspect' : 'Check / Log Client'}
                            <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          ) : activeTab === 'UNCLAIMED' ? (
            sortedUnclaimedLines.length === 0 ? (
              <div className="py-14 px-6 text-center">
                <p className="text-sm font-medium text-slate-900">
                  No unclaimed suspense credits match your filter
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  Upload a monthly bank statement or clear your channel and search filters to review suspense inflows.
                </p>
                <button
                  type="button"
                  onClick={onOpenStatementIngestion}
                  className="mt-4 px-4 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors"
                >
                  Upload Statement
                </button>
              </div>
            ) : (
              <table className="w-full border-collapse text-left">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <button
                        type="button"
                        onClick={() => toggleSuspenseSort('txDate')}
                        className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 whitespace-nowrap"
                      >
                        Bank Date
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      </button>
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <button
                        type="button"
                        onClick={() => toggleSuspenseSort('bankName')}
                        className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 whitespace-nowrap"
                      >
                        Payment Channel
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      </button>
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 whitespace-nowrap">
                      Raw Bank Narration
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSuspenseSort('credit')}
                        className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 ml-auto whitespace-nowrap"
                      >
                        Unclaimed Credit
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      </button>
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Bucket
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <span className="sr-only">Claim</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {sortedUnclaimedLines.map((line) => (
                    <tr
                      key={line.id}
                      onClick={() => onSelectUnclaimedLine(line)}
                      className="hover:bg-slate-50 cursor-pointer transition-colors"
                    >
                      <td className="px-5 py-3.5 tabular-mono text-[13px] text-slate-600 whitespace-nowrap">
                        {line.txDate}
                      </td>
                      <td className="px-5 py-3.5 whitespace-nowrap">
                        <ChannelTag channel={line.paymentChannel} />
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {line.bankName}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 max-w-[360px]">
                        <div className="text-[13px] text-slate-900 truncate">
                          {line.narration}
                        </div>
                        {(line.extractedSessionId || line.extractedReference) && (
                          <div className="tabular-mono text-xs text-slate-500 truncate">
                            {line.extractedSessionId
                              ? `NIP: ${line.extractedSessionId}`
                              : `Ref: ${line.extractedReference}`}
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-3.5 tabular-mono text-[13px] font-semibold text-indigo-700 text-right whitespace-nowrap">
                        {formatNaira(line.credit)}
                      </td>
                      <td className="px-5 py-3.5">
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 rounded whitespace-nowrap">
                          <Inbox className="w-3.5 h-3.5 shrink-0" />
                          Suspense
                        </span>
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectUnclaimedLine(line);
                          }}
                          aria-label={`Log client payment for unclaimed credit ${line.id}`}
                          className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:text-indigo-900 whitespace-nowrap"
                        >
                          Match / Log
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          ) : sortedReceipts.length === 0 ? (
            <div className="py-14 px-6 text-center">
              <p className="text-sm font-medium text-slate-900">
                No Teller client transactions in this audit bucket
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Log a Teller client payment (Bank App, Fintech, Cash Deposit, or POS Terminal) or import a monthly Teller CSV.
              </p>
              <button
                type="button"
                onClick={onOpenReceiptIntake}
                className="mt-4 px-4 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors"
              >
                Log Teller Client Payment
              </button>
            </div>
          ) : (
            <table className="w-full border-collapse text-left">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <button
                      type="button"
                      onClick={() => toggleReceiptSort('transactionDate')}
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 whitespace-nowrap"
                    >
                      Date
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </button>
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <button
                      type="button"
                      onClick={() => toggleReceiptSort('customerName')}
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 whitespace-nowrap"
                    >
                      Teller Client & Channel
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </button>
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 text-right">
                    <button
                      type="button"
                      onClick={() => toggleReceiptSort('expectedAmount')}
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 ml-auto whitespace-nowrap"
                    >
                      Amount (NGN)
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </button>
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500 whitespace-nowrap">
                    NIP / Ref & Bank Trace
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <button
                      type="button"
                      onClick={() => toggleReceiptSort('status')}
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-800 whitespace-nowrap"
                    >
                      Audit State
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </button>
                  </th>
                  <th className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <span className="sr-only">Inspect</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedReceipts.map((r) => {
                  const isThirdParty =
                    r.paidByName &&
                    r.paidByName.toLowerCase() !== r.customerName.toLowerCase();
                  const matched = r.matchedStatementLineId
                    ? lineById.get(r.matchedStatementLineId)
                    : null;
                  const effectiveChannel =
                    r.paymentChannel ?? matched?.paymentChannel ?? 'BANK_TRANSFER';

                  return (
                    <tr
                      key={r.id}
                      onClick={() => onSelectReceipt(r)}
                      className={`cursor-pointer transition-colors ${
                        r.status === 'REVERSED'
                          ? 'bg-red-50/25 hover:bg-red-50/50'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="px-5 py-3.5 tabular-mono text-[13px] text-slate-600 whitespace-nowrap">
                        {r.transactionDate}
                      </td>
                      <td className="px-5 py-3.5 min-w-[200px]">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-medium text-slate-900">
                            {r.customerName}
                          </span>
                          {r.direction === 'WITHDRAWAL' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200 rounded whitespace-nowrap">
                              Withdrawal
                            </span>
                          )}
                          <ChannelTag channel={effectiveChannel} />
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">
                          {isThirdParty ? `Paid by ${r.paidByName}` : r.loggedByName}
                          <span className="mx-1.5" aria-hidden="true">
                            ·
                          </span>
                          {branchNamesById[r.branchId] ?? r.branchId}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 tabular-mono text-[13px] font-semibold text-slate-900 text-right whitespace-nowrap">
                        {formatNaira(r.expectedAmount)}
                      </td>
                      <td className="px-5 py-3.5 max-w-[300px]">
                        <div className="tabular-mono text-xs text-slate-700 truncate">
                          {r.nipSessionId
                            ? r.nipSessionId
                            : r.referenceCode
                            ? `Ref: ${r.referenceCode}`
                            : 'No Session ID / Ref'}
                        </div>
                        <div className="text-xs text-slate-500 truncate">
                          {matched
                            ? `${matched.bankName} · ${matched.txDate}${
                                r.aiConfidence ? ` · ${r.aiConfidence}% match` : ''
                              }`
                            : r.direction === 'WITHDRAWAL'
                            ? 'No matched bank debit'
                            : 'No matched bank credit'}
                        </div>
                      </td>
                      <td className="px-5 py-3.5">
                        <StatusLabel status={r.status} />
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectReceipt(r);
                          }}
                          aria-label={`Inspect receipt for ${r.customerName}`}
                          className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 whitespace-nowrap"
                        >
                          Inspect
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
};

