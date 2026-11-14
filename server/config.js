/* ============================================================
   Kudasai Hostings — fixed configuration
   The admin panel is locked to one specific account.
   ============================================================ */

export const PRIMARY_ADMIN_EMAIL = (process.env.PRIMARY_ADMIN_EMAIL || 'kudasaidxd@gmail.com').trim().toLowerCase();
export const PRIMARY_ADMIN_USERNAME = process.env.PRIMARY_ADMIN_USERNAME || 'kudasaidxd';
export const PRIMARY_ADMIN_PASSWORD = process.env.PRIMARY_ADMIN_PASSWORD || 'project64';

/** True only for the one account allowed to open the admin panel. */
export function isAdminUser(user) {
  if (!user || user.role !== 'admin') return false;
  return String(user.email || '').trim().toLowerCase() === PRIMARY_ADMIN_EMAIL;
}
