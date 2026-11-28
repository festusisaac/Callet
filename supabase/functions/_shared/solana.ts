/**
 * Minimal client for the Callet program. Instructions are encoded by hand
 * (Anchor discriminator + Borsh args) so the Edge Functions do not need the
 * IDL or the Anchor TS client.
 *
 * Account order in each instruction must match the Rust #[derive(Accounts)] structs.
 */
import {
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "npm:@solana/web3.js@1.98.0";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "npm:@solana/spl-token@0.4.9";
import { env } from "./env.ts";

export const USDC_DECIMALS = 6;
export const UNITS_PER_USD = 1_000_000;

let cached:
  | { connection: Connection; programId: PublicKey; mint: PublicKey; relayer: Keypair; config: PublicKey }
  | undefined;

function ctx() {
  if (!cached) {
    const programId = new PublicKey(env("CALLET_PROGRAM_ID"));
    cached = {
      connection: new Connection(env("SOLANA_RPC_URL", "https://api.devnet.solana.com"), "confirmed"),
      programId,
      mint: new PublicKey(env("USDC_MINT")),
      relayer: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(env("RELAYER_SECRET_KEY")))),
      config: PublicKey.findProgramAddressSync([enc("config")], programId)[0],
    };
  }
  return cached;
}

function enc(s: string) {
  return new TextEncoder().encode(s);
}

export function walletPda(walletId: Uint8Array): PublicKey {
  return PublicKey.findProgramAddressSync([enc("wallet"), walletId], ctx().programId)[0];
}

export function phoneIndexPda(phoneHash: Uint8Array): PublicKey {
  return PublicKey.findProgramAddressSync([enc("phone"), phoneHash], ctx().programId)[0];
}

export function vaultOf(wallet: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(ctx().mint, wallet, true);
}

async function discriminator(name: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", enc(`global:${name}`));
  return new Uint8Array(digest).slice(0, 8);
}

function u64(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });

/**
 * Error thrown when the program rejects a transaction, e.g. code "DailyLimitExceeded".
 * `signature` is set when the failed transaction landed on-chain (LAND_FAILED_TX=true),
 * so the rejection can be shown on Solana Explorer.
 */
export class ProgramError extends Error {
  constructor(public code: string, public logs: string[], public signature?: string) {
    super(`Callet program rejected the transaction: ${code}`);
  }
}

const errorCode = (logs: string[]) => logs.join("\n").match(/Error Code: (\w+)/)?.[1];

async function send(ix: TransactionInstruction): Promise<string> {
  const { connection, relayer } = ctx();

  // Normal path: simulate first, so rejected transactions cost nothing.
  if (Deno.env.get("LAND_FAILED_TX") !== "true") {
    try {
      return await sendAndConfirmTransaction(connection, new Transaction().add(ix), [relayer], {
        commitment: "confirmed",
      });
    } catch (e) {
      // deno-lint-ignore no-explicit-any
      const err = e as any;
      const logs: string[] = err?.logs ?? (await err?.getLogs?.(connection).catch(() => null)) ?? [];
      const code = errorCode(logs);
      if (code) throw new ProgramError(code, logs);
      throw e;
    }
  }

  // Demo path: skip simulation so a rejected transfer is recorded on-chain.
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: relayer.publicKey, blockhash, lastValidBlockHeight }).add(ix);
  tx.sign(relayer);
  const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (!result.value.err) return signature;

  const details = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const logs = details?.meta?.logMessages ?? [];
  throw new ProgramError(errorCode(logs) ?? "Unknown", logs, signature);
}

export async function createWallet(walletId: Uint8Array, phoneHash: Uint8Array) {
  const { programId, config, relayer, mint } = ctx();
  const wallet = walletPda(walletId);
  const vault = vaultOf(wallet);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      r(config),
      { pubkey: relayer.publicKey, isSigner: true, isWritable: true },
      r(mint),
      w(wallet),
      w(phoneIndexPda(phoneHash)),
      w(vault),
      r(TOKEN_PROGRAM_ID),
      r(ASSOCIATED_TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data: concat(await discriminator("create_wallet"), walletId, phoneHash),
  });
  const signature = await send(ix);
  return { wallet, vault, signature };
}

export async function transfer(walletId: Uint8Array, destination: PublicKey, amountUnits: bigint) {
  const { programId, config, relayer, mint } = ctx();
  const wallet = walletPda(walletId);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      r(config),
      { pubkey: relayer.publicKey, isSigner: true, isWritable: false },
      r(mint),
      w(wallet),
      w(vaultOf(wallet)),
      w(destination),
      r(TOKEN_PROGRAM_ID),
    ],
    data: concat(await discriminator("transfer"), u64(amountUnits)),
  });
  return await send(ix);
}

export async function setGuardians(walletId: Uint8Array, guardianHashes: Uint8Array[]) {
  const { programId, config, relayer } = ctx();
  const ix = new TransactionInstruction({
    programId,
    keys: [
      r(config),
      { pubkey: relayer.publicKey, isSigner: true, isWritable: false },
      w(walletPda(walletId)),
    ],
    data: concat(await discriminator("set_guardians"), u32(guardianHashes.length), ...guardianHashes),
  });
  return await send(ix);
}

export async function getBalanceUnits(vault: PublicKey): Promise<bigint> {
  try {
    const res = await ctx().connection.getTokenAccountBalance(vault, "confirmed");
    return BigInt(res.value.amount);
  } catch {
    return 0n; // account not created yet
  }
}

/** Reads the wallet's limit fields at their fixed offsets (see Wallet in lib.rs). */
export async function getLimits(wallet: PublicKey) {
  const info = await ctx().connection.getAccountInfo(wallet, "confirmed");
  if (!info) return null;
  const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  const dailyLimit = view.getBigUint64(72, true);
  const spent = view.getBigUint64(80, true);
  const day = view.getBigInt64(88, true);
  const today = BigInt(Math.floor(Date.now() / 1000 / 86_400));
  const spentToday = day === today ? spent : 0n;
  return { dailyLimit, spentToday, remainingToday: dailyLimit - spentToday };
}

export function toUsd(units: bigint | number): number {
  return Number(units) / UNITS_PER_USD;
}

/** "14 dollars", "2 dollars 50 cents": easy for TTS to read. */
export function speakUsd(units: bigint | number): string {
  const cents = Math.round(Number(units) / 10_000);
  const dollars = Math.floor(cents / 100);
  const rest = cents % 100;
  const d = `${dollars} dollar${dollars === 1 ? "" : "s"}`;
  return rest ? `${d} ${rest} cent${rest === 1 ? "" : "s"}` : d;
}

export function explorerTx(signature: string) {
  return `https://explorer.solana.com/tx/${signature}?cluster=${env("SOLANA_CLUSTER", "devnet")}`;
}

export { PublicKey };
