import React, { useEffect, useMemo, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Building2,
  ClipboardCheck,
  FileSpreadsheet,
  GitBranch,
  LayoutDashboard,
  Loader2,
  LogIn,
  LogOut,
  Menu,
  Plus,
  ReceiptText,
  Settings,
  Shield,
  Upload,
  User as UserIcon,
  X,
} from 'lucide-react';
import {
  PAYMENT_CHANNEL_LABELS,
  type AuditLogEntry,
  type Branch,
  type DailyReceipt,
  type Organization,
  type PaymentChannel,
  type PlanTier,
  type ReconciliationRun,
  type StatementLine,
  type StatementUpload,
  type UserRole,
} from './types/recon';
import {
  checkDuplicateClaim,
  computeAuditStats,
  daysBetween,
  runStage1Reconciliation,
} from './engine/matcher';
import type {
  ParsedStatementResult,
  ParsedTellerClientRow,
} from './engine/parser';
import { getApiJson, postApiJson } from './utils/apiClient';
import {
  auth,
  deleteOrganizationFromFirestore,
  fetchOrganizationLedger,
  fetchUserOrganizations,
  persistAuditLogToFirestore,
  persistBranchToFirestore,
  persistOrganizationToFirestore,
  persistReceiptResolutionToFirestore,
  persistReceiptToFirestore,
  persistRunSignOffToFirestore,
  persistStatementBatchToFirestore,
  persistStatementLineClaimToFirestore,
  signInWithGoogle,
  signOutUser,
  updateOrganizationInFirestore,
} from './lib/firebase';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  AuditCommandCenter,
  type AuditTab,
} from './components/AuditCommandCenter';
import { ReceiptIntakeView } from './components/ReceiptIntakeView';
import { StatementIngestionView } from './components/StatementIngestionView';
import { ExceptionResolverDrawer } from './components/ExceptionResolverDrawer';
import { AuditTrailView } from './components/AuditTrailView';
import { TenantSetupModal } from './components/TenantSetupModal';

type ActiveView = 'COMMAND_CENTER' | 'RECEIPT_INTAKE' | 'STATEMENT_INGESTION' | 'AUDIT_TRAIL';

const ROLE_TITLES: Record<UserRole, string> = {
  OFFICER: 'Teller / Officer',
  AUDITOR: 'Internal Auditor',
  BRANCH_MANAGER: 'Branch Manager',
  SUPER_ADMIN: 'Group Chief Auditor',
};

function AppWorkspace() {
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string>('');
  const [selectedBranchId, setSelectedBranchId] = useState<string>('ALL');
  const [dateFilter, setDateFilter] = useState<string>('ALL');
  const [activeView, setActiveView] = useState<ActiveView>('COMMAND_CENTER');
  const [activeTab, setActiveTab] = useState<AuditTab>('ALL');
  const [activeRole, setActiveRole] = useState<UserRole>('AUDITOR');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [setupModalMode, setSetupModalMode] = useState<'NEW_TENANT' | 'EDIT_TENANT' | 'NEW_BRANCH' | null>(null);

  // Live workspace state (strictly empty until user creates/logs/uploads or loads from Firestore)
  const [receipts, setReceipts] = useState<DailyReceipt[]>([]);
  const [statementUploads, setStatementUploads] = useState<StatementUpload[]>([]);
  const [statementLines, setStatementLines] = useState<StatementLine[]>([]);
  const [runs, setRuns] = useState<ReconciliationRun[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  const [selectedReceiptId, setSelectedReceiptId] = useState<string | null>(null);
  const [prefillReceiptLine, setPrefillReceiptLine] = useState<{
    amount: number;
    date: string;
    nipSessionId?: string;
    referenceCode?: string;
    paymentChannel?: PaymentChannel;
    narration: string;
  } | null>(null);

  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [syncLoading, setSyncLoading] = useState(false);
  const [authMessage, setAuthMessage] = useState<string | null>(null);

  const activeOrg = useMemo(
    () => organizations.find((o) => o.id === activeOrgId) ?? organizations[0] ?? null,
    [organizations, activeOrgId]
  );

  // Listen to Firebase Auth and load user's real MFB organizations from Firestore
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);

      if (!user) {
        return;
      }

      setSyncLoading(true);
      void (async () => {
        try {
          const cloudOrgs = await fetchUserOrganizations(user);
          if (cloudOrgs.length > 0) {
            setOrganizations(cloudOrgs);
            setActiveOrgId((prev) =>
              cloudOrgs.some((o) => o.id === prev) ? prev : cloudOrgs[0].id
            );
          }
        } catch (err: unknown) {
          setAuthMessage(
            err instanceof Error ? err.message : 'Unable to load cloud organizations.'
          );
        } finally {
          setSyncLoading(false);
        }
      })();
    });
    return unsub;
  }, []);

  // Load selected organization's live ledger from Firestore when authenticated
  useEffect(() => {
    if (!authReady || !firebaseUser || !activeOrgId) return;

    let cancelled = false;
    setSyncLoading(true);
    void (async () => {
      try {
        const snapshot = await fetchOrganizationLedger(activeOrgId);
        if (cancelled) return;
        setReceipts((prev) => [
          ...snapshot.receipts,
          ...prev.filter((r) => r.organizationId !== activeOrgId),
        ]);
        setStatementUploads((prev) => [
          ...snapshot.statementUploads,
          ...prev.filter((u) => u.organizationId !== activeOrgId),
        ]);
        setStatementLines((prev) => [
          ...snapshot.statementLines,
          ...prev.filter((l) => l.organizationId !== activeOrgId),
        ]);
        setRuns((prev) => [
          ...snapshot.runs,
          ...prev.filter((r) => r.organizationId !== activeOrgId),
        ]);
        setAuditLogs((prev) => [
          ...snapshot.auditLogs,
          ...prev.filter((a) => a.organizationId !== activeOrgId),
        ]);
      } catch (err: unknown) {
        if (!cancelled) {
          setAuthMessage(
            err instanceof Error ? err.message : 'Failed to load ledger from Firestore.'
          );
        }
      } finally {
        if (!cancelled) setSyncLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authReady, firebaseUser, activeOrgId]);

  const branchNamesById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const org of organizations) {
      for (const b of org.branches) {
        map[b.id] = b.name;
      }
    }
    return map;
  }, [organizations]);

  const availableDates = useMemo(() => {
    if (!activeOrg) return [];
    const set = new Set<string>();
    for (const r of receipts) {
      if (r.organizationId === activeOrg.id && r.transactionDate) {
        set.add(r.transactionDate);
      }
    }
    for (const l of statementLines) {
      if (l.organizationId === activeOrg.id && l.txDate) {
        set.add(l.txDate);
      }
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a));
  }, [activeOrg, receipts, statementLines]);

  const availableMonths = useMemo(() => {
    const months = new Set<string>();
    for (const d of availableDates) {
      if (d.length >= 7) months.add(d.slice(0, 7));
    }
    return Array.from(months).sort((a, b) => b.localeCompare(a));
  }, [availableDates]);

  const matchesDateFilter = (dateStr: string) => {
    if (dateFilter === 'ALL') return true;
    if (dateFilter.startsWith('MONTH:')) {
      const ym = dateFilter.slice('MONTH:'.length);
      return dateStr.startsWith(ym);
    }
    return dateStr === dateFilter;
  };

  const orgReceipts = useMemo(() => {
    if (!activeOrg) return [];
    return receipts.filter((r) => {
      if (r.organizationId !== activeOrg.id) return false;
      if (selectedBranchId !== 'ALL' && r.branchId !== selectedBranchId) return false;
      if (!matchesDateFilter(r.transactionDate)) return false;
      return true;
    });
  }, [receipts, activeOrg, selectedBranchId, dateFilter]);

  const orgLines = useMemo(() => {
    if (!activeOrg) return [];
    return statementLines.filter((l) => {
      if (l.organizationId !== activeOrg.id) return false;
      if (!matchesDateFilter(l.txDate)) return false;
      return true;
    });
  }, [statementLines, activeOrg, dateFilter]);

  const orgUploads = useMemo(() => {
    if (!activeOrg) return [];
    return statementUploads.filter((u) => u.organizationId === activeOrg.id);
  }, [statementUploads, activeOrg]);

  const orgLogs = useMemo(() => {
    if (!activeOrg) return [];
    return auditLogs.filter((a) => a.organizationId === activeOrg.id);
  }, [auditLogs, activeOrg]);

  const activeRun = useMemo(() => {
    if (!activeOrg) return null;
    return runs.find((r) => r.organizationId === activeOrg.id) ?? null;
  }, [runs, activeOrg]);

  const stats = useMemo(
    () => computeAuditStats(orgReceipts, orgLines),
    [orgReceipts, orgLines]
  );

  const selectedReceipt = useMemo(
    () => receipts.find((r) => r.id === selectedReceiptId) ?? null,
    [receipts, selectedReceiptId]
  );

  const matchedCreditLine = useMemo(() => {
    if (!selectedReceipt?.matchedStatementLineId) return null;
    return (
      statementLines.find((l) => l.id === selectedReceipt.matchedStatementLineId) ??
      null
    );
  }, [selectedReceipt, statementLines]);

  const reversalDebitLine = useMemo(() => {
    if (!selectedReceipt) return null;
    if (selectedReceipt.reversalDebitLineId) {
      return (
        statementLines.find((l) => l.id === selectedReceipt.reversalDebitLineId) ??
        null
      );
    }
    if (selectedReceipt.matchedStatementLineId) {
      return (
        statementLines.find(
          (l) =>
            l.isReversal &&
            l.reversalOfLineId === selectedReceipt.matchedStatementLineId
        ) ?? null
      );
    }
    return null;
  }, [selectedReceipt, statementLines]);

  const unclaimedCreditsForDrawer = useMemo(() => {
    if (!activeOrg) return [];
    return statementLines.filter(
      (l) =>
        l.organizationId === activeOrg.id &&
        l.credit > 0 &&
        l.claimStatus === 'UNCLAIMED'
    );
  }, [statementLines, activeOrg]);

  const currentActorName =
    firebaseUser?.displayName || firebaseUser?.email || ROLE_TITLES[activeRole];
  const currentActorId = firebaseUser?.uid || `local_${activeRole.toLowerCase()}`;

  const appendAuditLog = (entry: Omit<AuditLogEntry, 'id' | 'createdAt'>) => {
    const fullEntry: AuditLogEntry = {
      ...entry,
      id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
    };
    setAuditLogs((prev) => [fullEntry, ...prev]);
    if (activeOrg) {
      void persistAuditLogToFirestore(activeOrg.id, fullEntry).catch((err) => {
        setAuthMessage(err instanceof Error ? err.message : 'Audit log sync failed.');
      });
    }
  };

  const handleCreateTenant = async (payload: {
    name: string;
    rcNumber: string;
    planTier: PlanTier;
    modeLabel: 'Internal Module' | 'SaaS Portal';
    initialBranchName: string;
    initialBranchCode: string;
  }) => {
    const slug = payload.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 28);
    const orgId = `org_${slug || 'mfb'}_${Date.now().toString(36)}`;
    const branchId = `br_${payload.initialBranchCode
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .slice(0, 16)}_${Date.now().toString(36).slice(-4)}`;

    const newOrg: Organization = {
      id: orgId,
      name: payload.name,
      rcNumber: payload.rcNumber,
      planTier: payload.planTier,
      modeLabel: payload.modeLabel,
      branches: [
        {
          id: branchId,
          organizationId: orgId,
          name: payload.initialBranchName,
          code: payload.initialBranchCode,
        },
      ],
    };

    if (firebaseUser) {
      await persistOrganizationToFirestore(firebaseUser, newOrg);
    }

    setOrganizations((prev) => [...prev, newOrg]);
    setActiveOrgId(newOrg.id);
    setSelectedBranchId('ALL');
    setDateFilter('ALL');
    setActiveView('COMMAND_CENTER');
  };

  const handleUpdateTenant = async (payload: {
    name: string;
    rcNumber: string;
    planTier: PlanTier;
    modeLabel: 'Internal Module' | 'SaaS Portal';
  }) => {
    if (!activeOrg) return;
    const updated: Organization = { ...activeOrg, ...payload };
    if (firebaseUser) {
      await updateOrganizationInFirestore(updated);
    }
    setOrganizations((prev) =>
      prev.map((o) => (o.id === activeOrg.id ? updated : o))
    );
  };

  const handleDeleteTenant = async () => {
    if (!activeOrg) return;
    const targetId = activeOrg.id;
    if (firebaseUser) {
      await deleteOrganizationFromFirestore(targetId);
    }
    const remaining = organizations.filter((o) => o.id !== targetId);
    setOrganizations(remaining);
    setActiveOrgId(remaining[0]?.id ?? '');
    setReceipts((prev) => prev.filter((r) => r.organizationId !== targetId));
    setStatementUploads((prev) => prev.filter((u) => u.organizationId !== targetId));
    setStatementLines((prev) => prev.filter((l) => l.organizationId !== targetId));
    setRuns((prev) => prev.filter((r) => r.organizationId !== targetId));
    setAuditLogs((prev) => prev.filter((a) => a.organizationId !== targetId));
    setSelectedBranchId('ALL');
    setDateFilter('ALL');
  };

  const handleCreateBranch = async (payload: { name: string; code: string }) => {
    if (!activeOrg) return;
    const branchId = `br_${payload.code
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .slice(0, 16)}_${Date.now().toString(36).slice(-4)}`;

    const newBranch: Branch = {
      id: branchId,
      organizationId: activeOrg.id,
      name: payload.name,
      code: payload.code,
    };

    if (firebaseUser) {
      await persistBranchToFirestore(activeOrg.id, newBranch);
    }

    setOrganizations((prev) =>
      prev.map((o) =>
        o.id === activeOrg.id
          ? { ...o, branches: [...o.branches, newBranch] }
          : o
      )
    );
  };

  const handleLogReceipt = (input: {
    branchId: string;
    customerName: string;
    paidByName: string;
    paymentChannel: PaymentChannel;
    expectedAmount: number;
    transactionDate: string;
    nipSessionId: string;
    referenceCode: string;
    aiExtracted: boolean;
  }) => {
    if (!activeOrg) {
      return { ok: false, error: 'Create an MFB workspace before logging receipts.' };
    }

    const tenantReceipts = receipts.filter((r) => r.organizationId === activeOrg.id);
    const dup = checkDuplicateClaim(
      {
        nipSessionId: input.nipSessionId || undefined,
        referenceCode: input.referenceCode || undefined,
      },
      tenantReceipts
    );

    if (dup.isDuplicate) {
      appendAuditLog({
        organizationId: activeOrg.id,
        actorUserId: currentActorId,
        actorName: currentActorName,
        actorRole: activeRole,
        entityType: 'RECEIPT',
        entityId: dup.existingReceiptId ?? 'duplicate',
        action: 'DUPLICATE_BLOCKED',
        reasonNote:
          dup.reason ??
          `Blocked duplicate reuse of reference ${input.nipSessionId || input.referenceCode}.`,
      });
      return {
        ok: false,
        error: dup.reason,
        duplicateCustomer: dup.existingCustomerName,
      };
    }

    const resolvedBranchId = input.branchId || activeOrg.branches[0]?.id || 'br_main';
    const newReceipt: DailyReceipt = {
      id: `rec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      organizationId: activeOrg.id,
      branchId: resolvedBranchId,
      loggedByUserId: currentActorId,
      loggedByName: currentActorName,
      customerName: input.customerName,
      paidByName: input.paidByName || undefined,
      paymentChannel: input.paymentChannel,
      expectedAmount: input.expectedAmount,
      transactionDate: input.transactionDate,
      nipSessionId: input.nipSessionId || undefined,
      referenceCode: input.referenceCode || undefined,
      aiExtracted: input.aiExtracted,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };

    // Run Stage 1 matching against currently loaded statement lines for immediate verification
    const orgExistingLines = statementLines.filter(
      (l) => l.organizationId === activeOrg.id
    );
    const otherLines = statementLines.filter(
      (l) => l.organizationId !== activeOrg.id
    );
    const otherReceipts = receipts.filter((r) => r.organizationId !== activeOrg.id);

    const stage1 = runStage1Reconciliation(
      [newReceipt, ...tenantReceipts],
      orgExistingLines
    );
    const processedNew = stage1.receipts.find((r) => r.id === newReceipt.id) ?? newReceipt;

    setReceipts([...stage1.receipts, ...otherReceipts]);
    setStatementLines([...stage1.lines, ...otherLines]);
    void persistReceiptToFirestore(activeOrg.id, processedNew).catch((err) => {
      setAuthMessage(err instanceof Error ? err.message : 'Receipt sync failed.');
    });

    if (processedNew.matchedStatementLineId) {
      void persistStatementLineClaimToFirestore(
        activeOrg.id,
        processedNew.matchedStatementLineId,
        processedNew.id
      ).catch(() => undefined);
    }

    appendAuditLog({
      organizationId: activeOrg.id,
      actorUserId: currentActorId,
      actorName: currentActorName,
      actorRole: activeRole,
      entityType: 'RECEIPT',
      entityId: processedNew.id,
      action: 'RECEIPT_LOGGED',
      reasonNote: `Logged ₦${processedNew.expectedAmount.toLocaleString('en-NG')} (${
        PAYMENT_CHANNEL_LABELS[input.paymentChannel]
      }) for ${processedNew.customerName}${
        processedNew.aiExtracted ? ' [AI OCR]' : ''
      } — immediate Stage 1 status: ${processedNew.status}.`,
    });

    return { ok: true, matchedStatus: processedNew.status };
  };

  const handleBulkImportReceipts = (
    branchId: string,
    rows: ParsedTellerClientRow[]
  ) => {
    if (!activeOrg || rows.length === 0) {
      return { importedCount: 0, verifiedCount: 0, reversedCount: 0, blockedCount: 0 };
    }

    const resolvedBranchId = branchId || activeOrg.branches[0]?.id || 'br_main';
    const existingTenantReceipts = receipts.filter(
      (r) => r.organizationId === activeOrg.id
    );
    const otherReceipts = receipts.filter((r) => r.organizationId !== activeOrg.id);
    const orgExistingLines = statementLines.filter(
      (l) => l.organizationId === activeOrg.id
    );
    const otherLines = statementLines.filter(
      (l) => l.organizationId !== activeOrg.id
    );

    const workingTenantReceipts = [...existingTenantReceipts];
    const newlyCreatedIds: string[] = [];
    let blockedCount = 0;
    const nowIso = new Date().toISOString();

    rows.forEach((row, idx) => {
      const dup = checkDuplicateClaim(
        {
          nipSessionId: row.nipSessionId,
          referenceCode: row.referenceCode,
        },
        workingTenantReceipts
      );
      if (dup.isDuplicate) {
        blockedCount += 1;
        return;
      }

      const id = `rec_${Date.now().toString(36)}_${idx.toString(36)}_${Math.random()
        .toString(36)
        .slice(2, 5)}`;
      const item: DailyReceipt = {
        id,
        organizationId: activeOrg.id,
        branchId: resolvedBranchId,
        loggedByUserId: currentActorId,
        loggedByName: currentActorName,
        customerName: row.customerName,
        paidByName: row.paidByName,
        paymentChannel: row.paymentChannel,
        expectedAmount: row.expectedAmount,
        transactionDate: row.transactionDate,
        nipSessionId: row.nipSessionId,
        referenceCode: row.referenceCode,
        aiExtracted: false,
        status: 'PENDING',
        createdAt: nowIso,
      };
      workingTenantReceipts.unshift(item);
      newlyCreatedIds.push(id);
    });

    const stage1 = runStage1Reconciliation(workingTenantReceipts, orgExistingLines);
    const newIdSet = new Set(newlyCreatedIds);
    const importedProcessed = stage1.receipts.filter((r) => newIdSet.has(r.id));

    setReceipts([...stage1.receipts, ...otherReceipts]);
    setStatementLines([...stage1.lines, ...otherLines]);

    for (const rec of importedProcessed) {
      void persistReceiptToFirestore(activeOrg.id, rec).catch(() => undefined);
      if (rec.matchedStatementLineId) {
        void persistStatementLineClaimToFirestore(
          activeOrg.id,
          rec.matchedStatementLineId,
          rec.id
        ).catch(() => undefined);
      }
    }

    const verifiedCount = importedProcessed.filter(
      (r) => r.status === 'VERIFIED' || r.status === 'OVERRIDDEN'
    ).length;
    const reversedCount = importedProcessed.filter(
      (r) => r.status === 'REVERSED'
    ).length;

    appendAuditLog({
      organizationId: activeOrg.id,
      actorUserId: currentActorId,
      actorName: currentActorName,
      actorRole: activeRole,
      entityType: 'RECEIPT',
      entityId: `bulk_${Date.now().toString(36)}`,
      action: 'RECEIPT_LOGGED',
      reasonNote: `Bulk imported ${importedProcessed.length} Teller client payments across channels (${verifiedCount} verified, ${reversedCount} reversed, ${blockedCount} duplicate blocked).`,
    });

    return {
      importedCount: importedProcessed.length,
      verifiedCount,
      reversedCount,
      blockedCount,
    };
  };

  const handleResolveException = (params: {
    receiptId: string;
    action: 'CONFIRM_REVERSAL' | 'MANUAL_OVERRIDE' | 'REJECT_CLAIM';
    note: string;
    overrideCreditLineId?: string | null;
  }) => {
    if (!activeOrg) return;
    const nowIso = new Date().toISOString();

    const nextStatus: DailyReceipt['status'] =
      params.action === 'CONFIRM_REVERSAL'
        ? 'REVERSED'
        : params.action === 'MANUAL_OVERRIDE'
        ? 'OVERRIDDEN'
        : 'REJECTED';

    setReceipts((prev) =>
      prev.map((r) => {
        if (r.id !== params.receiptId) return r;
        return {
          ...r,
          status: nextStatus,
          matchedStatementLineId:
            params.action === 'MANUAL_OVERRIDE' && params.overrideCreditLineId
              ? params.overrideCreditLineId
              : r.matchedStatementLineId,
          auditNote: params.note,
          resolvedByName: currentActorName,
          resolvedAt: nowIso,
        };
      })
    );

    if (params.action === 'MANUAL_OVERRIDE' && params.overrideCreditLineId) {
      setStatementLines((prev) =>
        prev.map((l) =>
          l.id === params.overrideCreditLineId
            ? { ...l, claimStatus: 'CLAIMED', claimedByReceiptId: params.receiptId }
            : l
        )
      );
      void persistStatementLineClaimToFirestore(
        activeOrg.id,
        params.overrideCreditLineId,
        params.receiptId
      ).catch(() => undefined);
    }

    void persistReceiptResolutionToFirestore(
      activeOrg.id,
      params.receiptId,
      nextStatus,
      params.note,
      currentActorName,
      nowIso,
      params.overrideCreditLineId
    ).catch((err) => {
      setAuthMessage(err instanceof Error ? err.message : 'Resolution sync failed.');
    });

    appendAuditLog({
      organizationId: activeOrg.id,
      actorUserId: currentActorId,
      actorName: currentActorName,
      actorRole: activeRole,
      entityType: 'RECEIPT',
      entityId: params.receiptId,
      action: params.action,
      reasonNote: params.note,
    });

    setSelectedReceiptId(null);
  };

  const handleRunReconciliation = async (params: {
    parsed: ParsedStatementResult;
    fileName: string;
    accountNumberMasked: string;
  }) => {
    if (!activeOrg) {
      throw new Error('Create an MFB workspace before running reconciliation.');
    }

    const uploadId = params.parsed.lines[0]?.statementUploadId ?? `upl_${Date.now()}`;
    const targetBranchId =
      selectedBranchId === 'ALL'
        ? activeOrg.branches[0]?.id ?? 'br_main'
        : selectedBranchId;

    const newUpload: StatementUpload = {
      id: uploadId,
      organizationId: activeOrg.id,
      branchId: targetBranchId,
      uploadedByUserId: currentActorId,
      uploadedByName: currentActorName,
      bankName: params.parsed.detectedBank,
      accountNumberMasked: params.accountNumberMasked,
      periodStart: params.parsed.periodStart,
      periodEnd: params.parsed.periodEnd,
      fileName: params.fileName,
      fileHash: params.parsed.fileHash,
      rowCount: params.parsed.lines.length,
      uploadedAt: new Date().toISOString(),
    };

    const bankAccountKey = (params.accountNumberMasked || params.parsed.detectedBank).trim();
    const taggedLines: StatementLine[] = params.parsed.lines.map((l) => ({
      ...l,
      bankAccountKey: l.bankAccountKey || bankAccountKey,
    }));

    const hasPeriodBounds = Boolean(params.parsed.periodStart && params.parsed.periodEnd);
    const isInScopeReceipt = (r: DailyReceipt) => {
      if (r.organizationId !== activeOrg.id) return false;
      if (selectedBranchId !== 'ALL' && r.branchId !== selectedBranchId) return false;
      if (r.bankAccountKey && r.bankAccountKey !== bankAccountKey) return false;
      if (hasPeriodBounds && r.transactionDate) {
        const afterStart = daysBetween(params.parsed.periodStart, r.transactionDate);
        const beforeEnd = daysBetween(r.transactionDate, params.parsed.periodEnd);
        if (afterStart < -2 || beforeEnd < -2) return false;
      }
      return true;
    };

    const scopedReceipts = receipts.filter(isInScopeReceipt);
    const scopedIds = new Set(scopedReceipts.map((r) => r.id));
    const untouchedReceipts = receipts.filter((r) => !scopedIds.has(r.id));

    const isSameBankBucket = (l: StatementLine) =>
      l.organizationId === activeOrg.id &&
      (l.bankAccountKey
        ? l.bankAccountKey === bankAccountKey
        : l.bankName === params.parsed.detectedBank);
    const preservedLines = statementLines.filter((l) => !isSameBankBucket(l));

    // Reset only non-locked in-scope receipts to PENDING before fresh reconciliation
    const resetReceipts: DailyReceipt[] = scopedReceipts.map((r) =>
      r.status === 'OVERRIDDEN' || r.status === 'REJECTED'
        ? r
        : {
            ...r,
            status: 'PENDING',
            matchedStatementLineId: null,
            reversalDebitLineId: null,
          }
    );

    let finalReceipts: DailyReceipt[];
    let finalLines: StatementLine[];
    let stage1ClearedCount = 0;
    let stage2ProcessedCount = 0;
    let aiError: string | undefined;

    try {
      const queued = await postApiJson<{
        jobId: string;
        status: string;
      }>(
        '/api/v1/audit/reconcile',
        {
          organizationId: activeOrg.id,
          branchId: targetBranchId,
          bankFormat: params.parsed.detectedBank,
          bankAccountKey,
          statementUploadId: uploadId,
          statementLines: taggedLines,
          receipts: resetReceipts,
          useAi: true,
        },
        { timeoutMs: 60_000 }
      );

      type JobPollResponse = {
        status: 'queued' | 'processing' | 'completed' | 'failed';
        error?: string | null;
        aiWarning?: string | null;
        result?: {
          receipts: DailyReceipt[];
          statementLines: StatementLine[];
          stage1ClearedCount: number;
          stage2ProcessedCount: number;
          aiWarning?: string | null;
        } | null;
      };

      const deadline = Date.now() + 5 * 60_000;
      let job: JobPollResponse | null = null;
      while (Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 600));
        job = await getApiJson<JobPollResponse>(`/api/v1/audit/jobs/${queued.jobId}`, {
          timeoutMs: 30_000,
        });
        if (job.status === 'completed' || job.status === 'failed') break;
      }

      if (!job || job.status !== 'completed' || !job.result) {
        throw new Error(
          job?.error || 'Reconciliation job did not complete before timeout.'
        );
      }

      finalReceipts = job.result.receipts;
      finalLines = job.result.statementLines;
      stage1ClearedCount = job.result.stage1ClearedCount;
      stage2ProcessedCount = job.result.stage2ProcessedCount;
      aiError = job.result.aiWarning ?? job.aiWarning ?? undefined;
    } catch (err: unknown) {
      // Graceful offline/local Stage 1 fallback so upload still succeeds
      const stage1 = runStage1Reconciliation(resetReceipts, taggedLines);
      finalReceipts = stage1.receipts;
      finalLines = stage1.lines;
      stage1ClearedCount = stage1.stage1ClearedIds.length;
      stage2ProcessedCount = stage1.unmatchedReceiptIds.length;
      aiError =
        err instanceof Error
          ? err.message
          : 'Reconciliation API unavailable — ran local Stage 1 matching only.';
    }

    const updatedStats = computeAuditStats(finalReceipts, finalLines);
    const scoredReceipts = finalReceipts.filter(
      (r) => typeof r.aiConfidence === 'number'
    );
    const computedAvgConfidence =
      scoredReceipts.length > 0
        ? Math.round(
            (scoredReceipts.reduce((sum, r) => sum + (r.aiConfidence ?? 0), 0) /
              scoredReceipts.length) *
              10
          ) / 10
        : 0;

    const newRun: ReconciliationRun = {
      id: `run_${Date.now().toString(36)}`,
      organizationId: activeOrg.id,
      statementUploadId: uploadId,
      branchId: newUpload.branchId,
      runByUserId: currentActorId,
      runByName: currentActorName,
      periodStart: params.parsed.periodStart,
      periodEnd: params.parsed.periodEnd,
      totalReceipts: updatedStats.totalLoggedCount,
      verifiedCount: updatedStats.verifiedCount,
      reversedCount: updatedStats.reversedCount,
      unverifiedCount: updatedStats.unverifiedCount,
      unclaimedCreditsCount: updatedStats.unclaimedCount,
      stage1ClearedCount,
      stage2ProcessedCount,
      aiConfidenceAvg: computedAvgConfidence,
      status: 'COMPLETED',
      signedOffByName: null,
      signedOffAt: null,
      createdAt: new Date().toISOString(),
    };

    setStatementUploads((prev) => [newUpload, ...prev]);
    setReceipts([...finalReceipts, ...untouchedReceipts]);
    setStatementLines([...finalLines, ...preservedLines]);
    setRuns((prev) => [
      newRun,
      ...prev.filter((r) => r.organizationId !== activeOrg.id),
    ]);

    void persistStatementBatchToFirestore({
      orgId: activeOrg.id,
      upload: newUpload,
      lines: finalLines,
      run: newRun,
      updatedReceipts: finalReceipts,
    }).catch((err) => {
      setAuthMessage(err instanceof Error ? err.message : 'Statement sync failed.');
    });

    appendAuditLog({
      organizationId: activeOrg.id,
      actorUserId: currentActorId,
      actorName: 'KoboClear Two-Stage Engine',
      actorRole: 'ENGINE',
      entityType: 'RUN',
      entityId: newRun.id,
      action: 'AI_MATCHED',
      reasonNote: `Reconciled ${params.fileName}: Stage 1 cleared ${stage1ClearedCount}, Stage 2 evaluated ${stage2ProcessedCount}, flagged ${updatedStats.reversedCount} reversals.`,
    });

    return {
      stage1Cleared: stage1ClearedCount,
      stage2Processed: stage2ProcessedCount,
      reversedCount: updatedStats.reversedCount,
      aiError,
    };
  };

  const handleSignOffPeriod = (note: string) => {
    if (!activeOrg || !activeRun) return;
    const nowIso = new Date().toISOString();

    setRuns((prev) =>
      prev.map((r) =>
        r.id === activeRun.id
          ? {
              ...r,
              status: 'SIGNED_OFF',
              signedOffByName: currentActorName,
              signedOffAt: nowIso,
            }
          : r
      )
    );

    void persistRunSignOffToFirestore(
      activeOrg.id,
      activeRun.id,
      currentActorName,
      nowIso
    ).catch((err) => {
      setAuthMessage(err instanceof Error ? err.message : 'Sign-off sync failed.');
    });

    appendAuditLog({
      organizationId: activeOrg.id,
      actorUserId: currentActorId,
      actorName: currentActorName,
      actorRole: activeRole,
      entityType: 'RUN',
      entityId: activeRun.id,
      action: 'MANAGER_SIGNOFF',
      reasonNote: note,
    });
  };

  const handleGoogleSignIn = async () => {
    setAuthMessage(null);
    try {
      const cred = await signInWithGoogle();
      // If user created an organization locally before signing in and has none in cloud, sync it up
      if (cred.user && organizations.length > 0) {
        const cloudOrgs = await fetchUserOrganizations(cred.user);
        if (cloudOrgs.length === 0) {
          for (const localOrg of organizations) {
            await persistOrganizationToFirestore(cred.user, localOrg);
          }
        }
      }
    } catch (err: unknown) {
      setAuthMessage(
        err instanceof Error ? err.message : 'Google Sign-In was cancelled or blocked.'
      );
    }
  };

  const handleSignOut = async () => {
    await signOutUser();
    setOrganizations([]);
    setActiveOrgId('');
    setReceipts([]);
    setStatementUploads([]);
    setStatementLines([]);
    setRuns([]);
    setAuditLogs([]);
    setSelectedBranchId('ALL');
    setDateFilter('ALL');
  };

  const navItems: Array<{
    id: ActiveView;
    label: string;
    icon: React.FC<{ className?: string }>;
  }> = [
    { id: 'COMMAND_CENTER', label: 'Audit Command Center', icon: LayoutDashboard },
    { id: 'RECEIPT_INTAKE', label: 'Teller Client Intake', icon: ReceiptText },
    { id: 'STATEMENT_INGESTION', label: 'Monthly Statement', icon: FileSpreadsheet },
    { id: 'AUDIT_TRAIL', label: 'Audit Trail & Sign-Off', icon: ClipboardCheck },
  ];

  const viewTitles: Record<ActiveView, string> = {
    COMMAND_CENTER: 'Audit Command Center',
    RECEIPT_INTAKE: 'Teller Client Payment Intake',
    STATEMENT_INGESTION: 'Monthly Statement Ingestion & Preview',
    AUDIT_TRAIL: 'Audit Trail & Manager Sign-Off',
  };

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/50 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Fixed 240px Navy Left Sidebar */}
      <aside
        className={`fixed lg:sticky top-0 left-0 z-50 h-screen w-[240px] shrink-0 bg-slate-900 text-slate-100 flex flex-col justify-between transition-transform duration-200 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div className="p-5 space-y-6 overflow-y-auto">
          {/* Brand */}
          <div className="flex items-center justify-between">
            <span className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap">
              KoboClear Recon
            </span>
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              aria-label="Close navigation menu"
              className="lg:hidden p-1 text-slate-400 hover:text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Multi-Tenant Selector */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="tenant-org-select"
                className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400"
              >
                <Building2 className="w-3.5 h-3.5" />
                MFB Tenant
              </label>
              <div className="flex items-center gap-2">
                {activeOrg && (
                  <button
                    type="button"
                    onClick={() => {
                      setSetupModalMode('EDIT_TENANT');
                      setMobileMenuOpen(false);
                    }}
                    aria-label="Manage active MFB tenant"
                    className="inline-flex items-center gap-0.5 text-[11px] font-medium text-slate-400 hover:text-white"
                  >
                    <Settings className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setSetupModalMode('NEW_TENANT');
                    setMobileMenuOpen(false);
                  }}
                  aria-label="Register new MFB tenant"
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-teal-400 hover:text-teal-300"
                >
                  <Plus className="w-3 h-3" />
                  New
                </button>
              </div>
            </div>

            {activeOrg ? (
              <>
                <select
                  id="tenant-org-select"
                  value={activeOrg.id}
                  onChange={(e) => {
                    setActiveOrgId(e.target.value);
                    setSelectedBranchId('ALL');
                    setDateFilter('ALL');
                  }}
                  className="w-full px-2.5 py-2 text-xs bg-slate-800 border border-slate-700 rounded-md text-white focus:outline-none focus:border-teal-500"
                >
                  {organizations.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </select>
                <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 tabular-mono">
                  <span className="truncate">
                    {activeOrg.modeLabel} · {activeOrg.rcNumber}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setSetupModalMode('NEW_BRANCH');
                    setMobileMenuOpen(false);
                  }}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-300 hover:text-white transition-colors"
                >
                  <GitBranch className="w-3 h-3 text-teal-400" />
                  Add Branch ({activeOrg.branches.length})
                </button>
              </>
            ) : (
              <div className="px-2.5 py-2 text-xs bg-slate-800/70 border border-slate-700 rounded-md text-slate-400">
                No workspace registered
              </div>
            )}
          </div>

          {/* Navigation Links */}
          <nav aria-label="Main navigation" className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={!activeOrg}
                  onClick={() => {
                    setActiveView(item.id);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-md text-xs font-medium transition-colors text-left whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                    isActive && activeOrg
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 shrink-0 ${
                      isActive && activeOrg ? 'text-teal-400' : 'text-slate-400'
                    }`}
                  />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Segregation of Duties Role Switcher */}
          <div className="pt-4 border-t border-slate-800 space-y-1.5">
            <label
              htmlFor="rbac-role-select"
              className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400"
            >
              <Shield className="w-3.5 h-3.5" />
              Active Audit Role
            </label>
            <select
              id="rbac-role-select"
              value={activeRole}
              onChange={(e) => setActiveRole(e.target.value as UserRole)}
              className="w-full px-2.5 py-2 text-xs bg-slate-800 border border-slate-700 rounded-md text-white focus:outline-none focus:border-teal-500"
            >
              <option value="OFFICER">Teller / Officer (Log Only)</option>
              <option value="AUDITOR">Auditor (Resolve & Run)</option>
              <option value="BRANCH_MANAGER">Branch Manager (Sign-Off)</option>
            </select>
          </div>
        </div>

        {/* User Profile & Firebase Sync Footer */}
        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="flex items-center gap-2.5">
            {firebaseUser?.photoURL ? (
              <img
                src={firebaseUser.photoURL}
                alt="Signed-in user profile"
                referrerPolicy="no-referrer"
                className="w-8 h-8 rounded-full object-cover border border-slate-700 shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-slate-300 shrink-0">
                <UserIcon className="w-4 h-4" />
              </div>
            )}
            <div className="min-w-0">
              <div className="text-xs font-medium text-white truncate">
                {firebaseUser?.displayName || ROLE_TITLES[activeRole]}
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                {firebaseUser?.email || 'Local Session'}
              </div>
            </div>
          </div>

          {firebaseUser ? (
            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-300 bg-slate-800 rounded-md hover:bg-slate-700 hover:text-white transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out Cloud Sync
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleGoogleSignIn()}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-slate-800 border border-slate-700 rounded-md hover:bg-slate-700 transition-colors"
            >
              <LogIn className="w-3.5 h-3.5" />
              Sign in with Google
            </button>
          )}
          {authMessage && (
            <p className="text-[11px] text-amber-300 leading-snug">{authMessage}</p>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Sticky 64px Top Bar */}
        <header className="sticky top-0 z-30 h-16 bg-white border-b border-slate-200 px-4 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 rounded-md text-slate-600 hover:bg-slate-100"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-lg sm:text-[20px] font-semibold text-slate-900 truncate">
              {activeOrg ? viewTitles[activeView] : 'Workspace Setup'}
            </h1>
            {syncLoading && (
              <Loader2
                aria-label="Syncing workspace"
                className="w-4 h-4 text-teal-600 animate-spin shrink-0"
              />
            )}
          </div>

          {activeOrg && (
            <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
              {/* Branch Switcher */}
              <div className="hidden sm:block">
                <label htmlFor="topbar-branch-select" className="sr-only">
                  Filter by Branch
                </label>
                <select
                  id="topbar-branch-select"
                  value={selectedBranchId}
                  onChange={(e) => setSelectedBranchId(e.target.value)}
                  className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-md text-slate-700 focus:outline-none focus:border-teal-600"
                >
                  <option value="ALL">All Branches ({activeOrg.branches.length})</option>
                  {activeOrg.branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Dynamic Monthly / Daily Period Picker */}
              <div className="hidden md:block">
                <label htmlFor="topbar-date-select" className="sr-only">
                  Filter by Statement Month or Date
                </label>
                <select
                  id="topbar-date-select"
                  value={dateFilter}
                  onChange={(e) => setDateFilter(e.target.value)}
                  className="px-3 py-1.5 text-xs font-medium tabular-mono bg-slate-50 border border-slate-200 rounded-md text-slate-700 focus:outline-none focus:border-teal-600"
                >
                  <option value="ALL">All Periods</option>
                  {availableMonths.length > 0 && (
                    <optgroup label="Monthly Statement Periods">
                      {availableMonths.map((ym) => (
                        <option key={`m_${ym}`} value={`MONTH:${ym}`}>
                          Month: {ym}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {availableDates.length > 0 && (
                    <optgroup label="Single Dates">
                      {availableDates.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              {/* Primary CTA */}
              <button
                type="button"
                onClick={() => setActiveView('STATEMENT_INGESTION')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
                Upload Statement
              </button>
            </div>
          )}
        </header>

        {/* Active View Viewport */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {!activeOrg ? (
            <TenantSetupModal
              mode="ONBOARDING"
              isSignedIn={Boolean(firebaseUser)}
              authLoading={syncLoading}
              authMessage={authMessage}
              onGoogleSignIn={() => void handleGoogleSignIn()}
              onCreateTenant={handleCreateTenant}
            />
          ) : (
            <>
              {activeView === 'COMMAND_CENTER' && (
                <AuditCommandCenter
                  receipts={orgReceipts}
                  statementLines={orgLines}
                  stats={stats}
                  branchNamesById={branchNamesById}
                  activeTab={activeTab}
                  onTabChange={setActiveTab}
                  onSelectReceipt={(r) => setSelectedReceiptId(r.id)}
                  onSelectUnclaimedLine={(line) => {
                    setPrefillReceiptLine({
                      amount: line.credit,
                      date: line.txDate,
                      nipSessionId: line.extractedSessionId,
                      referenceCode: line.extractedReference,
                      paymentChannel: line.paymentChannel,
                      narration: line.narration,
                    });
                    setActiveView('RECEIPT_INTAKE');
                  }}
                  onOpenStatementIngestion={() => setActiveView('STATEMENT_INGESTION')}
                  onOpenReceiptIntake={() => setActiveView('RECEIPT_INTAKE')}
                />
              )}

              {activeView === 'RECEIPT_INTAKE' && (
                <ReceiptIntakeView
                  branches={activeOrg.branches}
                  defaultBranchId={
                    selectedBranchId === 'ALL'
                      ? activeOrg.branches[0]?.id ?? ''
                      : selectedBranchId
                  }
                  recentReceipts={orgReceipts}
                  prefillLine={prefillReceiptLine}
                  onClearPrefill={() => setPrefillReceiptLine(null)}
                  onLogReceipt={handleLogReceipt}
                  onBulkImportReceipts={handleBulkImportReceipts}
                />
              )}

              {activeView === 'STATEMENT_INGESTION' && (
                <StatementIngestionView
                  organizationId={activeOrg.id}
                  branchId={
                    selectedBranchId === 'ALL'
                      ? activeOrg.branches[0]?.name ?? activeOrg.name
                      : branchNamesById[selectedBranchId] ?? selectedBranchId
                  }
                  existingUploads={orgUploads}
                  onRunReconciliation={handleRunReconciliation}
                  onViewCommandCenter={() => setActiveView('COMMAND_CENTER')}
                />
              )}

              {activeView === 'AUDIT_TRAIL' && (
                <AuditTrailView
                  org={activeOrg}
                  run={activeRun}
                  stats={stats}
                  receipts={orgReceipts}
                  lines={orgLines}
                  auditLogs={orgLogs}
                  activeRole={activeRole}
                  onSignOffPeriod={handleSignOffPeriod}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* View 4: 560px Exception Resolver Slide-Over Drawer */}
      <ExceptionResolverDrawer
        receipt={selectedReceipt}
        matchedCreditLine={matchedCreditLine}
        reversalDebitLine={reversalDebitLine}
        unclaimedCredits={unclaimedCreditsForDrawer}
        activeRole={activeRole}
        isPeriodLocked={activeRun?.status === 'SIGNED_OFF'}
        onClose={() => setSelectedReceiptId(null)}
        onResolve={handleResolveException}
      />

      {/* Tenant / Branch Creation & Management Modal */}
      {setupModalMode && (
        <TenantSetupModal
          mode={setupModalMode}
          activeOrg={activeOrg}
          isSignedIn={Boolean(firebaseUser)}
          onCreateTenant={handleCreateTenant}
          onUpdateTenant={handleUpdateTenant}
          onDeleteTenant={handleDeleteTenant}
          onCreateBranch={handleCreateBranch}
          onClose={() => setSetupModalMode(null)}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppWorkspace />
    </ErrorBoundary>
  );
}
