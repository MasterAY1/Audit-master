import React, { useState } from 'react';
import { Building2, GitBranch, LogIn, ShieldCheck, Trash2, X } from 'lucide-react';
import type { Organization, PlanTier } from '../types/recon';

interface CreateTenantPayload {
  name: string;
  rcNumber: string;
  planTier: PlanTier;
  modeLabel: 'Internal Module' | 'SaaS Portal';
  initialBranchName: string;
  initialBranchCode: string;
}

interface UpdateTenantPayload {
  name: string;
  rcNumber: string;
  planTier: PlanTier;
  modeLabel: 'Internal Module' | 'SaaS Portal';
}

interface TenantSetupModalProps {
  mode: 'ONBOARDING' | 'NEW_TENANT' | 'EDIT_TENANT' | 'NEW_BRANCH';
  activeOrg?: Organization | null;
  isSignedIn: boolean;
  authLoading?: boolean;
  authMessage?: string | null;
  onGoogleSignIn?: () => void;
  onCreateTenant?: (payload: CreateTenantPayload) => Promise<void> | void;
  onUpdateTenant?: (payload: UpdateTenantPayload) => Promise<void> | void;
  onDeleteTenant?: () => Promise<void> | void;
  onCreateBranch?: (payload: { name: string; code: string }) => Promise<void> | void;
  onClose?: () => void;
}

export const TenantSetupModal: React.FC<TenantSetupModalProps> = ({
  mode,
  activeOrg,
  isSignedIn,
  authLoading = false,
  authMessage,
  onGoogleSignIn,
  onCreateTenant,
  onUpdateTenant,
  onDeleteTenant,
  onCreateBranch,
  onClose,
}) => {
  const [orgName, setOrgName] = useState(mode === 'EDIT_TENANT' ? activeOrg?.name ?? '' : '');
  const [rcNumber, setRcNumber] = useState(mode === 'EDIT_TENANT' ? activeOrg?.rcNumber ?? '' : '');
  const [deploymentMode, setDeploymentMode] = useState<'INTERNAL' | 'SAAS'>(
    mode === 'EDIT_TENANT' && activeOrg?.modeLabel === 'SaaS Portal' ? 'SAAS' : 'INTERNAL'
  );
  const [branchName, setBranchName] = useState('');
  const [branchCode, setBranchCode] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleTenantSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = orgName.trim();
    const trimmedRc = rcNumber.trim();
    const trimmedBranch = branchName.trim();
    const trimmedCode = branchCode.trim().toUpperCase();

    if (trimmedName.length < 2) {
      setErrorMsg('Institution name must be at least 2 characters.');
      return;
    }
    if (trimmedRc.length < 2) {
      setErrorMsg('Enter a valid CAC / CBN registration number.');
      return;
    }
    if (trimmedBranch.length < 2) {
      setErrorMsg('Primary branch name must be at least 2 characters.');
      return;
    }
    if (trimmedCode.length < 2) {
      setErrorMsg('Branch code must be at least 2 characters.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreateTenant?.({
        name: trimmedName,
        rcNumber: trimmedRc,
        planTier: deploymentMode === 'INTERNAL' ? 'INTERNAL' : 'ENTERPRISE',
        modeLabel: deploymentMode === 'INTERNAL' ? 'Internal Module' : 'SaaS Portal',
        initialBranchName: trimmedBranch,
        initialBranchCode: trimmedCode,
      });
      onClose?.();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to register MFB workspace.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleBranchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedBranch = branchName.trim();
    const trimmedCode = branchCode.trim().toUpperCase();

    if (trimmedBranch.length < 2) {
      setErrorMsg('Branch name must be at least 2 characters.');
      return;
    }
    if (trimmedCode.length < 2) {
      setErrorMsg('Branch code must be at least 2 characters.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreateBranch?.({ name: trimmedBranch, code: trimmedCode });
      onClose?.();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add branch.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const trimmedName = orgName.trim();
    const trimmedRc = rcNumber.trim();
    if (trimmedName.length < 2) {
      setErrorMsg('Institution name must be at least 2 characters.');
      return;
    }
    if (trimmedRc.length < 2) {
      setErrorMsg('Enter a valid CAC / CBN registration number.');
      return;
    }
    setSubmitting(true);
    try {
      await onUpdateTenant?.({
        name: trimmedName,
        rcNumber: trimmedRc,
        planTier: deploymentMode === 'INTERNAL' ? 'INTERNAL' : 'ENTERPRISE',
        modeLabel: deploymentMode === 'INTERNAL' ? 'Internal Module' : 'SaaS Portal',
      });
      onClose?.();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update tenant.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await onDeleteTenant?.();
      onClose?.();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete tenant.');
    } finally {
      setSubmitting(false);
    }
  };

  if (mode === 'EDIT_TENANT' && activeOrg) {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-tenant-title"
        onClick={onClose}
      >
        <div
          className="w-full max-w-lg bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Building2 className="w-4 h-4 text-teal-600" />
              <h2 id="edit-tenant-title" className="text-base font-semibold text-slate-900">
                Manage MFB Tenant
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close manage tenant dialog"
              className="p-1.5 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <form onSubmit={(e) => void handleUpdateSubmit(e)} className="p-6 space-y-4" noValidate>
            {errorMsg && (
              <div role="alert" className="p-3 rounded bg-red-50 border border-red-200 text-xs text-red-800">
                {errorMsg}
              </div>
            )}

            <div>
              <label htmlFor="edit-org-name" className="block text-xs font-semibold text-slate-700 mb-1.5">
                Institution Name <span className="text-red-600">*</span>
              </label>
              <input
                id="edit-org-name"
                type="text"
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                required
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="edit-rc-number" className="block text-xs font-semibold text-slate-700 mb-1.5">
                  CAC / CBN Registration No. <span className="text-red-600">*</span>
                </label>
                <input
                  id="edit-rc-number"
                  type="text"
                  value={rcNumber}
                  onChange={(e) => setRcNumber(e.target.value)}
                  className="w-full px-3 py-2 text-sm tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                  required
                />
              </div>

              <div>
                <label htmlFor="edit-deploy-mode" className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Deployment Mode
                </label>
                <select
                  id="edit-deploy-mode"
                  value={deploymentMode}
                  onChange={(e) => setDeploymentMode(e.target.value as 'INTERNAL' | 'SAAS')}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                >
                  <option value="INTERNAL">Internal Module (Tenant #1)</option>
                  <option value="SAAS">SaaS Portal (External MFB)</option>
                </select>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
              {!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 hover:text-red-900"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete Tenant
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleDelete()}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 rounded-md hover:bg-red-700 disabled:opacity-50"
                  >
                    Confirm Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="text-xs text-slate-600 hover:text-slate-900"
                  >
                    Cancel
                  </button>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 disabled:opacity-50"
                >
                  {submitting ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    );
  }

  if (mode === 'NEW_BRANCH') {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-branch-title"
        onClick={onClose}
      >
        <div
          className="w-full max-w-md bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-teal-600" />
              <h2 id="add-branch-title" className="text-base font-semibold text-slate-900">
                Add Operational Branch
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close add branch dialog"
              className="p-1.5 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <form onSubmit={(e) => void handleBranchSubmit(e)} className="p-6 space-y-4" noValidate>
            {activeOrg && (
              <p className="text-xs text-slate-600">
                Adding branch under <span className="font-semibold text-slate-900">{activeOrg.name}</span>.
              </p>
            )}

            {errorMsg && (
              <div role="alert" className="p-3 rounded bg-red-50 border border-red-200 text-xs text-red-800">
                {errorMsg}
              </div>
            )}

            <div>
              <label htmlFor="new-branch-name" className="block text-xs font-semibold text-slate-700 mb-1.5">
                Branch Name <span className="text-red-600">*</span>
              </label>
              <input
                id="new-branch-name"
                type="text"
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="Enter branch location name"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                required
              />
            </div>

            <div>
              <label htmlFor="new-branch-code" className="block text-xs font-semibold text-slate-700 mb-1.5">
                Branch Code <span className="text-red-600">*</span>
              </label>
              <input
                id="new-branch-code"
                type="text"
                value={branchCode}
                onChange={(e) => setBranchCode(e.target.value)}
                placeholder="Enter short branch code"
                className="w-full px-3 py-2 text-sm tabular-mono uppercase bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
                required
              />
            </div>

            <div className="pt-2 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 disabled:opacity-50"
              >
                {submitting ? 'Saving...' : 'Add Branch'}
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  const formContent = (
    <form onSubmit={(e) => void handleTenantSubmit(e)} className="space-y-4" noValidate>
      {errorMsg && (
        <div role="alert" className="p-3 rounded bg-red-50 border border-red-200 text-xs text-red-800">
          {errorMsg}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label htmlFor="tenant-org-name" className="block text-xs font-semibold text-slate-700 mb-1.5">
            Microfinance Bank / Institution Name <span className="text-red-600">*</span>
          </label>
          <input
            id="tenant-org-name"
            type="text"
            value={orgName}
            onChange={(e) => setOrgName(e.target.value)}
            placeholder="Enter MFB legal name"
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
            required
          />
        </div>

        <div>
          <label htmlFor="tenant-rc-number" className="block text-xs font-semibold text-slate-700 mb-1.5">
            CAC / CBN Registration No. <span className="text-red-600">*</span>
          </label>
          <input
            id="tenant-rc-number"
            type="text"
            value={rcNumber}
            onChange={(e) => setRcNumber(e.target.value)}
            placeholder="RC-000000"
            className="w-full px-3 py-2 text-sm tabular-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
            required
          />
        </div>

        <div>
          <label htmlFor="tenant-deploy-mode" className="block text-xs font-semibold text-slate-700 mb-1.5">
            Deployment Mode
          </label>
          <select
            id="tenant-deploy-mode"
            value={deploymentMode}
            onChange={(e) => setDeploymentMode(e.target.value as 'INTERNAL' | 'SAAS')}
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
          >
            <option value="INTERNAL">Internal Module (Tenant #1)</option>
            <option value="SAAS">SaaS Portal (External MFB)</option>
          </select>
        </div>

        <div>
          <label htmlFor="tenant-branch-name" className="block text-xs font-semibold text-slate-700 mb-1.5">
            Primary Branch Name <span className="text-red-600">*</span>
          </label>
          <input
            id="tenant-branch-name"
            type="text"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            placeholder="Head Office / Branch name"
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
            required
          />
        </div>

        <div>
          <label htmlFor="tenant-branch-code" className="block text-xs font-semibold text-slate-700 mb-1.5">
            Primary Branch Code <span className="text-red-600">*</span>
          </label>
          <input
            id="tenant-branch-code"
            type="text"
            value={branchCode}
            onChange={(e) => setBranchCode(e.target.value)}
            placeholder="HQ-01"
            className="w-full px-3 py-2 text-sm tabular-mono uppercase bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-teal-600"
            required
          />
        </div>
      </div>

      <div className="pt-2 flex flex-wrap items-center justify-end gap-2.5">
        {mode === 'NEW_TENANT' && onClose && (
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={submitting}
          className="px-5 py-2.5 text-sm font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 disabled:opacity-50 transition-colors"
        >
          {submitting ? 'Creating Workspace...' : 'Create MFB Workspace'}
        </button>
      </div>
    </form>
  );

  if (mode === 'NEW_TENANT') {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-tenant-title"
        onClick={onClose}
      >
        <div
          className="w-full max-w-xl bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Building2 className="w-4 h-4 text-teal-600" />
              <h2 id="new-tenant-title" className="text-base font-semibold text-slate-900">
                Register New MFB Tenant
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close new tenant dialog"
              className="p-1.5 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="p-6">{formContent}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto py-6 sm:py-10 space-y-6">
      <section className="bg-white border border-slate-200 rounded-lg p-6 sm:p-8 space-y-6">
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-teal-700">
            <ShieldCheck className="w-4 h-4" />
            Multi-Tenant Workspace Setup
          </div>
          <h2 className="text-xl font-semibold text-slate-900">
            Register Your Microfinance Bank Workspace
          </h2>
          <p className="text-sm text-slate-600 leading-relaxed">
            No preloaded or sample records exist in this workspace. Register your institution and primary branch below, or sign in with Google to load existing cloud-synced ledgers.
          </p>
        </div>

        {!isSignedIn && onGoogleSignIn && (
          <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-xs text-slate-600 leading-relaxed">
              <div className="font-semibold text-slate-900">
                Returning MFB Team or Cloud Sync
              </div>
              Sign in with Google to restore saved MFB tenants, receipts, statements, and audit trails from Firebase.
            </div>
            <button
              type="button"
              disabled={authLoading}
              onClick={onGoogleSignIn}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <LogIn className="w-3.5 h-3.5" />
              {authLoading ? 'Loading...' : 'Sign in with Google'}
            </button>
          </div>
        )}

        {authMessage && (
          <div role="alert" className="p-3 rounded bg-amber-50 border border-amber-200 text-xs text-amber-900">
            {authMessage}
          </div>
        )}

        <div className="pt-2 border-t border-slate-100">{formContent}</div>
      </section>
    </div>
  );
};
