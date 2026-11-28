import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import {
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { assert } from "chai";
import { createHash, randomBytes } from "crypto";
import { Callet } from "../target/types/callet";

const USDC = 1_000_000;
const usd = (n: number) => new BN(n * USDC);
const phoneHash = (phone: string) =>
  Array.from(createHash("sha256").update(phone).digest());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function expectError(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    assert.include(String(e), code);
    return;
  }
  assert.fail(`expected ${code}`);
}

describe("callet", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.callet as Program<Callet>;
  const payer = (provider.wallet as anchor.Wallet).payer;
  const relayer = Keypair.generate();

  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("config")],
    program.programId
  );
  const walletPda = (id: number[]) =>
    PublicKey.findProgramAddressSync([Buffer.from("wallet"), Buffer.from(id)], program.programId)[0];
  const phonePda = (hash: number[]) =>
    PublicKey.findProgramAddressSync([Buffer.from("phone"), Buffer.from(hash)], program.programId)[0];

  let mint: PublicKey;

  const alice = { id: Array.from(randomBytes(32)), phone: phoneHash("+2348011110000") };
  const musa = { id: Array.from(randomBytes(32)), phone: phoneHash("+2348022224471") };
  const vaultOf = (id: number[]) => getAssociatedTokenAddressSync(mint, walletPda(id), true);

  const createWallet = (w: { id: number[]; phone: number[] }) =>
    program.methods
      .createWallet(w.id, w.phone)
      .accountsPartial({
        config: configPda,
        relayer: relayer.publicKey,
        mint,
        wallet: walletPda(w.id),
        phoneIndex: phonePda(w.phone),
        vault: vaultOf(w.id),
      })
      .signers([relayer])
      .rpc();

  const transfer = (fromId: number[], destination: PublicKey, amount: BN, signer = relayer) =>
    program.methods
      .transfer(amount)
      .accountsPartial({
        config: configPda,
        relayer: signer.publicKey,
        mint,
        wallet: walletPda(fromId),
        vault: vaultOf(fromId),
        destination,
      })
      .signers([signer])
      .rpc();

  const relayerWallet = (id: number[]) => ({
    config: configPda,
    relayer: relayer.publicKey,
    wallet: walletPda(id),
  });

  before(async () => {
    const sig = await provider.connection.requestAirdrop(relayer.publicKey, 5 * LAMPORTS_PER_SOL);
    await provider.connection.confirmTransaction(sig, "confirmed");
    mint = await createMint(provider.connection, payer, payer.publicKey, null, 6);

    await program.methods
      .initialize(relayer.publicKey, usd(50), usd(1000), new BN(2))
      .accountsPartial({ config: configPda, authority: payer.publicKey, mint })
      .rpc();
  });

  it("creates wallets with a vault and a phone index", async () => {
    await createWallet(alice);
    await createWallet(musa);

    const w = await program.account.wallet.fetch(walletPda(alice.id));
    assert.equal(w.dailyLimit.toNumber(), 50 * USDC);
    const idx = await program.account.phoneIndex.fetch(phonePda(alice.phone));
    assert.ok(idx.wallet.equals(walletPda(alice.id)));

    await mintTo(provider.connection, payer, mint, vaultOf(alice.id), payer, 100 * USDC);
  });

  it("refuses a second wallet for the same phone number", async () => {
    await expectError(
      createWallet({ id: Array.from(randomBytes(32)), phone: alice.phone }),
      "0x0" // system program: AccountAlreadyInUse
    );
  });

  it("sends within the daily limit", async () => {
    await transfer(alice.id, vaultOf(musa.id), usd(30));
    const musaVault = await getAccount(provider.connection, vaultOf(musa.id));
    assert.equal(Number(musaVault.amount), 30 * USDC);
  });

  it("rejects a send that would pass the daily limit", async () => {
    await expectError(transfer(alice.id, vaultOf(musa.id), usd(25)), "DailyLimitExceeded");
  });

  it("rejects transfers not signed by the relayer", async () => {
    const intruder = Keypair.generate();
    await expectError(transfer(alice.id, vaultOf(musa.id), usd(1), intruder), "Unauthorized");
  });

  it("lets only the admin raise a limit", async () => {
    await expectError(
      program.methods
        .setDailyLimit(usd(500))
        .accountsPartial({ config: configPda, authority: relayer.publicKey, wallet: walletPda(alice.id) })
        .signers([relayer])
        .rpc(),
      "Unauthorized"
    );
    await program.methods
      .setDailyLimit(usd(500))
      .accountsPartial({ config: configPda, authority: payer.publicKey, wallet: walletPda(alice.id) })
      .rpc();
    await transfer(alice.id, vaultOf(musa.id), usd(25));
  });

  it("moves a wallet to a new number after two guardian approvals and the delay", async () => {
    const g1 = phoneHash("+2348030000001");
    const g2 = phoneHash("+2348030000002");
    const g3 = phoneHash("+2348030000003");
    const newPhone = phoneHash("+2348099990000");

    await program.methods.setGuardians([g1, g2, g3]).accountsPartial(relayerWallet(alice.id)).signers([relayer]).rpc();
    await program.methods.initiateRecovery(newPhone).accountsPartial(relayerWallet(alice.id)).signers([relayer]).rpc();

    // Transfers are frozen while recovery is pending.
    await expectError(transfer(alice.id, vaultOf(musa.id), usd(1)), "RecoveryPending");

    await expectError(
      program.methods.approveRecovery(phoneHash("+2340000000000")).accountsPartial(relayerWallet(alice.id)).signers([relayer]).rpc(),
      "NotAGuardian"
    );
    await program.methods.approveRecovery(g1).accountsPartial(relayerWallet(alice.id)).signers([relayer]).rpc();

    const execute = () =>
      program.methods
        .executeRecovery(newPhone)
        .accountsPartial({
          config: configPda,
          relayer: relayer.publicKey,
          wallet: walletPda(alice.id),
          oldPhoneIndex: phonePda(alice.phone),
          newPhoneIndex: phonePda(newPhone),
        })
        .signers([relayer])
        .rpc();

    await expectError(execute(), "InsufficientApprovals");
    await program.methods.approveRecovery(g3).accountsPartial(relayerWallet(alice.id)).signers([relayer]).rpc();

    await sleep(3000);
    await execute();

    const idx = await program.account.phoneIndex.fetch(phonePda(newPhone));
    assert.ok(idx.wallet.equals(walletPda(alice.id)));
    assert.isNull(await provider.connection.getAccountInfo(phonePda(alice.phone)));

    // Unfrozen: the same wallet can send again.
    await transfer(alice.id, vaultOf(musa.id), usd(1));
  });
});
