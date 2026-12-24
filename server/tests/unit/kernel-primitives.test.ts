/**
 * Unit tests: Kernel primitives (F1.1)
 *
 * Verifies the dependency-free kernel modules expose the same values and
 * behaviour as the legacy import paths (which are thin re-export shims), and
 * that the authority primitives behave as documented through both facades.
 */
import { describe, it, expect } from 'vitest';

import * as legacyCallerIdentity from '../../src/utils/caller-identity.js';
import * as kernelCallerIdentity from '../../src/kernel/auth/caller-identity.js';
import * as legacyErrorUtils from '../../src/utils/error-utils.js';
import * as kernelErrorUtils from '../../src/kernel/util/error-utils.js';
import * as legacyRegexEscape from '../../src/utils/regex-escape.js';
import * as kernelRegexEscape from '../../src/kernel/util/regex-escape.js';
import * as legacyTenantContext from '../../src/database/tenant-context.js';
import * as kernelTenantContext from '../../src/kernel/tenant/tenant-context.js';
import * as legacyContentHash from '../../src/services/infrastructure/content-hash-utils.js';
import * as kernelContentHash from '../../src/kernel/util/content-hash-utils.js';
import * as legacyAuthority from '../../src/services/authority/index.js';
import * as kernelAuthority from '../../src/kernel/authority/index.js';
import * as legacyAuthorityCaller from '../../src/services/authority/caller.js';
import * as kernelAuthorityCaller from '../../src/kernel/authority/caller.js';
import * as legacyAuthorityMatrix from '../../src/services/authority/matrix.js';
import * as kernelAuthorityMatrix from '../../src/kernel/authority/matrix.js';
import * as legacyAuthorityTypes from '../../src/services/authority/types.js';
import * as kernelAuthorityTypes from '../../src/kernel/authority/types.js';

import { DEFAULT_USER_ID as kernelDefaultUserId, DEFAULT_SHARED_ID } from '../../src/kernel/config/defaults.js';
import { DEFAULT_USER_ID as memoryScopeDefaultUserId } from '../../src/services/memory/memory-scope-service.js';
import { DEFAULT_SHARED_ID as writeScopeDefaultSharedId } from '../../src/services/memory/write-scope-policy.js';

describe('Kernel primitive shims', () => {
  it('caller-identity shim re-exports the same functions and constants as the kernel', () => {
    expect(legacyCallerIdentity.getCaller).toBe(kernelCallerIdentity.getCaller);
    expect(legacyCallerIdentity.runWithCaller).toBe(kernelCallerIdentity.runWithCaller);
    expect(legacyCallerIdentity.SAFE_DEFAULT_CALLER).toBe(kernelCallerIdentity.SAFE_DEFAULT_CALLER);
  });

  it('shares one AsyncLocalStorage instance between legacy and kernel caller paths', async () => {
    const identity = { user_id: 'shared-instance-user', trusted: false };
    const seenViaKernel = await legacyCallerIdentity.runWithCaller(identity, async () => {
      await Promise.resolve();
      return kernelCallerIdentity.getCaller();
    });
    expect(seenViaKernel).toEqual(identity);

    const seenViaLegacy = kernelCallerIdentity.runWithCaller(identity, () =>
      legacyCallerIdentity.getCaller(),
    );
    expect(seenViaLegacy).toEqual(identity);
  });

  it('error-utils shim re-exports the same functions as the kernel', () => {
    expect(legacyErrorUtils.get_error_message).toBe(kernelErrorUtils.get_error_message);
    expect(legacyErrorUtils.get_error_stack).toBe(kernelErrorUtils.get_error_stack);
    expect(kernelErrorUtils.get_error_message(new Error('boom'))).toBe('boom');
    expect(kernelErrorUtils.get_error_message('raw string')).toBe('raw string');
    expect(kernelErrorUtils.get_error_message(null)).toBe('Unknown error');
  });

  it('regex-escape shim re-exports the same function as the kernel', () => {
    expect(legacyRegexEscape.escape_regex).toBe(kernelRegexEscape.escape_regex);
    expect(kernelRegexEscape.escape_regex('a.b*c?')).toBe('a\\.b\\*c\\?');
  });

  it('tenant-context shim re-exports the same functions as the kernel', async () => {
    expect(legacyTenantContext.runWithTenant).toBe(kernelTenantContext.runWithTenant);
    expect(legacyTenantContext.getTenantContext).toBe(kernelTenantContext.getTenantContext);
    expect(legacyTenantContext.isMultiTenant).toBe(kernelTenantContext.isMultiTenant);

    const ctx = { tenant_id: 't-1', database_name: 'db-1', plan: 'pro' };
    const seen = await legacyTenantContext.runWithTenant(ctx, async () => {
      await Promise.resolve();
      return kernelTenantContext.getTenantContext();
    });
    expect(seen).toEqual(ctx);
    expect(legacyTenantContext.getTenantContext()).toBeUndefined();
  });

  it('content-hash shim re-exports the same functions as the kernel', () => {
    expect(legacyContentHash.generateContentHash).toBe(kernelContentHash.generateContentHash);
    expect(legacyContentHash.generateIdempotencyKey).toBe(kernelContentHash.generateIdempotencyKey);
    expect(legacyContentHash.stableContentHash).toBe(kernelContentHash.stableContentHash);

    const hash = kernelContentHash.stableContentHash('alice', '  hello world  ');
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toBe(kernelContentHash.stableContentHash('alice', 'hello world'));
    expect(hash).not.toBe(kernelContentHash.stableContentHash('bob', 'hello world'));

    const key = kernelContentHash.generateIdempotencyKey(
      { event_type: 'store_memory', user_id: 'alice', session_id: 's1' },
      hash,
    );
    expect(key).toBe(`s1_store_memory_${hash}`);
  });
});

describe('Kernel default constants', () => {
  it('memory-scope-service re-exports the kernel DEFAULT_USER_ID', () => {
    expect(memoryScopeDefaultUserId).toBe(kernelDefaultUserId);
    expect(kernelDefaultUserId).toBe(process.env.KATRA_USER_ID || 'katra');
  });

  it('write-scope-policy re-exports the kernel DEFAULT_SHARED_ID', () => {
    expect(writeScopeDefaultSharedId).toBe(DEFAULT_SHARED_ID);
    expect(DEFAULT_SHARED_ID).toBe('my-team');
  });
});

describe('Authority primitives via legacy and kernel facades', () => {
  const subjects = [
    'katra memory consolidation',
    'github.com/Occams-Shaver-Group/blasted',
    'nginx reverse proxy config',
    'some unknown project',
  ];

  it('exposes identical exports through both facades', () => {
    expect(legacyAuthority.inferAuthority).toBe(kernelAuthority.inferAuthority);
    expect(legacyAuthority.gateAction).toBe(kernelAuthority.gateAction);
    expect(legacyAuthority.resolveEffectiveClass).toBe(kernelAuthority.resolveEffectiveClass);
    expect(legacyAuthority.SCOPE_MATRIX).toBe(kernelAuthority.SCOPE_MATRIX);
    expect(legacyAuthority.UNKNOWN_SCOPE).toBe(kernelAuthority.UNKNOWN_SCOPE);

    expect(legacyAuthorityCaller.resolveEffectiveClass).toBe(kernelAuthorityCaller.resolveEffectiveClass);
    expect(legacyAuthorityCaller.moreRestrictive).toBe(kernelAuthorityCaller.moreRestrictive);
    expect(legacyAuthorityMatrix.matchScope).toBe(kernelAuthorityMatrix.matchScope);
    expect(legacyAuthorityTypes.CLASS_TO_AUTONOMY).toBe(kernelAuthorityTypes.CLASS_TO_AUTONOMY);
    expect(legacyAuthorityTypes.AUTONOMY_TO_CLASS).toBe(kernelAuthorityTypes.AUTONOMY_TO_CLASS);
  });

  it('gateAction and inferAuthority return identical decisions through both facades', () => {
    for (const subject of subjects) {
      const legacyDecision = legacyAuthority.gateAction(subject);
      const kernelDecision = kernelAuthority.gateAction(subject);
      expect(legacyDecision).toEqual(kernelDecision);
      expect(kernelAuthority.inferAuthority(subject)).toEqual(kernelDecision);
    }

    const selfEvolution = kernelAuthority.gateAction('katra memory consolidation');
    expect(selfEvolution.scope).toBe('Self-Evolution');
    expect(selfEvolution.autonomy).toBe('autonomous');
    expect(selfEvolution.authorityClass).toBe('A');
    expect(selfEvolution.canExecute).toBe(true);
    expect(selfEvolution.source).toBe('inferred');

    const userProject = kernelAuthority.gateAction('github.com/Occams-Shaver-Group/blasted');
    expect(userProject.scope).toBe('User Projects');
    expect(userProject.autonomy).toBe('gated');
    expect(userProject.requiresApproval).toBe(true);
    expect(userProject.canExecute).toBe(false);

    const systemConfig = kernelAuthority.gateAction('nginx reverse proxy config');
    expect(systemConfig.scope).toBe('System Config');
    expect(systemConfig.autonomy).toBe('cautious');
    expect(systemConfig.shouldInspectFirst).toBe(true);
    expect(systemConfig.canExecute).toBe(false);

    const unknown = kernelAuthority.gateAction('some unknown project');
    expect(unknown.scope).toBe('Unknown');
    expect(unknown.autonomy).toBe('gated');
    expect(unknown.source).toBe('default');
  });

  it('resolveEffectiveClass clamps declarations identically through both facades', () => {
    const untrusted = { trust: 'untrusted' as const, callerId: 'client-a' };
    const trusted = { trust: 'trusted' as const, callerId: 'admin' };

    for (const facade of [legacyAuthority, kernelAuthority]) {
      const escalated = facade.resolveEffectiveClass('A', untrusted);
      expect(escalated.effectiveClass).toBe('B');
      expect(escalated.autonomy).toBe('gated');
      expect(escalated.clamped).toBe(true);

      const noDeclared = facade.resolveEffectiveClass(undefined, untrusted);
      expect(noDeclared.effectiveClass).toBe('B');
      expect(noDeclared.clamped).toBe(false);

      const accepted = facade.resolveEffectiveClass('A', trusted);
      expect(accepted.effectiveClass).toBe('A');
      expect(accepted.autonomy).toBe('autonomous');
      expect(accepted.clamped).toBe(false);

      const restricted = facade.resolveEffectiveClass('C', trusted);
      expect(restricted.effectiveClass).toBe('C');
      expect(restricted.autonomy).toBe('cautious');
      expect(restricted.clamped).toBe(false);
    }
  });

  it('read-only and trust rules behave identically in the kernel caller module', () => {
    const untrusted = { trust: 'untrusted' as const, callerId: 'client-a' };
    const trusted = { trust: 'trusted' as const, callerId: 'admin' };

    expect(kernelAuthorityCaller.mayTakeExternalEffect('A', untrusted)).toBe(false);
    expect(kernelAuthorityCaller.mayTakeExternalEffect('A', trusted)).toBe(true);
    expect(kernelAuthorityCaller.mayTakeExternalEffect('B', trusted)).toBe(false);

    expect(() => kernelAuthorityCaller.assertCallerMayAuthorAs(untrusted, 'client-a')).not.toThrow();
    expect(() => kernelAuthorityCaller.assertCallerMayAuthorAs(untrusted, 'someone-else')).toThrow(
      /may not author/,
    );
    expect(() => kernelAuthorityCaller.assertCallerMayAuthorAs(trusted, 'someone-else')).not.toThrow();
  });
});

describe('Kernel caller identity default', () => {
  it('getCaller() with no context returns the safe default shape', () => {
    expect(kernelCallerIdentity.getCaller()).toEqual({
      user_id: kernelDefaultUserId,
      trusted: false,
      resolved: false,
    });
  });
});
