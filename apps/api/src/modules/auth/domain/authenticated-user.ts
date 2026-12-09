export type UserRole = 'customer' | 'admin' | 'ops';

export interface AuthenticatedUser {
  userId: bigint;
  role: UserRole;
}
