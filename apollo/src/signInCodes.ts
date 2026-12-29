import { randomBytes } from 'crypto';

// One-time codes for finished sign-ins. They live in this process's memory: a restart loses them,
// and running more than one Apollo instance needs a shared store instead.

export type SignedInUser = { id: string; username: string; email: string | null };
type SignIn = { user: SignedInUser; codeChallenge: string };

// The web app exchanges its code as soon as it loads.
export const CODE_TTL_MS = 60 * 1000;

// Far more than can be waiting at once: a code normally leaves within a second or two.
export const MAX_CODES = 1000;

const codes = new Map<string, SignIn & { expiresAt: number }>();

const isExpired = ({ expiresAt }: { expiresAt: number }) => Date.now() > expiresAt;

export const createSignInCode = (signIn: SignIn): string => {
  // Oldest first, which is also the order of expiry. Cleaning up here needs no timer, and dropping
  // the oldest code when the store is full only affects a sign-in that was most likely abandoned.
  for (const [code, entry] of codes) {
    if (!isExpired(entry) && codes.size < MAX_CODES) break;
    codes.delete(code);
  }

  const code = randomBytes(32).toString('base64url');
  codes.set(code, { ...signIn, expiresAt: Date.now() + CODE_TTL_MS });
  return code;
};

// Returns the sign-in behind a live code and spends the code. There is no await between the read
// and the delete, so of several simultaneous requests only one gets it.
export const takeSignIn = (code: string): SignIn | undefined => {
  const entry = codes.get(code);
  codes.delete(code);
  return entry && !isExpired(entry) ? entry : undefined;
};
