// Applies a verified OIDC identity to the user store: find, link or provision the account, map roles, sync teams.
import { createExternalUser, listUsers, recordExternalLogin, type User, type UserRole } from '@/lib/user-store'
import { syncIdpTeams } from '@/lib/team-store'
import { emailDomainAllowed, mappedRole, resolveOidcAccount, type OidcIdentity, type OidcSettings } from '@/lib/oidc'

export type SignInResult = { ok: true; user: User; created: boolean; linked: boolean } | { ok: false; reason: string }

export function applyOidcIdentity(identity: OidcIdentity, s: OidcSettings): SignInResult {
  if (!emailDomainAllowed(identity.email, s.oidcAllowedDomains)) return { ok: false, reason: 'domain_not_allowed' }
  const decision = resolveOidcAccount(identity, listUsers(), s)
  if (decision.action === 'deny') return { ok: false, reason: decision.reason }

  const role = mappedRole(identity.groups, s.oidcRoleMapping, s.oidcDefaultRole)
  let user: User
  if (decision.action === 'create') {
    const initialRole = role ?? (['viewer', 'editor', 'admin'].includes(s.oidcDefaultRole) ? s.oidcDefaultRole as UserRole : 'viewer')
    const created = createExternalUser({ email: identity.email, name: identity.name, role: initialRole, externalId: identity.sub })
    user = recordExternalLogin(created.id, { externalId: identity.sub })
  } else {
    // Without a group mapping, existing users keep the role an admin gave them.
    user = recordExternalLogin(decision.user.id, { externalId: identity.sub, name: identity.name, ...(role ? { role } : {}) })
  }
  syncIdpTeams(user.id, identity.groups)
  return { ok: true, user, created: decision.action === 'create', linked: decision.action === 'link' }
}
