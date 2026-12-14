import { createHash, randomInt } from "node:crypto";
import { pool } from "../database";
import { verifyPassword } from "./password.service";
import { PayoutError } from "./payoutAccount.service";
import { sendSzpNotice } from "./szpNotice.service";

/**
 * Before money leaves, people prove once more that it is them: with a one-time
 * code sent to their Safe Zone Patrol app, or with their MDTMS password. So
 * somebody who finds an open browser cannot start a withdrawal.
 */

/** A code works this long. */
export const CODE_MINUTES = 10;
const MAX_TRIES = 5;
const PAUSE_MINUTES = 15;

export interface WithdrawProof {
  code?: string;
  password?: string;
}

const hashOf = (userId: number, code: string) => createHash("sha256").update(`withdraw:${userId}:${code}`).digest("hex");

/** Sends a new code to the person's app. False when their app could not be reached. */
export async function sendWithdrawCode(userId: number): Promise<boolean> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const saved = await pool.query(
    `INSERT INTO withdraw_checks AS w (user_id, code_hash, code_sent_at) VALUES ($1, $2, NOW())
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, code_sent_at = NOW()
     WHERE w.code_sent_at IS NULL OR w.code_sent_at < NOW() - INTERVAL '1 minute'
     RETURNING w.user_id`,
    [userId, hashOf(userId, code)]
  );
  if (!saved.rows[0]) throw new PayoutError("You just asked for a code. Wait a minute before you ask for another one.", 429);
  const delivered = await sendSzpNotice({
    user_id: userId,
    title: `Your withdrawal code is ${code}`,
    body: `Type it on your MDTMS payouts page within ${CODE_MINUTES} minutes. Did you not ask for it? Then do nothing, and do not give the code to anybody.`,
    path: "/payouts",
    link_label: "Open payouts",
  });
  if (!delivered) await pool.query(`UPDATE withdraw_checks SET code_hash = NULL, code_sent_at = NULL WHERE user_id = $1`, [userId]);
  return delivered;
}

/** Lets the person through once, or throws. Each try is counted before it is looked at, so guessing many at once does not help. */
export async function checkWithdrawProof(userId: number, proof: WithdrawProof): Promise<void> {
  const counted = await pool.query(
    `INSERT INTO withdraw_checks AS w (user_id, tries, tries_since) VALUES ($1, 1, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       tries = CASE WHEN w.tries_since > NOW() - ($2 || ' minutes')::interval THEN w.tries + 1 ELSE 1 END,
       tries_since = CASE WHEN w.tries_since > NOW() - ($2 || ' minutes')::interval THEN w.tries_since ELSE NOW() END
     RETURNING w.tries`,
    [userId, String(PAUSE_MINUTES)]
  );
  const left = MAX_TRIES - Number(counted.rows[0].tries);
  if (left < 0) throw new PayoutError(`Too many wrong tries. Wait ${PAUSE_MINUTES} minutes, then try again.`, 429);

  let right = false;
  if (proof.code) {
    // Clearing it here makes the code work once, even for two requests at the same moment.
    const used = await pool.query(
      `UPDATE withdraw_checks SET code_hash = NULL
       WHERE user_id = $1 AND code_hash = $2 AND code_sent_at > NOW() - ($3 || ' minutes')::interval RETURNING user_id`,
      [userId, hashOf(userId, proof.code), String(CODE_MINUTES)]
    );
    right = used.rows[0] != null;
  } else if (proof.password) {
    const user = await pool.query(`SELECT hashed_password FROM users WHERE id = $1 AND is_active`, [userId]);
    right = user.rows[0] != null && (await verifyPassword(proof.password, String(user.rows[0].hashed_password)));
  }
  if (!right) {
    const what = proof.code ? "That code is wrong or too old." : "That is not your MDTMS password.";
    throw new PayoutError(`${what} ${left === 0 ? `Wait ${PAUSE_MINUTES} minutes, then try again.` : `You have ${left} ${left === 1 ? "try" : "tries"} left.`}`, 422);
  }
  await pool.query(`UPDATE withdraw_checks SET tries = 0, tries_since = NULL WHERE user_id = $1`, [userId]);
}
