/**
 * Read-only: which members could get stuck on the login signature window?
 * For everyone with something still to sign, checks whether typing their own
 * account name (or signup name) passes the signature rule. Writes nothing.
 * Run: JAWSDB_URL=... npx ts-node --transpile-only src/scripts/auditSignatureBlockers.ts [email]
 */
import { Op } from 'sequelize';
import { User, UserRole, UserTermsAcceptance } from '../models';
import { buildNameCheck, namesMatch, sameNameText, idFullName, isCleanIdName, tidy } from '../services/identityNameService';
import { TOS_SIGNATURE_VERSION, NAME_ACK_VERSION, CARD_AUTH_VERSION } from '../controllers/termsSignatureController';

const ok = (s: string | null | undefined) => {
  const t = String(s || '').trim().replace(/\s+/g, ' ');
  return t.length >= 3 && t.includes(' ');
};

(async () => {
  const email = process.argv[2];
  const users: any[] = await User.findAll({
    where: { role: { [Op.ne]: UserRole.ADMIN }, ...(email ? { email } : {}) } as any,
  });
  const rows = await UserTermsAcceptance.findAll({
    where: { termsVersion: [TOS_SIGNATURE_VERSION, NAME_ACK_VERSION, CARD_AUTH_VERSION] } as any,
    attributes: ['userId', 'termsVersion'],
  });
  const signed = new Map<string, Set<string>>();
  for (const r of rows as any[]) {
    if (!signed.has(r.userId)) signed.set(r.userId, new Set());
    signed.get(r.userId)!.add(r.termsVersion);
  }

  const counts: Record<string, number> = {};
  const flagged: any[] = [];
  for (const u of users) {
    const s = signed.get(u.id) || new Set<string>();
    const check = buildNameCheck(u);
    const pending = {
      tos: !s.has(TOS_SIGNATURE_VERSION),
      name: !!(u.signupName && !sameNameText(u.signupName, u.name)) && !s.has(NAME_ACK_VERSION),
      card: check.cardMatchesId === false && !s.has(CARD_AUTH_VERSION),
    };
    if (!pending.tos && !pending.name && !pending.card) { counts.done = (counts.done || 0) + 1; continue; }
    counts.pending = (counts.pending || 0) + 1;

    const raw = idFullName(u);
    const must = raw && isCleanIdName(raw)
      ? (namesMatch(u.identityFirstName, u.identityLastName, u.name) ? u.name : tidy(raw)) : null;
    const passes = (sig: string | null | undefined) =>
      ok(sig) && (!must || namesMatch(u.identityFirstName, u.identityLastName, sig) !== false);

    let issue: string | null = null;
    if (must && !passes(must)) issue = 'HINT NAME ITSELF IS REJECTED (bug)';
    else if (!passes(u.name) && !passes(u.signupName)) {
      if (!ok(u.name) && !must) issue = 'account name is one word (must type first + last)';
      else if (must) issue = 'own name rejected: must type the ID name shown';
      else issue = 'account name unusable';
    }
    const key = issue || 'fine';
    counts[key] = (counts[key] || 0) + 1;
    if (issue || email) flagged.push({
      email: u.email, status: u.status, issue: issue || 'fine', account: u.name, signup: u.signupName || '',
      id: raw || '', card: u.cardholderName || '', hint: must || '',
      pending: Object.entries(pending).filter(([, v]) => v).map(([k]) => k).join('+'),
    });
  }
  console.log(JSON.stringify({ totalMembers: users.length, counts }, null, 1));
  for (const f of flagged) console.log(JSON.stringify(f));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
