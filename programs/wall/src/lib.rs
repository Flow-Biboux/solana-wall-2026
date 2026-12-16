//! The 2026 Wall.
//!
//! A tiny program where anyone with a wallet can leave one short message.
//! Read it top to bottom: state first, then instructions, then account contexts.

use anchor_lang::prelude::*;

declare_id!("AT1gq6XbM3BtvtEMXLMREZ8dwNFJnT6ZRWbs1pZ73RTP");

/// Maximum number of characters in a message.
pub const MAX_TEXT_LEN: usize = 100;

#[program]
pub mod wall {
    use super::*;

    /// Creates the wall. Whoever calls this becomes its admin.
    pub fn initialize_wall(ctx: Context<InitializeWall>) -> Result<()> {
        let wall = &mut ctx.accounts.wall;
        wall.admin = ctx.accounts.admin.key();
        wall.count = 0;
        Ok(())
    }

    /// Writes a new message on the wall. The signer becomes the message author.
    /// Each wallet can have exactly one message (the PDA seeds make it unique).
    pub fn sign_wall(ctx: Context<SignWall>, text: String) -> Result<()> {
        require!(text.chars().count() <= MAX_TEXT_LEN, WallError::TextTooLong);

        let now = Clock::get()?.unix_timestamp;
        let message = &mut ctx.accounts.message;
        message.wall = ctx.accounts.wall.key();
        message.author = ctx.accounts.author.key();
        message.last_editor = ctx.accounts.author.key();
        message.text = text;
        message.created_at = now;
        message.edited_at = 0;

        let wall = &mut ctx.accounts.wall;
        wall.count = wall.count.checked_add(1).ok_or(WallError::Overflow)?;
        Ok(())
    }
    /// Replaces the text of an existing message and records who edited it and when.
    pub fn edit_message(ctx: Context<EditMessage>, text: String) -> Result<()> {
        require!(text.chars().count() <= MAX_TEXT_LEN, WallError::TextTooLong);

        let message = &mut ctx.accounts.message;
        message.text = text;
        message.last_editor = ctx.accounts.editor.key();
        message.edited_at = Clock::get()?.unix_timestamp;

        emit!(MessageUpdated {
            message: message.key(),
            author: message.author,
            editor: message.last_editor,
            timestamp: message.edited_at,
        });
        Ok(())
    }
}

/// Emitted every time a message text changes.
#[event]
pub struct MessageUpdated {
    pub message: Pubkey,
    pub author: Pubkey,
    pub editor: Pubkey,
    pub timestamp: i64,
}

/// The wall itself: one per deployment.
#[account]
#[derive(InitSpace)]
pub struct Wall {
    /// Who created the wall.
    pub admin: Pubkey,
    /// How many messages have been signed so far.
    pub count: u64,
}

/// One message on the wall.
#[account]
#[derive(InitSpace)]
pub struct Message {
    /// The wall this message belongs to.
    pub wall: Pubkey,
    /// The wallet that first signed the wall.
    pub author: Pubkey,
    /// The wallet recorded on the latest version of the text.
    pub last_editor: Pubkey,
    /// The message itself (up to 100 characters).
    #[max_len(400)]
    pub text: String,
    /// Unix time of creation.
    pub created_at: i64,
    /// Unix time of the last edit (0 if never edited).
    pub edited_at: i64,
}

#[derive(Accounts)]
pub struct InitializeWall<'info> {
    #[account(init, payer = admin, space = 8 + Wall::INIT_SPACE)]
    pub wall: Account<'info, Wall>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SignWall<'info> {
    #[account(mut)]
    pub wall: Account<'info, Wall>,
    /// The message lives at a PDA derived from the wall and the author's wallet.
    #[account(
        init,
        payer = author,
        space = 8 + Message::INIT_SPACE,
        seeds = [b"message", wall.key().as_ref(), author.key().as_ref()],
        bump
    )]
    pub message: Account<'info, Message>,
    #[account(mut)]
    pub author: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct EditMessage<'info> {
    pub wall: Account<'info, Wall>,
    #[account(
        mut,
        has_one = wall,
        has_one = author,
        seeds = [b"message", wall.key().as_ref(), author.key().as_ref()],
        bump
    )]
    pub message: Account<'info, Message>,
    pub author: SystemAccount<'info>,
    pub editor: Signer<'info>,
}

#[error_code]
pub enum WallError {
    #[msg("Message is longer than 100 characters")]
    TextTooLong,
    #[msg("Counter overflow")]
    Overflow,
}
