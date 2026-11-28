/**
 * One-time setup on devnet: create the program config.
 *
 *   RELAYER_PUBKEY=<backend key> npx tsx scripts/init.ts
 *
 * Env:
 *   RELAYER_PUBKEY       required. Public key of the backend signer.
 *   USDC_MINT            optional. Omit to create a test "USDC" mint you can
 *                        mint freely for demos. Circle's devnet USDC is
 *                        4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU (faucet.circle.com).
 *   DAILY_LIMIT_USD      default 50
 *   MAX_DAILY_LIMIT_USD  default 1000
 *   RECOVERY_DELAY_SECS  default 172800 (48 hours)
 *   KEYPAIR, RPC_URL     admin keypair and cluster (default ~/.config/solana/id.json, devnet)
 */
import { BN } from "@anchor-lang/core";
import { createMint } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { loadProgram, USDC } from "./common";

async function main() {
  const { program, admin, connection } = loadProgram();
  if (!process.env.RELAYER_PUBKEY) throw new Error("Set RELAYER_PUBKEY");
  const relayer = new PublicKey(process.env.RELAYER_PUBKEY);

  const mint = process.env.USDC_MINT
    ? new PublicKey(process.env.USDC_MINT)
    : await createMint(connection, admin, admin.publicKey, null, 6);

  const daily = Number(process.env.DAILY_LIMIT_USD ?? 50);
  const max = Number(process.env.MAX_DAILY_LIMIT_USD ?? 1000);
  const delay = Number(process.env.RECOVERY_DELAY_SECS ?? 172_800);

  const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], program.programId);
  const sig = await program.methods
    .initialize(relayer, new BN(daily * USDC), new BN(max * USDC), new BN(delay))
    .accountsPartial({ config, authority: admin.publicKey, mint })
    .rpc();

  console.log(`Initialized: ${sig}\n`);
  console.log("Put these in supabase/functions/.env:");
  console.log(`CALLET_PROGRAM_ID=${program.programId.toBase58()}`);
  console.log(`USDC_MINT=${mint.toBase58()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
