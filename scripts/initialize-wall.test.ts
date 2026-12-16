import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  AccountRole,
  SolanaError,
  SOLANA_ERROR__TRANSACTION__FAILED_TO_ESTIMATE_COMPUTE_LIMIT,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
} from '@solana/kit';

import {
  DEFAULT_RPC_URL,
  INITIALIZE_WALL_DISCRIMINATOR,
  InitError,
  WALL_ACCOUNT_DISCRIMINATOR,
  WALL_ACCOUNT_SPACE,
  buildInitializeWallInstruction,
  decodeWallAccount,
  formatSimulationLogs,
  simulationLogsFromError,
  loadKeypairFile,
  parseArgs,
  readDevnetProgramId,
  writeNewKeypairFile,
} from './initialize-wall.ts';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wall-init-'));
  tempDirs.push(dir);
  return dir;
}

describe('parseArgs', () => {
  it('defaults to devnet and a dry run is opt-in', () => {
    const args = parseArgs([]);
    assert.equal(args.rpcUrl, DEFAULT_RPC_URL);
    assert.equal(args.dryRun, false);
    assert.equal(args.allowMainnet, false);
  });

  it('refuses a mainnet RPC unless --mainnet is set', () => {
    assert.throws(
      () => parseArgs(['--rpc', 'https://api.mainnet-beta.solana.com']),
      (error: unknown) => error instanceof InitError && error.message.includes('mainnet'),
    );
    const allowed = parseArgs(['--mainnet', '--rpc', 'https://api.mainnet-beta.solana.com']);
    assert.equal(allowed.allowMainnet, true);
  });

  it('rejects a flag with no value', () => {
    assert.throws(() => parseArgs(['--wallet']), InitError);
    assert.throws(() => parseArgs(['--nope']), InitError);
  });
});

describe('readDevnetProgramId', () => {
  it('reads the wall id from the devnet section only', () => {
    const toml = `
[programs.localnet]
wall = "11111111111111111111111111111111"

[programs.devnet]
# comment
wall = "AT1gq6XbM3BtvtEMXLMREZ8dwNFJnT6ZRWbs1pZ73RTP"

[provider]
cluster = "devnet"
`;
    assert.equal(readDevnetProgramId(toml), 'AT1gq6XbM3BtvtEMXLMREZ8dwNFJnT6ZRWbs1pZ73RTP');
  });

  it('matches the program id checked into Anchor.toml', () => {
    const toml = readFileSync(join(import.meta.dirname, '..', 'Anchor.toml'), 'utf8');
    assert.equal(readDevnetProgramId(toml), 'AT1gq6XbM3BtvtEMXLMREZ8dwNFJnT6ZRWbs1pZ73RTP');
  });
});

describe('buildInitializeWallInstruction', () => {
  it('matches the IDL discriminator and the three initialize_wall accounts', async () => {
    const idl = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'target', 'idl', 'wall.json'), 'utf8')) as {
      instructions: { name: string; discriminator: number[] }[];
      accounts: { name: string; discriminator: number[] }[];
    };
    const ix = idl.instructions.find((entry) => entry.name === 'initialize_wall');
    const wallAccount = idl.accounts.find((entry) => entry.name === 'Wall');
    assert.ok(ix);
    assert.ok(wallAccount);
    assert.deepEqual(Array.from(INITIALIZE_WALL_DISCRIMINATOR), ix.discriminator);
    assert.deepEqual(Array.from(WALL_ACCOUNT_DISCRIMINATOR), wallAccount.discriminator);

    const admin = await generateKeyPairSigner();
    const wall = await generateKeyPairSigner();
    const programId = readDevnetProgramId(readFileSync(join(import.meta.dirname, '..', 'Anchor.toml'), 'utf8'));
    const instruction = buildInitializeWallInstruction(programId, admin, wall);

    assert.equal(instruction.programAddress, programId);
    assert.deepEqual(Array.from(instruction.data ?? []), Array.from(INITIALIZE_WALL_DISCRIMINATOR));
    assert.equal(instruction.accounts?.length, 3);
    assert.equal(instruction.accounts?.[0]?.address, wall.address);
    assert.equal(instruction.accounts?.[0]?.role, AccountRole.WRITABLE_SIGNER);
    assert.equal(instruction.accounts?.[1]?.address, admin.address);
    assert.equal(instruction.accounts?.[1]?.role, AccountRole.WRITABLE_SIGNER);
    assert.equal(instruction.accounts?.[2]?.role, AccountRole.READONLY);
    assert.equal(instruction.accounts?.[2]?.address, '11111111111111111111111111111111');
    assert.equal('signer' in (instruction.accounts?.[0] ?? {}), true);
    assert.equal('signer' in (instruction.accounts?.[1] ?? {}), true);
    assert.equal('signer' in (instruction.accounts?.[2] ?? {}), false);
  });
});

describe('decodeWallAccount', () => {
  it('reads admin and count after the discriminator', () => {
    const admin = getAddressEncoder().encode(
      readDevnetProgramId('[programs.devnet]\nwall = "AT1gq6XbM3BtvtEMXLMREZ8dwNFJnT6ZRWbs1pZ73RTP"\n'),
    );
    const data = new Uint8Array(WALL_ACCOUNT_SPACE);
    data.set(WALL_ACCOUNT_DISCRIMINATOR, 0);
    data.set(admin, 8);
    data[40] = 7;
    const decoded = decodeWallAccount(data);
    assert.equal(decoded.admin, 'AT1gq6XbM3BtvtEMXLMREZ8dwNFJnT6ZRWbs1pZ73RTP');
    assert.equal(decoded.count, 7n);
  });

  it('rejects a short or wrong account', () => {
    assert.throws(() => decodeWallAccount(new Uint8Array(8)), InitError);
    const wrong = new Uint8Array(WALL_ACCOUNT_SPACE);
    assert.throws(() => decodeWallAccount(wrong), InitError);
  });
});

describe('simulation logs', () => {
  it('prints every log line and the compute units', () => {
    const text = formatSimulationLogs({
      err: null,
      logs: ['Program log: Instruction: InitializeWall', 'Program FkMK success'],
      unitsConsumed: 1842n,
    });
    assert.match(text, /compute units: 1842/);
    assert.match(text, /Instruction: InitializeWall/);
    assert.match(text, /Program FkMK success/);
    assert.doesNotMatch(text, /error:/);
  });

  it('reads logs from a wrapped simulation error', () => {
    const inner = new SolanaError(SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS, {
      accounts: null,
      fee: null,
      loadedAccountsDataSize: null,
      loadedAddresses: null,
      logs: ['Program log: AnchorError caused by account: wall'],
      postBalances: null,
      postTokenBalances: null,
      preBalances: null,
      preTokenBalances: null,
      replacementBlockhash: null,
      returnData: null,
      unitsConsumed: 99n,
    });
    const wrapped = new SolanaError(SOLANA_ERROR__TRANSACTION__FAILED_TO_ESTIMATE_COMPUTE_LIMIT, { cause: inner });
    const extracted = simulationLogsFromError(wrapped);
    assert.ok(extracted);
    assert.deepEqual(extracted.logs, ['Program log: AnchorError caused by account: wall']);
    assert.equal(extracted.unitsConsumed, 99n);
    assert.match(formatSimulationLogs(extracted), /AnchorError caused by account: wall/);
  });
});

describe('keypair file', () => {
  it('round-trips a new Solana CLI keypair', async () => {
    const filePath = join(tempDir(), 'wall.json');
    writeNewKeypairFile(filePath);
    const signer = await loadKeypairFile(filePath);
    const bytes = Uint8Array.from(JSON.parse(readFileSync(filePath, 'utf8')) as number[]);
    assert.equal(bytes.byteLength, 64);
    const pubkey = getAddressDecoder().decode(bytes.subarray(32));
    assert.equal(signer.address, pubkey);
  });

  it('refuses a truncated keypair file', async () => {
    const filePath = join(tempDir(), 'bad.json');
    writeFileSync(filePath, '[1, 2, 3]\n');
    await assert.rejects(() => loadKeypairFile(filePath), InitError);
  });
});
