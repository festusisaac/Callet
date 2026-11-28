/**
 * Demo cash-in: mint test USDC into a Callet wallet.
 * Only works with a test mint created by scripts/init.ts (admin is mint authority).
 *
 *   npx tsx scripts/fund.ts <wallet-or-vault-address> <amount-usd>
 *
 * Wallet addresses are shown on the dashboard.
 */
import { getAccount, getAssociatedTokenAddressSync, mintTo } from "@solana/spl-token";
import { Connection, PublicKey } from "@solana/web3.js";
import { loadKeypair, RPC_URL, USDC } from "./common";

async function main() {
  const [target, amountArg] = process.argv.slice(2);
  const mintArg = process.env.USDC_MINT;
  if (!target || !amountArg || !mintArg) {
    throw new Error("Usage: USDC_MINT=<mint> npx tsx scripts/fund.ts <wallet-or-vault> <amount-usd>");
  }
  const connection = new Connection(RPC_URL, "confirmed");
  const admin = loadKeypair();
  const mint = new PublicKey(mintArg);

  let dest = new PublicKey(target);
  try {
    await getAccount(connection, dest); // already a token account
  } catch {
    dest = getAssociatedTokenAddressSync(mint, dest, true); // a wallet PDA: use its vault
  }

  const sig = await mintTo(connection, admin, mint, dest, admin, Math.round(Number(amountArg) * USDC));
  console.log(`Funded ${dest.toBase58()} with ${amountArg} USDC: ${sig}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
