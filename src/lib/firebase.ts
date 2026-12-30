import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type {
  AuditLogEntry,
  Branch,
  DailyReceipt,
  Organization,
  ReconciliationRun,
  StatementLine,
  StatementUpload,
} from '../types/recon';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export const signInWithGoogle = () => signInWithPopup(auth, googleProvider);
export const signOutUser = () => signOut(auth);

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'id_record';
}

function toIsoString(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    return val;
  }
  return new Date().toISOString();
}

export async function fetchUserOrganizations(user: User): Promise<Organization[]> {
  if (!user.emailVerified) return [];
  const path = 'organizations';
  try {
    const q = query(
      collection(db, 'organizations'),
      where('ownerId', '==', user.uid),
      limit(50)
    );
    const snap = await getDocs(q);
    const orgs: Organization[] = [];

    const LEGACY_SEED_ORG_IDS = new Set(['org_apex_mfb', 'org_odua_mfb']);

    for (const orgDoc of snap.docs) {
      const data = orgDoc.data();
      const orgId = orgDoc.id;

      // Remove any leftover seeded pilot organizations persisted by an earlier build
      if (LEGACY_SEED_ORG_IDS.has(orgId)) {
        try {
          await deleteDoc(orgDoc.ref);
        } catch (cleanupErr) {
          console.debug('Legacy pilot organization cleanup skipped:', orgId, cleanupErr);
        }
        continue;
      }

      const brQuery = query(
        collection(db, 'organizations', orgId, 'branches'),
        where('organizationId', '==', orgId),
        limit(100)
      );
      const brSnap = await getDocs(brQuery);
      const branches: Branch[] = brSnap.docs.map((b) => {
        const bd = b.data();
        return {
          id: b.id,
          organizationId: orgId,
          name: String(bd.name ?? ''),
          code: String(bd.code ?? ''),
        };
      });

      orgs.push({
        id: orgId,
        name: String(data.name ?? ''),
        rcNumber: String(data.rcNumber ?? ''),
        planTier: (data.planTier as Organization['planTier']) ?? 'INTERNAL',
        modeLabel:
          data.modeLabel === 'SaaS Portal' ? 'SaaS Portal' : 'Internal Module',
        branches,
      });
    }

    return orgs;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface TenantLedgerSnapshot {
  receipts: DailyReceipt[];
  statementUploads: StatementUpload[];
  statementLines: StatementLine[];
  runs: ReconciliationRun[];
  auditLogs: AuditLogEntry[];
}

export async function fetchOrganizationLedger(
  orgId: string
): Promise<TenantLedgerSnapshot> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    return {
      receipts: [],
      statementUploads: [],
      statementLines: [],
      runs: [],
      auditLogs: [],
    };
  }

  const safeOrg = sanitizeId(orgId);

  try {
    const [recSnap, uplSnap, lineSnap, runSnap, logSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'organizations', safeOrg, 'receipts'),
          where('organizationId', '==', safeOrg),
          limit(500)
        )
      ),
      getDocs(
        query(
          collection(db, 'organizations', safeOrg, 'statementUploads'),
          where('organizationId', '==', safeOrg),
          limit(100)
        )
      ),
      getDocs(
        query(
          collection(db, 'organizations', safeOrg, 'statementLines'),
          where('organizationId', '==', safeOrg),
          limit(1000)
        )
      ),
      getDocs(
        query(
          collection(db, 'organizations', safeOrg, 'reconciliationRuns'),
          where('organizationId', '==', safeOrg),
          limit(50)
        )
      ),
      getDocs(
        query(
          collection(db, 'organizations', safeOrg, 'auditLogs'),
          where('organizationId', '==', safeOrg),
          limit(300)
        )
      ),
    ]);

    const receipts: DailyReceipt[] = recSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          organizationId: safeOrg,
          branchId: String(data.branchId ?? ''),
          loggedByUserId: String(data.loggedByUserId ?? ''),
          loggedByName: String(data.loggedByName ?? ''),
          customerName: String(data.customerName ?? ''),
          customerAccountMasked: data.customerAccountMasked
            ? String(data.customerAccountMasked)
            : undefined,
          paidByName: data.paidByName ? String(data.paidByName) : undefined,
          paymentChannel: (data.paymentChannel as DailyReceipt['paymentChannel']) ?? 'BANK_TRANSFER',
          expectedAmount: Number(data.expectedAmount ?? 0),
          transactionDate: String(data.transactionDate ?? ''),
          nipSessionId: data.nipSessionId ? String(data.nipSessionId) : undefined,
          referenceCode: data.referenceCode ? String(data.referenceCode) : undefined,
          aiExtracted: Boolean(data.aiExtracted),
          status: (data.status as DailyReceipt['status']) ?? 'PENDING',
          matchedStatementLineId: data.matchedStatementLineId
            ? String(data.matchedStatementLineId)
            : null,
          reversalDebitLineId: data.reversalDebitLineId
            ? String(data.reversalDebitLineId)
            : null,
          matchStage:
            (data.matchStage as DailyReceipt['matchStage']) ?? null,
          aiConfidence:
            typeof data.aiConfidence === 'number' ? data.aiConfidence : null,
          aiExplanation: data.aiExplanation ? String(data.aiExplanation) : null,
          auditNote: data.auditNote ? String(data.auditNote) : null,
          resolvedByName: data.resolvedByName
            ? String(data.resolvedByName)
            : null,
          resolvedAt: data.resolvedAt ? String(data.resolvedAt) : null,
          createdAt: toIsoString(data.createdAt),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const statementUploads: StatementUpload[] = uplSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          organizationId: safeOrg,
          branchId: String(data.branchId ?? ''),
          uploadedByUserId: String(data.uploadedByUserId ?? ''),
          uploadedByName: String(data.uploadedByName ?? ''),
          bankName: (data.bankName as StatementUpload['bankName']) ?? 'GENERIC',
          accountNumberMasked: String(data.accountNumberMasked ?? ''),
          periodStart: String(data.periodStart ?? ''),
          periodEnd: String(data.periodEnd ?? ''),
          fileName: String(data.fileName ?? ''),
          fileHash: String(data.fileHash ?? ''),
          rowCount: Number(data.rowCount ?? 0),
          uploadedAt: toIsoString(data.uploadedAt),
        };
      })
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));

    const statementLines: StatementLine[] = lineSnap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        organizationId: safeOrg,
        statementUploadId: String(data.statementUploadId ?? ''),
        bankName: (data.bankName as StatementLine['bankName']) ?? 'GENERIC',
        paymentChannel: (data.paymentChannel as StatementLine['paymentChannel']) ?? undefined,
        txDate: String(data.txDate ?? ''),
        txTime: data.txTime ? String(data.txTime) : undefined,
        valueDate: String(data.valueDate ?? data.txDate ?? ''),
        narration: String(data.narration ?? ''),
        normalizedNarration: String(data.normalizedNarration ?? ''),
        debit: Number(data.debit ?? 0),
        credit: Number(data.credit ?? 0),
        runningBalance: Number(data.runningBalance ?? 0),
        extractedSessionId: data.extractedSessionId
          ? String(data.extractedSessionId)
          : undefined,
        extractedReference: data.extractedReference
          ? String(data.extractedReference)
          : undefined,
        isReversal: Boolean(data.isReversal),
        reversalOfLineId: data.reversalOfLineId
          ? String(data.reversalOfLineId)
          : null,
        claimStatus: (data.claimStatus as StatementLine['claimStatus']) ?? 'UNCLAIMED',
        claimedByReceiptId: data.claimedByReceiptId
          ? String(data.claimedByReceiptId)
          : null,
      };
    });

    const runs: ReconciliationRun[] = runSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          organizationId: safeOrg,
          statementUploadId: String(data.statementUploadId ?? ''),
          branchId: String(data.branchId ?? ''),
          runByUserId: String(data.runByUserId ?? ''),
          runByName: String(data.runByName ?? ''),
          periodStart: String(data.periodStart ?? ''),
          periodEnd: String(data.periodEnd ?? ''),
          totalReceipts: Number(data.totalReceipts ?? 0),
          verifiedCount: Number(data.verifiedCount ?? 0),
          reversedCount: Number(data.reversedCount ?? 0),
          unverifiedCount: Number(data.unverifiedCount ?? 0),
          unclaimedCreditsCount: Number(data.unclaimedCreditsCount ?? 0),
          stage1ClearedCount: Number(data.stage1ClearedCount ?? 0),
          stage2ProcessedCount: Number(data.stage2ProcessedCount ?? 0),
          aiConfidenceAvg: Number(data.aiConfidenceAvg ?? 0),
          status: (data.status as ReconciliationRun['status']) ?? 'COMPLETED',
          signedOffByName: data.signedOffByName
            ? String(data.signedOffByName)
            : null,
          signedOffAt: data.signedOffAt ? String(data.signedOffAt) : null,
          createdAt: toIsoString(data.createdAt),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const auditLogs: AuditLogEntry[] = logSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          organizationId: safeOrg,
          actorUserId: String(data.actorUserId ?? ''),
          actorName: String(data.actorName ?? ''),
          actorRole: (data.actorRole as AuditLogEntry['actorRole']) ?? 'AUDITOR',
          entityType: (data.entityType as AuditLogEntry['entityType']) ?? 'RECEIPT',
          entityId: String(data.entityId ?? ''),
          action: (data.action as AuditLogEntry['action']) ?? 'RECEIPT_LOGGED',
          reasonNote: String(data.reasonNote ?? ''),
          createdAt: toIsoString(data.createdAt),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return {
      receipts,
      statementUploads,
      statementLines,
      runs,
      auditLogs,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `organizations/${safeOrg}`);
  }
}

export async function persistOrganizationToFirestore(
  user: User,
  org: Organization
): Promise<void> {
  if (!user.emailVerified) return;
  const orgId = sanitizeId(org.id);
  const firstBranch = org.branches[0];

  try {
    await setDoc(doc(db, 'organizations', orgId), {
      name: org.name.trim().slice(0, 140),
      rcNumber: org.rcNumber.trim().slice(0, 40),
      planTier: org.planTier,
      modeLabel: org.modeLabel,
      ownerId: user.uid,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `organizations/${orgId}`);
  }

  try {
    await setDoc(doc(db, 'organizations', orgId, 'members', user.uid), {
      userId: user.uid,
      displayName: (user.displayName ?? user.email ?? 'Workspace Owner').slice(0, 120),
      branchId: sanitizeId(firstBranch?.id ?? 'br_hq'),
      role: 'BRANCH_MANAGER',
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `organizations/${orgId}/members/${user.uid}`
    );
  }

  for (const branch of org.branches) {
    await persistBranchToFirestore(orgId, branch);
  }

  try {
    await setDoc(doc(db, 'users', user.uid), {
      uid: user.uid,
      email: (user.email ?? 'user@organization.local').slice(0, 254),
      fullName: (user.displayName ?? user.email ?? 'Workspace User').slice(0, 120),
      defaultOrgId: orgId,
      createdAt: serverTimestamp(),
    });
  } catch {
    // Profile already exists with immutable createdAt; update defaultOrgId instead
    try {
      await updateDoc(doc(db, 'users', user.uid), {
        fullName: (user.displayName ?? user.email ?? 'Workspace User').slice(0, 120),
        defaultOrgId: orgId,
      });
    } catch (err) {
      console.debug('User profile update skipped:', err);
    }
  }
}

export async function updateOrganizationInFirestore(
  org: Organization
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const orgId = sanitizeId(org.id);
  const path = `organizations/${orgId}`;
  try {
    await updateDoc(doc(db, 'organizations', orgId), {
      name: org.name.trim().slice(0, 140),
      rcNumber: org.rcNumber.trim().slice(0, 40),
      planTier: org.planTier,
      modeLabel: org.modeLabel,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteOrganizationFromFirestore(
  orgId: string
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const path = `organizations/${safeOrg}`;
  try {
    await deleteDoc(doc(db, 'organizations', safeOrg));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function persistBranchToFirestore(
  orgId: string,
  branch: Branch
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const safeBranch = sanitizeId(branch.id);
  const path = `organizations/${safeOrg}/branches/${safeBranch}`;
  try {
    await setDoc(doc(db, 'organizations', safeOrg, 'branches', safeBranch), {
      organizationId: safeOrg,
      name: branch.name.trim().slice(0, 120),
      code: branch.code.trim().slice(0, 24),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistReceiptToFirestore(
  orgId: string,
  receipt: DailyReceipt
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const safeId = sanitizeId(receipt.id);
  const path = `organizations/${safeOrg}/receipts/${safeId}`;
  try {
    await setDoc(doc(db, 'organizations', safeOrg, 'receipts', safeId), {
      organizationId: safeOrg,
      branchId: sanitizeId(receipt.branchId),
      loggedByUserId: user.uid,
      loggedByName: receipt.loggedByName.slice(0, 120),
      customerName: receipt.customerName.slice(0, 140),
      ...(receipt.customerAccountMasked
        ? { customerAccountMasked: receipt.customerAccountMasked.slice(0, 24) }
        : {}),
      ...(receipt.paidByName ? { paidByName: receipt.paidByName.slice(0, 140) } : {}),
      ...(receipt.paymentChannel ? { paymentChannel: receipt.paymentChannel } : {}),
      expectedAmount: receipt.expectedAmount,
      transactionDate: receipt.transactionDate.slice(0, 10),
      ...(receipt.nipSessionId ? { nipSessionId: receipt.nipSessionId.slice(0, 40) } : {}),
      ...(receipt.referenceCode ? { referenceCode: receipt.referenceCode.slice(0, 64) } : {}),
      aiExtracted: Boolean(receipt.aiExtracted),
      status: receipt.status,
      ...(receipt.matchedStatementLineId
        ? { matchedStatementLineId: receipt.matchedStatementLineId.slice(0, 128) }
        : {}),
      ...(receipt.reversalDebitLineId
        ? { reversalDebitLineId: receipt.reversalDebitLineId.slice(0, 128) }
        : {}),
      ...(receipt.matchStage ? { matchStage: receipt.matchStage } : {}),
      ...(typeof receipt.aiConfidence === 'number'
        ? { aiConfidence: receipt.aiConfidence }
        : {}),
      ...(receipt.aiExplanation
        ? { aiExplanation: receipt.aiExplanation.slice(0, 500) }
        : {}),
      ...(receipt.auditNote ? { auditNote: receipt.auditNote.slice(0, 500) } : {}),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistReceiptResolutionToFirestore(
  orgId: string,
  receiptId: string,
  status: DailyReceipt['status'],
  auditNote: string,
  resolvedByName: string,
  resolvedAt: string,
  matchedStatementLineId?: string | null
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const safeId = sanitizeId(receiptId);
  const path = `organizations/${safeOrg}/receipts/${safeId}`;
  try {
    await updateDoc(doc(db, 'organizations', safeOrg, 'receipts', safeId), {
      status,
      auditNote: auditNote.slice(0, 500),
      resolvedByName: resolvedByName.slice(0, 120),
      resolvedAt: resolvedAt.slice(0, 40),
      ...(matchedStatementLineId
        ? { matchedStatementLineId: matchedStatementLineId.slice(0, 128) }
        : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistStatementBatchToFirestore(params: {
  orgId: string;
  upload: StatementUpload;
  lines: StatementLine[];
  run: ReconciliationRun;
  updatedReceipts: DailyReceipt[];
}): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(params.orgId);
  const safeUploadId = sanitizeId(params.upload.id);
  const uploadPath = `organizations/${safeOrg}/statementUploads/${safeUploadId}`;

  // 1. Create StatementUpload first (required by exists() guard on lines & runs)
  try {
    await setDoc(doc(db, 'organizations', safeOrg, 'statementUploads', safeUploadId), {
      organizationId: safeOrg,
      branchId: sanitizeId(params.upload.branchId),
      uploadedByUserId: user.uid,
      uploadedByName: params.upload.uploadedByName.slice(0, 120),
      bankName: params.upload.bankName.slice(0, 40),
      accountNumberMasked: params.upload.accountNumberMasked.slice(0, 24),
      periodStart: params.upload.periodStart.slice(0, 10),
      periodEnd: params.upload.periodEnd.slice(0, 10),
      fileName: params.upload.fileName.slice(0, 200),
      fileHash: params.upload.fileHash.slice(0, 128),
      rowCount: Math.max(0, Math.floor(params.upload.rowCount)),
      uploadedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, uploadPath);
  }

  // 2. Write StatementLines in chunks (<= 400 per batch)
  const chunkSize = 400;
  for (let i = 0; i < params.lines.length; i += chunkSize) {
    const chunk = params.lines.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const line of chunk) {
      const safeLineId = sanitizeId(line.id);
      batch.set(doc(db, 'organizations', safeOrg, 'statementLines', safeLineId), {
        organizationId: safeOrg,
        statementUploadId: safeUploadId,
        bankName: line.bankName.slice(0, 40),
        ...(line.paymentChannel ? { paymentChannel: line.paymentChannel } : {}),
        txDate: line.txDate.slice(0, 10),
        ...(line.txTime ? { txTime: line.txTime.slice(0, 24) } : {}),
        ...(line.valueDate ? { valueDate: line.valueDate.slice(0, 10) } : {}),
        narration: line.narration.slice(0, 500) || 'Transaction',
        ...(line.normalizedNarration
          ? { normalizedNarration: line.normalizedNarration.slice(0, 500) }
          : {}),
        debit: Math.max(0, line.debit),
        credit: Math.max(0, line.credit),
        runningBalance: line.runningBalance,
        ...(line.extractedSessionId
          ? { extractedSessionId: line.extractedSessionId.slice(0, 40) }
          : {}),
        ...(line.extractedReference
          ? { extractedReference: line.extractedReference.slice(0, 64) }
          : {}),
        isReversal: Boolean(line.isReversal),
        ...(line.reversalOfLineId
          ? { reversalOfLineId: line.reversalOfLineId.slice(0, 128) }
          : {}),
        claimStatus: line.claimStatus,
        ...(line.claimedByReceiptId
          ? { claimedByReceiptId: line.claimedByReceiptId.slice(0, 128) }
          : {}),
        createdAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.WRITE,
        `organizations/${safeOrg}/statementLines`
      );
    }
  }

  // 3. Create ReconciliationRun
  const safeRunId = sanitizeId(params.run.id);
  try {
    await setDoc(doc(db, 'organizations', safeOrg, 'reconciliationRuns', safeRunId), {
      organizationId: safeOrg,
      statementUploadId: safeUploadId,
      branchId: sanitizeId(params.run.branchId),
      runByUserId: user.uid,
      runByName: params.run.runByName.slice(0, 120),
      periodStart: params.run.periodStart.slice(0, 10),
      periodEnd: params.run.periodEnd.slice(0, 10),
      totalReceipts: Math.max(0, Math.floor(params.run.totalReceipts)),
      verifiedCount: Math.max(0, Math.floor(params.run.verifiedCount)),
      reversedCount: Math.max(0, Math.floor(params.run.reversedCount)),
      unverifiedCount: Math.max(0, Math.floor(params.run.unverifiedCount)),
      unclaimedCreditsCount: Math.max(0, Math.floor(params.run.unclaimedCreditsCount)),
      stage1ClearedCount: Math.max(0, Math.floor(params.run.stage1ClearedCount)),
      stage2ProcessedCount: Math.max(0, Math.floor(params.run.stage2ProcessedCount)),
      aiConfidenceAvg: Math.min(100, Math.max(0, params.run.aiConfidenceAvg)),
      status: params.run.status,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `organizations/${safeOrg}/reconciliationRuns/${safeRunId}`
    );
  }

  // 4. Update reconciled receipts
  for (const r of params.updatedReceipts) {
    const safeRecId = sanitizeId(r.id);
    try {
      await updateDoc(doc(db, 'organizations', safeOrg, 'receipts', safeRecId), {
        status: r.status,
        ...(r.matchedStatementLineId
          ? { matchedStatementLineId: r.matchedStatementLineId.slice(0, 128) }
          : {}),
        ...(r.reversalDebitLineId
          ? { reversalDebitLineId: r.reversalDebitLineId.slice(0, 128) }
          : {}),
        ...(r.matchStage ? { matchStage: r.matchStage } : {}),
        ...(typeof r.aiConfidence === 'number'
          ? { aiConfidence: r.aiConfidence }
          : {}),
        ...(r.aiExplanation ? { aiExplanation: r.aiExplanation.slice(0, 500) } : {}),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      console.debug('Receipt reconciliation sync skipped:', safeRecId, err);
    }
  }
}

export async function persistRunSignOffToFirestore(
  orgId: string,
  runId: string,
  signedOffByName: string,
  signedOffAt: string
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const safeRunId = sanitizeId(runId);
  const path = `organizations/${safeOrg}/reconciliationRuns/${safeRunId}`;
  try {
    await updateDoc(doc(db, 'organizations', safeOrg, 'reconciliationRuns', safeRunId), {
      status: 'SIGNED_OFF',
      signedOffByUserId: user.uid,
      signedOffByName: signedOffByName.slice(0, 120),
      signedOffAt: signedOffAt.slice(0, 40),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistStatementLineClaimToFirestore(
  orgId: string,
  lineId: string,
  receiptId: string
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const safeLineId = sanitizeId(lineId);
  const path = `organizations/${safeOrg}/statementLines/${safeLineId}`;
  try {
    await updateDoc(doc(db, 'organizations', safeOrg, 'statementLines', safeLineId), {
      claimStatus: 'CLAIMED',
      claimedByReceiptId: sanitizeId(receiptId),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistAuditLogToFirestore(
  orgId: string,
  entry: AuditLogEntry
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeOrg = sanitizeId(orgId);
  const safeId = sanitizeId(entry.id);
  const path = `organizations/${safeOrg}/auditLogs/${safeId}`;
  try {
    await setDoc(doc(db, 'organizations', safeOrg, 'auditLogs', safeId), {
      organizationId: safeOrg,
      actorUserId: user.uid,
      actorName: entry.actorName.slice(0, 120),
      actorRole: entry.actorRole,
      entityType: entry.entityType,
      entityId: sanitizeId(entry.entityId),
      action: entry.action,
      reasonNote: entry.reasonNote.slice(0, 500),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
