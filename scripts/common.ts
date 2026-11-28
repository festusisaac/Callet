import * as anchor from "@anchor-lang/core";
import { Connection, Keypair } from "@solana/web3.js";
import fs from "fs";
import os from "os";
import path from "path";

export const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
export const USDC = 1_000_000;

export function loadKeypair(file = process.env.KEYPAIR ?? path.join(os.homedir(), ".config/solana/id.json")) {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

export function loadProgram() {
  const idlPath = path.join(__dirname, "../target/idl/callet.json");
  if (!fs.existsSync(idlPath)) throw new Error("Run `anchor build` first (target/idl/callet.json missing).");
  const idl = JSON.parse(fs.readFileSync(idlPath, "utf8"));
  const admin = loadKeypair();
  const connection = new Connection(RPC_URL, "confirmed");
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(admin), { commitment: "confirmed" });
  return { program: new anchor.Program(idl as anchor.Idl, provider), provider, admin, connection };
}
