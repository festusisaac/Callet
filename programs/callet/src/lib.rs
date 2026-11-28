//! Callet: a USDC wallet per phone number.
//!
//! The backend ("relayer") signs every transaction, but this program decides
//! what is allowed. A stolen relayer key can move at most each wallet's daily
//! limit, cannot raise limits, and cannot skip the recovery delay.
//!
//! Accounts
//! - `Config`     ["config"]           admin authority, relayer key, mint, limits
//! - `Wallet`     ["wallet", id]       one per user; `id` is random and never changes
//! - `PhoneIndex` ["phone", phone_hash] points a phone number at its wallet
//! - vault                             the wallet PDA's associated token account
//!
//! Phone numbers never appear on-chain, only an HMAC of them computed by the
//! backend with a secret key (plain hashes of phone numbers are brute-forceable).

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, Token, TokenAccount, TransferChecked},
};

declare_id!("6saXqDYjrnuYtBajr7b2P7vQjmkkAKfAPn3xg2ss7v3b");

pub const SECONDS_PER_DAY: i64 = 86_400;
pub const MAX_GUARDIANS: usize = 3;
pub const RECOVERY_APPROVALS: u32 = 2;

#[program]
pub mod callet {
    use super::*;

    // ---------------------------------------------------------------- admin

    pub fn initialize(
        ctx: Context<Initialize>,
        relayer: Pubkey,
        default_daily_limit: u64,
        max_daily_limit: u64,
        recovery_delay: i64,
    ) -> Result<()> {
        require!(
            default_daily_limit > 0 && default_daily_limit <= max_daily_limit,
            CalletError::InvalidLimit
        );
        require!(recovery_delay >= 0, CalletError::InvalidDelay);

        let config = &mut ctx.accounts.config;
        config.authority = ctx.accounts.authority.key();
        config.relayer = relayer;
        config.mint = ctx.accounts.mint.key();
        config.default_daily_limit = default_daily_limit;
        config.max_daily_limit = max_daily_limit;
        config.recovery_delay = recovery_delay;
        config.paused = false;
        config.bump = ctx.bumps.config;
        Ok(())
    }

    /// Rotate the backend key, e.g. after a suspected leak.
    pub fn set_relayer(ctx: Context<AdminOnly>, relayer: Pubkey) -> Result<()> {
        ctx.accounts.config.relayer = relayer;
        emit!(RelayerRotated { relayer });
        Ok(())
    }

    /// Emergency stop: blocks new wallets and all transfers.
    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        Ok(())
    }

    /// Raise or lower one wallet's limit (e.g. after an ID check).
    /// Only the admin authority can do this, never the relayer.
    pub fn set_daily_limit(ctx: Context<AdminSetLimit>, daily_limit: u64) -> Result<()> {
        require!(
            daily_limit > 0 && daily_limit <= ctx.accounts.config.max_daily_limit,
            CalletError::InvalidLimit
        );
        ctx.accounts.wallet.daily_limit = daily_limit;
        Ok(())
    }

    // -------------------------------------------------------------- wallets

    pub fn create_wallet(
        ctx: Context<CreateWallet>,
        wallet_id: [u8; 32],
        phone_hash: [u8; 32],
    ) -> Result<()> {
        require!(!ctx.accounts.config.paused, CalletError::Paused);
        require!(phone_hash != [0u8; 32], CalletError::InvalidPhone);

        let wallet = &mut ctx.accounts.wallet;
        wallet.id = wallet_id;
        wallet.phone_hash = phone_hash;
        wallet.daily_limit = ctx.accounts.config.default_daily_limit;
        wallet.spent_today = 0;
        wallet.day = current_day()?;
        wallet.guardians = [[0u8; 32]; MAX_GUARDIANS];
        wallet.guardian_count = 0;
        wallet.recovery = None;
        wallet.bump = ctx.bumps.wallet;

        let index = &mut ctx.accounts.phone_index;
        index.wallet = wallet.key();
        index.bump = ctx.bumps.phone_index;

        emit!(WalletCreated {
            wallet: wallet.key(),
            vault: ctx.accounts.vault.key(),
        });
        Ok(())
    }

    /// Move USDC out of a wallet's vault, to another Callet vault or to any
    /// token account of the same mint (e.g. a POS agent for cash-out).
    pub fn transfer(ctx: Context<TransferUsdc>, amount: u64) -> Result<()> {
        require!(!ctx.accounts.config.paused, CalletError::Paused);
        require!(amount > 0, CalletError::InvalidAmount);

        let today = current_day()?;
        let wallet = &mut ctx.accounts.wallet;
        require!(wallet.recovery.is_none(), CalletError::RecoveryPending);

        if wallet.day != today {
            wallet.day = today;
            wallet.spent_today = 0;
        }
        let spent = wallet
            .spent_today
            .checked_add(amount)
            .ok_or(CalletError::Overflow)?;
        require!(spent <= wallet.daily_limit, CalletError::DailyLimitExceeded);
        wallet.spent_today = spent;

        let daily_limit = wallet.daily_limit;
        let id = wallet.id;
        let bump = [wallet.bump];
        let signer_seeds: &[&[u8]] = &[b"wallet", id.as_ref(), &bump];

        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.wallet.to_account_info(),
                },
                &[signer_seeds],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;

        emit!(Transferred {
            wallet: ctx.accounts.wallet.key(),
            destination: ctx.accounts.destination.key(),
            amount,
            spent_today: spent,
            daily_limit,
        });
        Ok(())
    }

    // ------------------------------------------------------------- recovery

    /// Replace the wallet's guardian list (phone hashes of trusted contacts).
    pub fn set_guardians(ctx: Context<RelayerWallet>, guardians: Vec<[u8; 32]>) -> Result<()> {
        require!(guardians.len() <= MAX_GUARDIANS, CalletError::TooManyGuardians);
        let wallet = &mut ctx.accounts.wallet;
        require!(wallet.recovery.is_none(), CalletError::RecoveryPending);

        let mut list = [[0u8; 32]; MAX_GUARDIANS];
        for (i, g) in guardians.iter().enumerate() {
            require!(
                *g != [0u8; 32] && *g != wallet.phone_hash && !guardians[..i].contains(g),
                CalletError::InvalidGuardian
            );
            list[i] = *g;
        }
        wallet.guardians = list;
        wallet.guardian_count = guardians.len() as u8;
        Ok(())
    }

    /// Start moving the wallet to a new phone number. Freezes transfers until
    /// the recovery is executed or cancelled.
    pub fn initiate_recovery(ctx: Context<RelayerWallet>, new_phone_hash: [u8; 32]) -> Result<()> {
        let wallet = &mut ctx.accounts.wallet;
        require!(wallet.recovery.is_none(), CalletError::RecoveryPending);
        require!(
            wallet.guardian_count as u32 >= RECOVERY_APPROVALS,
            CalletError::NotEnoughGuardians
        );
        require!(
            new_phone_hash != [0u8; 32] && new_phone_hash != wallet.phone_hash,
            CalletError::InvalidPhone
        );
        wallet.recovery = Some(Recovery {
            new_phone_hash,
            approvals: 0,
            initiated_at: Clock::get()?.unix_timestamp,
        });
        emit!(RecoveryInitiated { wallet: wallet.key() });
        Ok(())
    }

    pub fn approve_recovery(ctx: Context<RelayerWallet>, guardian_hash: [u8; 32]) -> Result<()> {
        let wallet = &mut ctx.accounts.wallet;
        let count = wallet.guardian_count as usize;
        let index = wallet.guardians[..count]
            .iter()
            .position(|g| *g == guardian_hash)
            .ok_or(CalletError::NotAGuardian)?;
        let recovery = wallet.recovery.as_mut().ok_or(CalletError::NoRecovery)?;
        recovery.approvals |= 1 << index;
        Ok(())
    }

    /// The owner (through the relayer) or the admin can cancel during the delay.
    pub fn cancel_recovery(ctx: Context<CancelRecovery>) -> Result<()> {
        let wallet = &mut ctx.accounts.wallet;
        require!(wallet.recovery.is_some(), CalletError::NoRecovery);
        wallet.recovery = None;
        Ok(())
    }

    pub fn execute_recovery(ctx: Context<ExecuteRecovery>, new_phone_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let delay = ctx.accounts.config.recovery_delay;
        let wallet = &mut ctx.accounts.wallet;
        let recovery = wallet.recovery.clone().ok_or(CalletError::NoRecovery)?;

        require!(recovery.new_phone_hash == new_phone_hash, CalletError::RecoveryMismatch);
        require!(
            recovery.approvals.count_ones() >= RECOVERY_APPROVALS,
            CalletError::InsufficientApprovals
        );
        let ready_at = recovery
            .initiated_at
            .checked_add(delay)
            .ok_or(CalletError::Overflow)?;
        require!(now >= ready_at, CalletError::RecoveryNotReady);

        wallet.phone_hash = new_phone_hash;
        wallet.recovery = None;

        let index = &mut ctx.accounts.new_phone_index;
        index.wallet = wallet.key();
        index.bump = ctx.bumps.new_phone_index;

        emit!(RecoveryExecuted { wallet: wallet.key() });
        Ok(())
    }
}

fn current_day() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp.div_euclid(SECONDS_PER_DAY))
}

// ------------------------------------------------------------------ state

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub authority: Pubkey,
    pub relayer: Pubkey,
    pub mint: Pubkey,
    pub default_daily_limit: u64,
    pub max_daily_limit: u64,
    pub recovery_delay: i64,
    pub paused: bool,
    pub bump: u8,
}

/// Field order matters: the backend reads `daily_limit`, `spent_today` and
/// `day` at fixed byte offsets (72, 80, 88). Append new fields at the end.
#[account]
#[derive(InitSpace)]
pub struct Wallet {
    pub id: [u8; 32],
    pub phone_hash: [u8; 32],
    pub daily_limit: u64,
    pub spent_today: u64,
    pub day: i64,
    pub guardians: [[u8; 32]; MAX_GUARDIANS],
    pub guardian_count: u8,
    pub recovery: Option<Recovery>,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Recovery {
    pub new_phone_hash: [u8; 32],
    /// Bitmask of guardian indexes that approved.
    pub approvals: u8,
    pub initiated_at: i64,
}

#[account]
#[derive(InitSpace)]
pub struct PhoneIndex {
    pub wallet: Pubkey,
    pub bump: u8,
}

// --------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + Config::INIT_SPACE,
        seeds = [b"config"],
        bump
    )]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = authority @ CalletError::Unauthorized)]
    pub config: Account<'info, Config>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct AdminSetLimit<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = authority @ CalletError::Unauthorized)]
    pub config: Account<'info, Config>,
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"wallet", wallet.id.as_ref()], bump = wallet.bump)]
    pub wallet: Box<Account<'info, Wallet>>,
}

#[derive(Accounts)]
#[instruction(wallet_id: [u8; 32], phone_hash: [u8; 32])]
pub struct CreateWallet<'info> {
    #[account(
        seeds = [b"config"],
        bump = config.bump,
        has_one = relayer @ CalletError::Unauthorized,
        has_one = mint @ CalletError::WrongMint
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub relayer: Signer<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = relayer,
        space = 8 + Wallet::INIT_SPACE,
        seeds = [b"wallet", wallet_id.as_ref()],
        bump
    )]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(
        init,
        payer = relayer,
        space = 8 + PhoneIndex::INIT_SPACE,
        seeds = [b"phone", phone_hash.as_ref()],
        bump
    )]
    pub phone_index: Box<Account<'info, PhoneIndex>>,
    #[account(
        init,
        payer = relayer,
        associated_token::mint = mint,
        associated_token::authority = wallet
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct TransferUsdc<'info> {
    #[account(
        seeds = [b"config"],
        bump = config.bump,
        has_one = relayer @ CalletError::Unauthorized,
        has_one = mint @ CalletError::WrongMint
    )]
    pub config: Box<Account<'info, Config>>,
    pub relayer: Signer<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [b"wallet", wallet.id.as_ref()], bump = wallet.bump)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = wallet
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        token::mint = mint,
        constraint = destination.key() != vault.key() @ CalletError::SameAccount
    )]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RelayerWallet<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = relayer @ CalletError::Unauthorized)]
    pub config: Account<'info, Config>,
    pub relayer: Signer<'info>,
    #[account(mut, seeds = [b"wallet", wallet.id.as_ref()], bump = wallet.bump)]
    pub wallet: Box<Account<'info, Wallet>>,
}

#[derive(Accounts)]
pub struct CancelRecovery<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        constraint = signer.key() == config.relayer || signer.key() == config.authority
            @ CalletError::Unauthorized
    )]
    pub signer: Signer<'info>,
    #[account(mut, seeds = [b"wallet", wallet.id.as_ref()], bump = wallet.bump)]
    pub wallet: Box<Account<'info, Wallet>>,
}

#[derive(Accounts)]
#[instruction(new_phone_hash: [u8; 32])]
pub struct ExecuteRecovery<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = relayer @ CalletError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub relayer: Signer<'info>,
    #[account(mut, seeds = [b"wallet", wallet.id.as_ref()], bump = wallet.bump)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(
        mut,
        close = relayer,
        seeds = [b"phone", wallet.phone_hash.as_ref()],
        bump = old_phone_index.bump,
        constraint = old_phone_index.wallet == wallet.key() @ CalletError::InvalidPhone
    )]
    pub old_phone_index: Box<Account<'info, PhoneIndex>>,
    #[account(
        init,
        payer = relayer,
        space = 8 + PhoneIndex::INIT_SPACE,
        seeds = [b"phone", new_phone_hash.as_ref()],
        bump
    )]
    pub new_phone_index: Box<Account<'info, PhoneIndex>>,
    pub system_program: Program<'info, System>,
}

// ----------------------------------------------------------------- events

#[event]
pub struct WalletCreated {
    pub wallet: Pubkey,
    pub vault: Pubkey,
}

#[event]
pub struct Transferred {
    pub wallet: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
    pub spent_today: u64,
    pub daily_limit: u64,
}

#[event]
pub struct RelayerRotated {
    pub relayer: Pubkey,
}

#[event]
pub struct RecoveryInitiated {
    pub wallet: Pubkey,
}

#[event]
pub struct RecoveryExecuted {
    pub wallet: Pubkey,
}

// ----------------------------------------------------------------- errors

#[error_code]
pub enum CalletError {
    #[msg("Transfer exceeds this wallet's daily limit")]
    DailyLimitExceeded,
    #[msg("Signer is not allowed to do this")]
    Unauthorized,
    #[msg("Callet is paused")]
    Paused,
    #[msg("Amount must be greater than zero")]
    InvalidAmount,
    #[msg("Limit must be above zero and at most the maximum")]
    InvalidLimit,
    #[msg("Recovery delay cannot be negative")]
    InvalidDelay,
    #[msg("Invalid phone hash")]
    InvalidPhone,
    #[msg("Token account uses the wrong mint")]
    WrongMint,
    #[msg("Source and destination are the same account")]
    SameAccount,
    #[msg("At most three guardians")]
    TooManyGuardians,
    #[msg("Guardian list has an empty, duplicate or self entry")]
    InvalidGuardian,
    #[msg("Recovery needs at least two guardians")]
    NotEnoughGuardians,
    #[msg("Not a guardian of this wallet")]
    NotAGuardian,
    #[msg("A recovery is in progress; transfers and guardian changes are frozen")]
    RecoveryPending,
    #[msg("No recovery in progress")]
    NoRecovery,
    #[msg("New phone hash does not match the pending recovery")]
    RecoveryMismatch,
    #[msg("Recovery needs two guardian approvals")]
    InsufficientApprovals,
    #[msg("Recovery delay has not passed yet")]
    RecoveryNotReady,
    #[msg("Arithmetic overflow")]
    Overflow,
}
