/** The seeded system role (always GLOBAL, see auth-service permissions.catalog.ts). */
export const SUPER_ADMIN_ROLE = 'super_admin';

interface RoleHolder {
  readonly roles?: readonly string[] | undefined;
}

const isRoleList = (s: unknown): s is readonly string[] => Array.isArray(s);

/**
 * True when the subject (an AuthUser, a service actor / caller with `roles`, or a roles list)
 * holds `super_admin`. Super Admin is exempt from maker ≠ checker checks; everyone else is not.
 */
export const isSuperAdmin = (subject?: RoleHolder | readonly string[] | null): boolean =>
  (isRoleList(subject) ? subject : subject?.roles)?.includes(SUPER_ADMIN_ROLE) === true;
